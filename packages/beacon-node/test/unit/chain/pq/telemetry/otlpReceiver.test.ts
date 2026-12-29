import http from "node:http";
import type {AddressInfo} from "node:net";
import * as grpc from "@grpc/grpc-js";
import {afterEach, describe, expect, it, vi} from "vitest";
import {testLogger} from "@lodestar/logger/test-utils";
import {
  ClEvent,
  OtlpPqTelemetryExporter,
  OtlpProtocol,
  PqTelemetryMetrics,
  SCHEMA_VERSION,
  TelemetryEvent,
  TelemetryRecord,
  TelemetrySession,
  readOtlpEnv,
} from "../../../../../src/chain/pq/telemetry/index.js";

/**
 * The exporter-health scenarios of the contract, against a receiver on the loopback interface that
 * speaks OTLP over each transport the exporter supports
 *
 * https://github.com/ethDreamer/pq-measurement-spec/blob/fbd01887e8869c4a4c8415082b25b15324648a5e/tests/fixtures/pq/conformance-cases.json
 */

const PROCESS_ID = "11111111-1111-4111-8111-111111111111";
const TIMEOUT_MS = 300;
const RECEIVED = ClEvent.objectReceived;
const PROCESSED = ClEvent.objectProcessed;

type Reply = {status: "ok"; body: Uint8Array} | {status: "failed"} | {status: "hold"};
type Receiver = {endpoint: string; requests: string[][]; close: () => Promise<void>};

/** The fields of a protobuf message, with the bytes of those that are length-delimited */
function* readFields(bytes: Uint8Array): Generator<{field: number; bytes?: Uint8Array}> {
  let pos = 0;
  const readVarint = (): number => {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = bytes[pos++];
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value;
    }
  };
  while (pos < bytes.length) {
    const tag = readVarint();
    const wireType = tag & 7;
    if (wireType === 0) {
      readVarint();
      yield {field: tag >>> 3};
    } else if (wireType === 1 || wireType === 5) {
      pos += wireType === 1 ? 8 : 4;
      yield {field: tag >>> 3};
    } else if (wireType === 2) {
      const length = readVarint();
      yield {field: tag >>> 3, bytes: bytes.subarray(pos, pos + length)};
      pos += length;
    } else {
      throw Error(`Unexpected wire type ${wireType}`);
    }
  }
}

function getChildren(bytes: Uint8Array, field: number): Uint8Array[] {
  return Array.from(readFields(bytes)).flatMap((child) => (child.field === field && child.bytes ? [child.bytes] : []));
}

/** The event names of the log records of an ExportLogsServiceRequest, across its resource and scope groups */
function getEventNames(request: Uint8Array): string[] {
  return getChildren(request, 1).flatMap((resourceLogs) =>
    getChildren(resourceLogs, 2).flatMap((scopeLogs) =>
      getChildren(scopeLogs, 2).map((logRecord) => Buffer.from(getChildren(logRecord, 12)[0] ?? []).toString())
    )
  );
}

function encodeVarint(value: bigint): number[] {
  const bytes: number[] = [];
  let rest = BigInt.asUintN(64, value);
  do {
    const byte = Number(rest & 0x7fn);
    rest >>= 7n;
    bytes.push(rest > 0n ? byte | 0x80 : byte);
  } while (rest > 0n);
  return bytes;
}

/** An ExportLogsServiceResponse, with a `partial_success` if one is given */
function getResponse(partialSuccess?: {rejected?: bigint; message?: string}): Uint8Array {
  if (partialSuccess === undefined) return new Uint8Array();
  const fields: number[] = [];
  if (partialSuccess.rejected !== undefined) fields.push(0x08, ...encodeVarint(partialSuccess.rejected));
  if (partialSuccess.message !== undefined) {
    const message = Buffer.from(partialSuccess.message);
    fields.push(0x12, ...encodeVarint(BigInt(message.length)), ...message);
  }
  return Uint8Array.from([0x0a, ...encodeVarint(BigInt(fields.length)), ...fields]);
}

async function startHttpReceiver(reply: (events: string[]) => Reply): Promise<Receiver> {
  const requests: string[][] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const events = getEventNames(Buffer.concat(chunks));
      requests.push(events);
      const answer = reply(events);
      if (answer.status === "hold") return;
      res.writeHead(answer.status === "ok" ? 200 : 400, {"Content-Type": "application/x-protobuf"});
      res.end(answer.status === "ok" ? answer.body : undefined);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/logs`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function startGrpcReceiver(reply: (events: string[]) => Reply): Promise<Receiver> {
  const requests: string[][] = [];
  const server = new grpc.Server();
  const identity = (value: Buffer): Buffer => value;
  server.addService(
    {
      export: {
        path: "/opentelemetry.proto.collector.logs.v1.LogsService/Export",
        requestStream: false,
        responseStream: false,
        requestSerialize: identity,
        requestDeserialize: identity,
        responseSerialize: identity,
        responseDeserialize: identity,
      },
    },
    {
      export: (call: grpc.ServerUnaryCall<Buffer, Buffer>, callback: grpc.sendUnaryData<Buffer>) => {
        const events = getEventNames(call.request);
        requests.push(events);
        const answer = reply(events);
        if (answer.status === "ok") callback(null, Buffer.from(answer.body));
        if (answer.status === "failed") callback({code: grpc.status.UNAVAILABLE, details: "unavailable"});
      },
    }
  );
  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (e, bound) =>
      e ? reject(e) : resolve(bound)
    );
  });
  return {endpoint: `http://127.0.0.1:${port}`, requests, close: async () => server.forceShutdown()};
}

function createCounters(): {metrics: PqTelemetryMetrics; moved: () => Record<string, number>} {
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

const ok = (body: Uint8Array): Reply => ({status: "ok", body});
const failedCall = {exportErrors: 1, [`dropped ${RECEIVED} export_failed`]: 10};

describe.each<[OtlpProtocol, (reply: (events: string[]) => Reply) => Promise<Receiver>]>([
  ["http/protobuf", startHttpReceiver],
  ["grpc", startGrpcReceiver],
])("an OTLP receiver over %s", (protocol, startReceiver) => {
  let receiver: Receiver | null = null;

  afterEach(async () => {
    vi.unstubAllEnvs();
    await receiver?.close();
    receiver = null;
  });

  /** The SDK exporters read the standard variables, as they do in production */
  async function start(reply: (events: string[]) => Reply): Promise<Receiver> {
    receiver = await startReceiver(reply);
    vi.stubEnv("OTEL_EXPORTER_OTLP_LOGS_PROTOCOL", protocol);
    vi.stubEnv("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", receiver.endpoint);
    vi.stubEnv("OTEL_EXPORTER_OTLP_LOGS_TIMEOUT", String(TIMEOUT_MS));
    vi.stubEnv("OTEL_RESOURCE_ATTRIBUTES", "eth.node.id=bn");
    return receiver;
  }

  it.each<[string, Reply, TelemetryEvent[], Record<string, number>]>([
    ["acknowledges all without partial_success", ok(getResponse()), [RECEIVED], {}],
    ["acknowledges all with partial_success at its default", ok(getResponse({})), [RECEIVED], {}],
    ["acknowledges all with a warning", ok(getResponse({rejected: 0n, message: "slow"})), [RECEIVED], {}],
    [
      "rejects one",
      ok(getResponse({rejected: 1n, message: "invalid"})),
      [RECEIVED],
      {[`dropped ${RECEIVED} export_rejected`]: 1, [`rejected ${RECEIVED}`]: 1},
    ],
    [
      "rejects all",
      ok(getResponse({rejected: 10n})),
      [RECEIVED],
      {[`dropped ${RECEIVED} export_rejected`]: 10, [`rejected ${RECEIVED}`]: 10},
    ],
    [
      "rejects three of two events",
      ok(getResponse({rejected: 3n})),
      [RECEIVED, PROCESSED],
      {"dropped unknown export_rejected": 3, "rejected unknown": 3},
    ],
    ["answers a rejection count of -1", ok(getResponse({rejected: -1n})), [RECEIVED], failedCall],
    ["answers a rejection count beyond the records", ok(getResponse({rejected: 11n})), [RECEIVED], failedCall],
    ["answers what cannot be decoded", ok(Uint8Array.from([0xff])), [RECEIVED], failedCall],
    ["fails the request", {status: "failed"}, [RECEIVED], failedCall],
    ["answers after the timeout", {status: "hold"}, [RECEIVED], failedCall],
  ])("%s, of one request", async (_, reply, events, expected) => {
    const {requests} = await start(() => reply);
    const {metrics, moved} = createCounters();
    const otlp = new OtlpPqTelemetryExporter(readOtlpEnv(), PROCESS_ID, metrics, testLogger());
    for (let i = 0; i < 10; i++) otlp.export(getRecord(events[i % events.length], i));
    await otlp.close();

    // A partial acknowledgement is never retried, nor is a failed call of this transport within its timeout
    expect(requests).toEqual([Array.from({length: 10}, (_, i) => events[i % events.length])]);
    expect(moved()).toEqual(expected);
  });

  it("takes a context alone, and keeps one it rejected for the next announcement", async () => {
    let contextRequests = 0;
    const {requests} = await start((events) =>
      ok(getResponse(events[0] === ClEvent.context && contextRequests++ === 0 ? {rejected: 1n} : undefined))
    );
    const {metrics, moved} = createCounters();
    const logger = testLogger();
    const session = new TelemetrySession(
      {nodeId: "bn", serviceName: "lodestar-bn"},
      (id) => new OtlpPqTelemetryExporter(readOtlpEnv(), id, metrics, logger),
      metrics,
      logger
    );
    const context = session.emit(ClEvent.context, "context", {}, session.now());
    for (let i = 0; i < 3; i++) session.emit(RECEIVED, "context", {}, session.now());
    await vi.waitFor(() => expect(moved()[`rejected ${ClEvent.context}`]).toBe(1));
    session.reannounce(context);
    await vi.waitFor(() => expect(contextRequests).toBe(2));
    await session.close();

    expect(requests.filter((events) => events.includes(ClEvent.context))).toEqual([
      [ClEvent.context],
      [ClEvent.context],
    ]);
    expect(requests.filter((events) => events.includes(RECEIVED))).toEqual([[RECEIVED, RECEIVED, RECEIVED]]);
    expect(moved()).toEqual({
      [`generated ${ClEvent.context}`]: 1,
      [`generated ${RECEIVED}`]: 3,
      [`rejected ${ClEvent.context}`]: 1,
    });
  });
});
