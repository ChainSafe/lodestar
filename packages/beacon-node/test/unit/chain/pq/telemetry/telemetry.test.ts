import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {diag} from "@opentelemetry/api";
import type {IExportLogsServiceResponse} from "@opentelemetry/otlp-transformer";
import {LoggerProvider, type ReadableLogRecord} from "@opentelemetry/sdk-logs";
import {afterAll, afterEach, describe, expect, it, vi} from "vitest";
import {testLogger} from "@lodestar/logger/test-utils";
import {LogLevel} from "@lodestar/utils";
import {
  AcknowledgingLogExporter,
  ClEvent,
  OtlpPqTelemetryExporter,
  PqTelemetryMetrics,
  SCHEMA_VERSION,
  TelemetryEvent,
  TelemetryRecord,
  TelemetrySession,
  createOtlpLogExporter,
  logOtelDiagnostics,
  readOtlpEnv,
} from "../../../../../src/chain/pq/telemetry/index.js";

const PROCESS_ID = "11111111-1111-4111-8111-111111111111";
const ENV = {nodeId: "bn", serviceName: "lodestar-bn", protocol: "grpc" as const, resourceAttributes: {}, secrets: []};

/** The counters of one exporter, of which only those that moved are given */
function createCounters(): {
  metrics: PqTelemetryMetrics;
  counts: Map<string, number>;
  moved: () => Record<string, number>;
} {
  const counts = new Map<string, number>();
  const add = (key: string, value = 1): void => void counts.set(key, (counts.get(key) ?? 0) + value);
  return {
    metrics: {
      generated: {inc: ({event}, value) => add(`generated ${event}`, value)},
      dropped: {inc: ({event, reason}, value) => add(`dropped ${event} ${reason}`, value)},
      exportErrors: {inc: (value) => add("exportErrors", value)},
      rejectedSubmissions: {inc: ({event}, value) => add(`rejected ${event}`, value)},
      hookFailures: {inc: ({hook}, value) => add(`hook failures ${hook}`, value)},
      observationLosses: {inc: ({event, reason}, value) => add(`lost ${event} ${reason}`, value)},
    },
    counts,
    moved: () => Object.fromEntries(Array.from(counts).filter(([, value]) => value !== 0)),
  };
}

function getRecord(event: TelemetryEvent, eventSeq: number): TelemetryRecord {
  return {
    schema_version: SCHEMA_VERSION,
    event_name: event,
    node_id: "bn",
    service_name: "lodestar-bn",
    process_id: PROCESS_ID,
    event_seq: eventSeq,
    context_id: "context",
    timestamp_unix_ns: "1800000000000000000",
    mode: "production",
    data: {},
  };
}

type Answer = {code: number; response?: IExportLogsServiceResponse | Error} | "hold";

/** An exporter that settles each call as `answer` says, or holds it until `release` */
function getScriptedExporter(
  answer: (logs: ReadableLogRecord[]) => Answer
): AcknowledgingLogExporter & {calls: ReadableLogRecord[][]; release: (answer: Answer) => void} {
  const calls: ReadableLogRecord[][] = [];
  const held: ((answer: Answer) => void)[] = [];
  let taken: IExportLogsServiceResponse | Error | undefined;
  const settle = (done: (result: {code: number; error?: Error}) => void, settled: Answer): void => {
    if (settled === "hold") return;
    taken = settled.response;
    done({code: settled.code, error: settled.code === 0 ? undefined : Error("call failed")});
  };
  return {
    calls,
    export(logs, done) {
      calls.push(logs);
      const scripted = answer(logs);
      if (scripted === "hold") {
        held.push((released) => settle(done, released));
      } else {
        settle(done, scripted);
      }
    },
    shutdown: async () => {},
    forceFlush: async () => {},
    takeResponse: () => {
      const value = taken;
      taken = undefined;
      return value;
    },
    release: (released) => held.shift()?.(released),
  };
}

/** Lets the batch processors of the SDK hand what they hold to the exporter */
async function drain(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** An exporter whose every call settles with `code` and leaves `response` for its callback */
function getAnsweringExporter(
  response: IExportLogsServiceResponse | Error | undefined,
  code = 0
): AcknowledgingLogExporter & {calls: ReadableLogRecord[][]} {
  const calls: ReadableLogRecord[][] = [];
  let taken: IExportLogsServiceResponse | Error | undefined;
  return {
    calls,
    export(logs, done) {
      calls.push(logs);
      taken = response;
      done({code, error: code === 0 ? undefined : Error("call failed")});
    },
    shutdown: async () => {},
    forceFlush: async () => {},
    takeResponse: () => {
      const value = taken;
      taken = undefined;
      return value;
    },
  };
}

describe("readOtlpEnv", () => {
  it("takes the node id and the protocol from the standard variables", () => {
    expect(
      readOtlpEnv({
        OTEL_RESOURCE_ATTRIBUTES: "eth.node.id=lodestar-1,deployment.environment=orb%2Ddevnet",
        OTEL_EXPORTER_OTLP_PROTOCOL: "grpc",
        OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/protobuf",
      })
    ).toEqual({
      nodeId: "lodestar-1",
      serviceName: "lodestar-bn",
      protocol: "http/protobuf",
      resourceAttributes: {"eth.node.id": "lodestar-1", "deployment.environment": "orb-devnet"},
      secrets: [],
    });
    expect(readOtlpEnv({OTEL_RESOURCE_ATTRIBUTES: "eth.node.id=a", OTEL_SERVICE_NAME: "bn"})).toMatchObject({
      protocol: "grpc",
      serviceName: "bn",
    });
  });

  it("keeps the service name of the resource attributes unless OTEL_SERVICE_NAME overrides it", () => {
    expect(readOtlpEnv({OTEL_RESOURCE_ATTRIBUTES: "eth.node.id=bn-1,service.name=orb-lodestar"}).serviceName).toBe(
      "orb-lodestar"
    );
    expect(
      readOtlpEnv({OTEL_RESOURCE_ATTRIBUTES: "eth.node.id=bn-1,service.name=orb-lodestar", OTEL_SERVICE_NAME: "bn"})
        .serviceName
    ).toBe("bn");
  });

  it("names the service of a process by its role without a configured name", () => {
    expect(readOtlpEnv({OTEL_RESOURCE_ATTRIBUTES: "eth.node.id=vc-1"}, "lodestar-vc").serviceName).toBe("lodestar-vc");
    expect(
      readOtlpEnv({OTEL_RESOURCE_ATTRIBUTES: "eth.node.id=vc-1", OTEL_SERVICE_NAME: "vc"}, "lodestar-vc")
    ).toMatchObject({serviceName: "vc"});
  });

  it("refuses a configuration it cannot export with", () => {
    expect(() => readOtlpEnv({})).toThrow("eth.node.id");
    expect(() => readOtlpEnv({OTEL_RESOURCE_ATTRIBUTES: " "})).toThrow("eth.node.id");
    expect(() =>
      readOtlpEnv({OTEL_RESOURCE_ATTRIBUTES: "eth.node.id=a", OTEL_EXPORTER_OTLP_PROTOCOL: "http/json"})
    ).toThrow("Unsupported OTLP logs protocol");
  });

  it.each([
    ["without a separator", "eth.node.id=a,deployment"],
    ["with an empty key", "eth.node.id=a, =orb"],
    ["of nothing", "eth.node.id=a,"],
  ])("refuses a resource attribute %s", (_, attributes) => {
    expect(() => readOtlpEnv({OTEL_RESOURCE_ATTRIBUTES: attributes})).toThrow(
      "Malformed item 1 of OTEL_RESOURCE_ATTRIBUTES"
    );
  });

  it("takes an empty variable as unset", () => {
    expect(
      readOtlpEnv({
        OTEL_RESOURCE_ATTRIBUTES: "eth.node.id=a",
        OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "",
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
        OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: " ",
        OTEL_EXPORTER_OTLP_LOGS_COMPRESSION: "",
        OTEL_EXPORTER_OTLP_LOGS_TIMEOUT: "",
        OTEL_EXPORTER_OTLP_LOGS_CERTIFICATE: "",
      }).protocol
    ).toBe("http/protobuf");
  });

  describe("with exporter settings", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "otlp-env-"));
    const certificate = path.join(tmpDir, "cert.pem");
    fs.writeFileSync(certificate, "certificate");
    afterAll(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
    const base = {
      OTEL_RESOURCE_ATTRIBUTES: "eth.node.id=a",
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://collector:4317",
    };

    it("accepts valid ones, and keeps headers and credentials as secrets", () => {
      expect(
        readOtlpEnv({
          ...base,
          OTEL_EXPORTER_OTLP_ENDPOINT: "http://user:p%40ss@collector:4318",
          OTEL_EXPORTER_OTLP_COMPRESSION: "gzip",
          OTEL_EXPORTER_OTLP_LOGS_TIMEOUT: "2500",
          OTEL_EXPORTER_OTLP_LOGS_HEADERS: "authorization=Bearer%20token",
          OTEL_EXPORTER_OTLP_HEADERS: "x-tenant=lodestar",
          OTEL_EXPORTER_OTLP_LOGS_CERTIFICATE: certificate,
          OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE: certificate,
          OTEL_EXPORTER_OTLP_CLIENT_KEY: certificate,
        }).secrets
      ).toEqual(["Bearer%20token", "Bearer token", "lodestar", "lodestar"]);
      expect(
        readOtlpEnv({...base, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://user:p%40ss@collector:4318"}).secrets
      ).toEqual(["user", "user", "p%40ss", "p@ss"]);
    });

    it.each<[string, Record<string, string>, string]>([
      ["an endpoint that is no URL", {OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "collector 4317"}, "not a URL"],
      ["an endpoint of another scheme", {OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "collector:4317"}, "http or https"],
      [
        "a general endpoint that is no URL",
        {OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "", OTEL_EXPORTER_OTLP_ENDPOINT: "::"},
        "OTEL_EXPORTER_OTLP_ENDPOINT",
      ],
      ["an unknown compression", {OTEL_EXPORTER_OTLP_COMPRESSION: "zstd"}, "use gzip or none"],
      ["a timeout of no milliseconds", {OTEL_EXPORTER_OTLP_LOGS_TIMEOUT: "0"}, "positive integer"],
      ["a fractional timeout", {OTEL_EXPORTER_OTLP_TIMEOUT: "1.5"}, "positive integer"],
      [
        "a header without a value",
        {OTEL_EXPORTER_OTLP_HEADERS: "a=b,authorization"},
        "item 1 of OTEL_EXPORTER_OTLP_HEADERS",
      ],
      ["a header that cannot be decoded", {OTEL_EXPORTER_OTLP_LOGS_HEADERS: "authorization=%E0%A4%A"}, "item 0"],
      [
        "a header value with a raw semicolon, where the exporter would cut it",
        {OTEL_EXPORTER_OTLP_LOGS_HEADERS: "x-tenant=a,authorization=Bearer abc;def"},
        "item 1 of OTEL_EXPORTER_OTLP_LOGS_HEADERS: percent-encode a ; as %3B",
      ],
      ["an unreadable certificate", {OTEL_EXPORTER_OTLP_CERTIFICATE: path.join(tmpDir, "missing.pem")}, "Cannot read"],
      [
        "a certificate for a plain endpoint",
        {OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://collector:4317", OTEL_EXPORTER_OTLP_CERTIFICATE: certificate},
        "needs an https endpoint",
      ],
      [
        "a client key without its certificate",
        {OTEL_EXPORTER_OTLP_LOGS_CLIENT_KEY: certificate},
        "only OTEL_EXPORTER_OTLP_LOGS_CLIENT_KEY is set",
      ],
    ])("refuses %s", (_, env, message) => {
      expect(() => readOtlpEnv({...base, ...env})).toThrow(message);
    });

    it("never tells a header value it refuses", () => {
      expect(() => readOtlpEnv({...base, OTEL_EXPORTER_OTLP_HEADERS: "authorization=%E0%A4%A"})).toThrow(
        expect.objectContaining({message: expect.not.stringContaining("%E0")})
      );
      expect(() => readOtlpEnv({...base, OTEL_EXPORTER_OTLP_HEADERS: "authorization=s3cr3t;x"})).toThrow(
        expect.objectContaining({message: expect.not.stringContaining("s3cr3t")})
      );
    });

    it.each([
      ["a value of more than printable ASCII", "authorization=Bearer%20s%C3%A9cret", "value of item 0", "cret"],
      ["a value with a line break", "authorization=line%0Abreak", "value of item 0", "break"],
      ["a key with a space", "x auth=abc", "key of item 0", "abc"],
      ["a binary key", "x-token-bin=abc", "key of item 0", "abc"],
    ])(
      "refuses a header %s that gRPC or HTTP would refuse, without telling the value",
      (_, headers, message, value) => {
        for (const variable of ["OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_LOGS_HEADERS"]) {
          const read = (): unknown => readOtlpEnv({...base, [variable]: headers});
          expect(read).toThrow(`Malformed ${message} of ${variable}`);
          expect(read).toThrow(expect.objectContaining({message: expect.not.stringContaining(value)}));
        }
      }
    );

    it("accepts a percent-encoded semicolon in a header value", () => {
      expect(readOtlpEnv({...base, OTEL_EXPORTER_OTLP_HEADERS: "authorization=abc%3Bdef"}).secrets).toEqual([
        "abc%3Bdef",
        "abc;def",
      ]);
    });
  });
});

describe("createOtlpLogExporter", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("throws what the SDK refuses to be created with, without the header values", () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_LOGS_HEADERS", "authorization=Bearer%20s%C3%A9cret");
    const create = (): unknown => createOtlpLogExporter("grpc", ["Bearer%20s%C3%A9cret", "Bearer s\u00e9cret"]);
    expect(create).toThrow("Failed to create the OTLP logs exporter: Error: Metadata string value");
    expect(create).toThrow(expect.objectContaining({message: expect.not.stringContaining("cret")}));
    expect(create).toThrow(expect.not.objectContaining({cause: expect.anything()}));
  });
});

describe("logOtelDiagnostics", () => {
  afterEach(() => {
    diag.disable();
  });

  it("logs warnings and errors of the SDK as warnings, bounded and without secrets", () => {
    const logger = testLogger();
    const warn = vi.spyOn(logger, LogLevel.warn).mockImplementation(() => {});
    logOtelDiagnostics(logger, ["s3cr3t"]);
    diag.info("not logged");
    diag.warn("sent header", {authorization: "Bearer s3cr3t"}, new Uint8Array(4_000_000));
    diag.error("failed", Error("s3cr3t refused"), "x".repeat(5000));
    expect(warn.mock.calls.map((call) => call[1])).toEqual([
      {message: 'sent header {"authorization":"Bearer <redacted>"} <4000000 bytes>'},
      {message: `failed Error: <redacted> refused ${"x".repeat(1024 - "failed Error: <redacted> refused ".length)}`},
    ]);
  });
});

it("reclaims OTLP capacity after synchronous SDK and batch exporter failures", async () => {
  const env = readOtlpEnv({OTEL_RESOURCE_ATTRIBUTES: "eth.node.id=bn"});
  const logger = testLogger();
  const metrics = {
    generated: {inc: vi.fn()},
    observationLosses: {inc: vi.fn()},
    dropped: {inc: vi.fn()},
    exportErrors: {inc: vi.fn()},
    rejectedSubmissions: {inc: vi.fn()},
    hookFailures: {inc: vi.fn()},
  };
  let exported = 0;
  let failBatch = true;
  const exporter: AcknowledgingLogExporter = {
    export(logs, done) {
      if (failBatch) {
        failBatch = false;
        throw Error("batch failed");
      }
      exported += logs.length;
      done({code: 0});
      throw Error("already settled");
    },
    shutdown: async () => {},
    forceFlush: async () => {},
    takeResponse: () => ({}),
  };
  const session = new TelemetrySession(
    env,
    (id) => new OtlpPqTelemetryExporter(env, id, metrics, logger, exporter),
    null,
    logger
  );
  const getLogger = vi.spyOn(LoggerProvider.prototype, "getLogger").mockImplementationOnce(() => {
    throw Error("SDK failed");
  });
  const emit = () => session.emit(ClEvent.objectReceived, "context", {}, session.now());
  try {
    vi.useFakeTimers();
    emit();
    emit();
    await vi.advanceTimersToNextTimerAsync();
    // The full admission budget must still be available before any of these batches settle.
    for (let i = 0; i < 8192; i++) emit();
  } finally {
    getLogger.mockRestore();
    vi.useRealTimers();
    await session.close();
  }
  expect(exported).toBe(8192);
  // The SDK refused one record before any export call was made, and one call failed
  expect(metrics.exportErrors.inc).toHaveBeenCalledTimes(1);
  expect(metrics.dropped.inc.mock.calls).toEqual([
    [{event: ClEvent.objectReceived, reason: "record_invalid"}, 1],
    [{event: ClEvent.objectReceived, reason: "export_failed"}, 1],
  ]);
});

describe("the acknowledgement of an export call", () => {
  const RECEIVED = ClEvent.objectReceived;
  const PROCESSED = ClEvent.objectProcessed;

  it.each<[string, IExportLogsServiceResponse | Error | undefined, number, TelemetryEvent[], Record<string, number>]>([
    ["is full without partial_success", {}, 0, [RECEIVED], {}],
    ["is full with partial_success at its default", {partialSuccess: {}}, 0, [RECEIVED], {}],
    [
      "is full with a warning of zero rejections",
      {partialSuccess: {rejectedLogRecords: 0, errorMessage: "slow"}},
      0,
      [RECEIVED],
      {},
    ],
    [
      "drops what a partial acknowledgement rejects",
      {partialSuccess: {rejectedLogRecords: 1}},
      0,
      [RECEIVED],
      {[`dropped ${RECEIVED} export_rejected`]: 1, [`rejected ${RECEIVED}`]: 1},
    ],
    [
      "drops every record when all are rejected",
      {partialSuccess: {rejectedLogRecords: 10}},
      0,
      [RECEIVED],
      {[`dropped ${RECEIVED} export_rejected`]: 10, [`rejected ${RECEIVED}`]: 10},
    ],
    [
      "counts rejections of several events as unknown",
      {partialSuccess: {rejectedLogRecords: 3}},
      0,
      [RECEIVED, PROCESSED],
      {"dropped unknown export_rejected": 3, "rejected unknown": 3},
    ],
    [
      "refuses a negative rejection count, which decodes beyond int64",
      {partialSuccess: {rejectedLogRecords: 2 ** 64 - 1}},
      0,
      [RECEIVED],
      {exportErrors: 1, [`dropped ${RECEIVED} export_failed`]: 10},
    ],
    [
      "refuses more rejections than records",
      {partialSuccess: {rejectedLogRecords: 11}},
      0,
      [RECEIVED],
      {exportErrors: 1, [`dropped ${RECEIVED} export_failed`]: 10},
    ],
    [
      "fails a call whose answer cannot be decoded",
      Error("Truncated buffer"),
      0,
      [RECEIVED],
      {exportErrors: 1, [`dropped ${RECEIVED} export_failed`]: 10},
    ],
    [
      "fails a call answered with success and no body",
      undefined,
      0,
      [RECEIVED],
      {exportErrors: 1, [`dropped ${RECEIVED} export_failed`]: 10},
    ],
    ["fails a failed call", {}, 1, [RECEIVED], {exportErrors: 1, [`dropped ${RECEIVED} export_failed`]: 10}],
  ])("%s", async (_, response, code, events, expected) => {
    const {metrics, moved} = createCounters();
    const exporter = getAnsweringExporter(response, code);
    const otlp = new OtlpPqTelemetryExporter(ENV, PROCESS_ID, metrics, testLogger(), exporter);
    for (let i = 0; i < 10; i++) otlp.export(getRecord(events[i % events.length], i));
    await otlp.close();
    expect(exporter.calls.map((logs) => logs.length)).toEqual([10]);
    expect(moved()).toEqual(expected);
  });
});

describe("a context announced again", () => {
  const ACK: Answer = {code: 0, response: {}};
  const REJECT: Answer = {code: 0, response: {partialSuccess: {rejectedLogRecords: 1}}};
  const FAIL: Answer = {code: 1};

  function start(answers: Answer[]) {
    const {metrics, moved} = createCounters();
    const exporter = getScriptedExporter(() => answers.shift() ?? ACK);
    const logger = testLogger();
    const session = new TelemetrySession(
      {nodeId: "bn", serviceName: "lodestar-bn"},
      (id) => new OtlpPqTelemetryExporter(ENV, id, metrics, logger, exporter),
      metrics,
      logger
    );
    const context = session.emit(ClEvent.context, "context", {}, session.now());
    return {exporter, session, context, moved};
  }

  it("is sent alone and counted once, however often it is rejected or acknowledged", async () => {
    const {exporter, session, context, moved} = start([REJECT, ACK, REJECT]);
    session.emit(ClEvent.objectReceived, "context", {}, session.now());
    await drain();
    const contextCalls = () => exporter.calls.filter((logs) => logs[0].eventName === ClEvent.context);
    // The valid partial response completes its request
    expect(contextCalls()).toHaveLength(1);
    session.reannounce(context);
    await drain();
    session.reannounce(context);
    await drain();
    await session.close();
    expect(contextCalls().map((logs) => logs.map((log) => log.attributes["eth.telemetry.event_seq"]))).toEqual([
      [0],
      [0],
      [0],
    ]);
    expect(exporter.calls).toHaveLength(4);
    expect(moved()).toEqual({
      [`generated ${ClEvent.context}`]: 1,
      [`generated ${ClEvent.objectReceived}`]: 1,
      [`rejected ${ClEvent.context}`]: 2,
    });
  });

  it("is lost once at shutdown if no submission of it was acknowledged", async () => {
    const {session, context, moved} = start([FAIL, REJECT, FAIL]);
    await drain();
    session.reannounce(context);
    await drain();
    session.reannounce(context);
    await drain();
    await session.close();
    session.reannounce(context);
    expect(moved()).toEqual({
      [`generated ${ClEvent.context}`]: 1,
      exportErrors: 2,
      [`rejected ${ClEvent.context}`]: 1,
      [`dropped ${ClEvent.context} shutdown`]: 1,
    });
  });

  it("loses nothing to an announcement again the SDK refuses", async () => {
    const {exporter, session, context, moved} = start([]);
    await drain();
    const getLogger = vi.spyOn(LoggerProvider.prototype, "getLogger").mockImplementationOnce(() => {
      throw Error("SDK failed");
    });
    try {
      session.reannounce(context);
    } finally {
      getLogger.mockRestore();
    }
    session.reannounce(context);
    await drain();
    await session.close();
    expect(exporter.calls).toHaveLength(2);
    expect(moved()).toEqual({[`generated ${ClEvent.context}`]: 1});
  });

  it("is announced again by the first call the receiver answers after a failed one, and lost once at most", async () => {
    for (const [answers, expected] of [
      [[FAIL, ACK, ACK], {exportErrors: 1}],
      [[FAIL, ACK, FAIL], {exportErrors: 2, [`dropped ${ClEvent.context} shutdown`]: 1}],
    ] as [Answer[], Record<string, number>][]) {
      const {exporter, session, moved} = start(answers);
      await drain();
      // Another family's context, which the receiver answers
      session.emit(ClEvent.context, "context-2", {}, session.now());
      await drain();
      await drain();
      await session.close();
      expect(exporter.calls.map((logs) => logs.map((log) => log.attributes["eth.telemetry.event_seq"]))).toEqual([
        [0],
        [1],
        [0],
      ]);
      expect(moved()).toEqual({[`generated ${ClEvent.context}`]: 2, ...expected});
    }
  });

  it("is not announced again by a call answered while none failed", async () => {
    const {exporter, session} = start([ACK, ACK]);
    await drain();
    session.emit(ClEvent.context, "context-2", {}, session.now());
    await drain();
    await session.close();
    expect(exporter.calls).toHaveLength(2);
  });

  it("has one submission at a time", async () => {
    const {exporter, session, context, moved} = start(["hold"]);
    await drain();
    session.reannounce(context);
    await drain();
    expect(exporter.calls).toHaveLength(1);
    exporter.release(ACK);
    await session.close();
    expect(exporter.calls).toHaveLength(1);
    expect(moved()).toEqual({[`generated ${ClEvent.context}`]: 1});
  });
});

it("counts what the shutdown deadline abandons once, and nothing of a late answer", async () => {
  vi.useFakeTimers();
  try {
    const {metrics, moved} = createCounters();
    const exporter = getScriptedExporter(() => "hold");
    const otlp = new OtlpPqTelemetryExporter(ENV, PROCESS_ID, metrics, testLogger(), exporter);
    otlp.export(getRecord(ClEvent.context, 0));
    for (let i = 1; i < 6; i++) otlp.export(getRecord(i < 4 ? ClEvent.objectReceived : ClEvent.objectProcessed, i));
    const closing = otlp.close();
    await vi.advanceTimersByTimeAsync(5000);
    await closing;
    const abandoned = {
      [`dropped ${ClEvent.context} shutdown`]: 1,
      [`dropped ${ClEvent.objectReceived} shutdown`]: 3,
      [`dropped ${ClEvent.objectProcessed} shutdown`]: 2,
    };
    expect(moved()).toEqual(abandoned);
    exporter.release({code: 0, response: {}});
    exporter.release({code: 1});
    expect(exporter.calls).toHaveLength(2);
    expect(moved()).toEqual(abandoned);
  } finally {
    vi.useRealTimers();
  }
});

describe("a record the SDK would not export whole", () => {
  it.each<[string, Record<string, unknown>]>([
    ["has more attributes than the limit", Object.fromEntries(Array.from({length: 130}, (_, i) => [`field_${i}`, i]))],
    ["has a value that is no OTLP value", {value: 1n}],
    ["has a map holding a value that is no OTLP value", {value: {nested: 1n}}],
  ])("is dropped as invalid when it %s", async (_, data) => {
    const {metrics, moved} = createCounters();
    const exporter = getScriptedExporter(() => ({code: 0, response: {}}));
    const otlp = new OtlpPqTelemetryExporter(ENV, PROCESS_ID, metrics, testLogger(), exporter);
    otlp.export({...getRecord(ClEvent.objectReceived, 0), data});
    otlp.export({...getRecord(ClEvent.objectReceived, 1), data: {value: "a".repeat(100_000)}});
    await otlp.close();
    expect(moved()).toEqual({[`dropped ${ClEvent.objectReceived} record_invalid`]: 1});
    const [[exported]] = exporter.calls;
    expect(exported.attributes["eth.telemetry.event_seq"]).toBe(1);
    expect((exported.attributes["eth.cl.value"] as string).length).toBe(100_000);
  });
});

it("identifies the process by its own service.instance.id, and warns of a configured one", async () => {
  const logger = testLogger();
  const warn = vi.spyOn(logger, LogLevel.warn).mockImplementation(() => {});
  const exporter = getScriptedExporter(() => ({code: 0, response: {}}));
  const env = {...ENV, resourceAttributes: {"service.instance.id": "static", "deployment.environment": "orb"}};
  const otlp = new OtlpPqTelemetryExporter(env, PROCESS_ID, null, logger, exporter);
  otlp.export(getRecord(ClEvent.objectReceived, 0));
  await otlp.close();
  expect(exporter.calls[0][0].resource.attributes).toMatchObject({
    "service.instance.id": PROCESS_ID,
    "deployment.environment": "orb",
  });
  expect(warn.mock.calls.map((call) => [call[0], call[1]])).toEqual([
    [expect.stringContaining("service.instance.id"), {processId: PROCESS_ID}],
  ]);
});

it("counts the failures of the hooks of the session from zero", async () => {
  const {metrics, counts, moved} = createCounters();
  const logger = testLogger();
  vi.spyOn(logger, LogLevel.warn).mockImplementation(() => {});
  const session = new TelemetrySession(
    {nodeId: "bn", serviceName: "lodestar-bn"},
    () => ({
      export: () => {
        throw Error("exporter broken");
      },
      close: async () => {},
    }),
    metrics,
    logger
  );
  expect(counts.get("hook failures close")).toBe(0);
  session.reannounce(getRecord(ClEvent.context, 0));
  session.reannounce(getRecord(ClEvent.context, 0));
  await session.close();
  expect(moved()).toEqual({"hook failures reannounce": 2});
});
