import {type LogRecordExporter, LoggerProvider} from "@opentelemetry/sdk-logs";
import {describe, expect, it, vi} from "vitest";
import {testLogger} from "@lodestar/logger/test-utils";
import {
  ClEvent,
  OtlpPqTelemetryExporter,
  TelemetrySession,
  readOtlpEnv,
} from "../../../../../src/chain/pq/telemetry/index.js";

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
  const exporter: LogRecordExporter = {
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
  expect(metrics.dropped.inc).toHaveBeenCalledWith({event: ClEvent.context, reason: "export_failed"});
});
