import type {IExportLogsServiceResponse} from "@opentelemetry/otlp-transformer";
import {LoggerProvider, type ReadableLogRecord} from "@opentelemetry/sdk-logs";
import {describe, expect, it, vi} from "vitest";
import {testLogger} from "@lodestar/logger/test-utils";
import {
  AcknowledgingLogExporter,
  ClEvent,
  OtlpPqTelemetryExporter,
  PqTelemetryMetrics,
  SCHEMA_VERSION,
  TelemetryEvent,
  TelemetryRecord,
  TelemetrySession,
  readOtlpEnv,
} from "../../../../../src/chain/pq/telemetry/index.js";

const PROCESS_ID = "11111111-1111-4111-8111-111111111111";
const ENV = {nodeId: "bn", serviceName: "lodestar-bn", protocol: "grpc" as const, resourceAttributes: {}};

/** The counters of one exporter, of which only those that moved are given */
function createCounters(): {metrics: PqTelemetryMetrics; moved: () => Record<string, number>} {
  const counts = new Map<string, number>();
  const add = (key: string, value = 1): void => void counts.set(key, (counts.get(key) ?? 0) + value);
  return {
    metrics: {
      generated: {inc: ({event}, value) => add(`generated ${event}`, value)},
      dropped: {inc: ({event, reason}, value) => add(`dropped ${event} ${reason}`, value)},
      exportErrors: {inc: (value) => add("exportErrors", value)},
      observationLosses: {inc: ({event, reason}, value) => add(`lost ${event} ${reason}`, value)},
    },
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

  it("refuses a configuration it cannot export with", () => {
    expect(() => readOtlpEnv({})).toThrow("eth.node.id");
    expect(() =>
      readOtlpEnv({OTEL_RESOURCE_ATTRIBUTES: "eth.node.id=a", OTEL_EXPORTER_OTLP_PROTOCOL: "http/json"})
    ).toThrow("Unsupported OTLP logs protocol");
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
  const emit = () => session.emit(ClEvent.context, "context", {}, session.now());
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
  expect(metrics.exportErrors.inc).toHaveBeenCalledTimes(2);
  expect(metrics.dropped.inc).toHaveBeenCalledTimes(2);
  expect(metrics.dropped.inc).toHaveBeenCalledWith({event: ClEvent.context, reason: "export_failed"}, 1);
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
      {[`dropped ${RECEIVED} export_rejected`]: 1},
    ],
    [
      "drops every record when all are rejected",
      {partialSuccess: {rejectedLogRecords: 10}},
      0,
      [RECEIVED],
      {[`dropped ${RECEIVED} export_rejected`]: 10},
    ],
    [
      "counts rejections of several events as unknown",
      {partialSuccess: {rejectedLogRecords: 3}},
      0,
      [RECEIVED, PROCESSED],
      {"dropped unknown export_rejected": 3},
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
