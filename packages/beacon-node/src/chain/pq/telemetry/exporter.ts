import {type AnyValueMap, SeverityNumber} from "@opentelemetry/api-logs";
import {OTLPLogExporter as OtlpGrpcLogExporter} from "@opentelemetry/exporter-logs-otlp-grpc";
import {OTLPLogExporter as OtlpHttpLogExporter} from "@opentelemetry/exporter-logs-otlp-proto";
import {resourceFromAttributes} from "@opentelemetry/resources";
import {
  BatchLogRecordProcessor,
  type LogRecordExporter,
  LoggerProvider,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import {Logger} from "@lodestar/utils";
import {
  ClEvent,
  DropReason,
  OrbitEvent,
  PqTelemetryExporter,
  RecordData,
  TelemetryEvent,
  TelemetryRecord,
} from "./types.js";

export const INSTRUMENTATION_SCOPE = "lodestar-pq-telemetry";
export const INSTRUMENTATION_VERSION = "6";

/**
 * Records admitted and not yet handed to a collector. Kept below the queue of the batch processor,
 * so that every record dropped is dropped here, where it is counted.
 */
const MAX_PENDING_RECORDS = 8192;
const SDK_QUEUE_SIZE = 2 * MAX_PENDING_RECORDS;
const CLOSE_TIMEOUT_MS = 5000;

export type PqTelemetryMetrics = {
  generated: {inc(labels: {event: TelemetryEvent}, value?: number): void};
  dropped: {inc(labels: {event: TelemetryEvent; reason: DropReason}, value?: number): void};
  exportErrors: {inc(value?: number): void};
  /** Measurements lost before a record could be generated */
  observationLosses: {
    inc(labels: {event: TelemetryEvent; reason: "capacity" | "other"}, value?: number): void;
  };
};

export type OtlpProtocol = "grpc" | "http/protobuf";

export type OtlpEnv = {
  nodeId: string;
  serviceName: string;
  protocol: OtlpProtocol;
  resourceAttributes: Record<string, string>;
};

/**
 * What the standard `OTEL_*` variables say of where and as whom to export. The endpoint, headers,
 * compression, timeout and certificates are read from them by the exporter itself. Throws on a
 * configuration the events cannot be exported with.
 */
export function readOtlpEnv(env: NodeJS.ProcessEnv = process.env): OtlpEnv {
  const protocol = env.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL ?? env.OTEL_EXPORTER_OTLP_PROTOCOL ?? "grpc";
  if (protocol !== "grpc" && protocol !== "http/protobuf") {
    throw Error(`Unsupported OTLP logs protocol ${protocol}: use grpc or http/protobuf`);
  }

  const resourceAttributes: Record<string, string> = {};
  for (const item of (env.OTEL_RESOURCE_ATTRIBUTES ?? "").split(",")) {
    const separator = item.indexOf("=");
    if (separator <= 0) continue;
    resourceAttributes[item.slice(0, separator).trim()] = decodeURIComponent(item.slice(separator + 1).trim());
  }
  const nodeId = resourceAttributes["eth.node.id"] ?? "";
  if (nodeId === "") {
    throw Error("Telemetry events need eth.node.id in OTEL_RESOURCE_ATTRIBUTES");
  }

  // As the OpenTelemetry SDKs resolve it: OTEL_SERVICE_NAME wins over a service.name resource attribute
  const serviceName = env.OTEL_SERVICE_NAME?.trim() || resourceAttributes["service.name"]?.trim() || "lodestar-bn";
  return {nodeId, serviceName, protocol, resourceAttributes};
}

const PROCESSING_FAILURES = ["rejected", "error", "dropped", "decode_error"];

/**
 * The `error.type` attribute of a record that tells of a failure, as the contract derives it: the
 * reason of the first of its outcomes that is a failure, or that outcome if it has no reason
 *
 * https://github.com/ethDreamer/pq-measurement-spec/blob/fbd01887e8869c4a4c8415082b25b15324648a5e/spec/common.md#failure-attribute
 */
export function getErrorType({event_name, data}: TelemetryRecord): string | null {
  let checks: [result: unknown, outcomeField: string, failures: string[], reasonField: string][];
  switch (event_name) {
    case ClEvent.objectProcessed:
      checks = [
        [data, "outcome", PROCESSING_FAILURES, "reason"],
        [data.admission, "outcome", ["rejected"], "reason"],
      ];
      break;
    case ClEvent.objectPublication:
      checks = [[data.result, "outcome", ["failed"], "reason"]];
      break;
    case OrbitEvent.proposalAttempt:
      checks = [[data, "outcome", ["failed"], "reason"]];
      break;
    case OrbitEvent.blockVerification:
      checks = [[data, "outcome", ["invalid", "failed"], "reason"]];
      break;
    case ClEvent.objectStage:
      checks = [[data, "outcome", ["invalid", "error"], "reason"]];
      break;
    default:
      return null;
  }
  for (const [result, outcomeField, failures, reasonField] of checks) {
    const {[outcomeField]: outcome, [reasonField]: reason} = (result ?? {}) as RecordData;
    if (typeof outcome === "string" && failures.includes(outcome)) {
      return typeof reason === "string" && reason !== "none" ? reason : outcome;
    }
  }
  return null;
}

/** The attributes of the log record a telemetry record is exported as */
export function toLogAttributes(record: TelemetryRecord): AnyValueMap {
  const attributes: Record<string, unknown> = {
    "eth.telemetry.schema_version": record.schema_version,
    "eth.telemetry.event_seq": record.event_seq,
    "eth.telemetry.context_id": record.context_id,
    "eth.telemetry.mode": record.mode,
  };
  const prefix = record.event_name.startsWith("eth.cl.") ? "eth.cl." : "eth.orbit.";
  for (const [field, value] of Object.entries(record.data)) {
    attributes[`${prefix}${field}`] = value;
  }
  const errorType = getErrorType(record);
  if (errorType !== null) attributes["error.type"] = errorType;
  return attributes as AnyValueMap;
}

/**
 * Exports records as OTLP logs, in batches and off the path of a duty: a record that the queue has
 * no room for, or that a failed export call held, is dropped and counted.
 *
 * A collector's partial rejection of a batch is not surfaced by the exporters of the SDK, so it is
 * not counted: only an export call that fails as a whole is.
 */
export class OtlpPqTelemetryExporter implements PqTelemetryExporter {
  private readonly provider: LoggerProvider;
  private pending = 0;
  private closed = false;

  constructor(
    env: OtlpEnv,
    processId: string,
    private readonly metrics: PqTelemetryMetrics | null,
    private readonly logger: Logger,
    exporter: LogRecordExporter = env.protocol === "grpc" ? new OtlpGrpcLogExporter() : new OtlpHttpLogExporter()
  ) {
    this.provider = new LoggerProvider({
      resource: resourceFromAttributes({
        ...env.resourceAttributes,
        "service.name": env.serviceName,
        // Of this start of the process, whatever the environment names
        "service.instance.id": processId,
      }),
      processors: [new BatchLogRecordProcessor({exporter: this.counting(exporter), maxQueueSize: SDK_QUEUE_SIZE})],
    });
  }

  export(record: TelemetryRecord): void {
    if (this.closed || this.pending >= MAX_PENDING_RECORDS) {
      this.drop(record.event_name, this.closed ? "shutdown" : "queue_full");
      return;
    }
    this.pending++;

    try {
      const unixNs = BigInt(record.timestamp_unix_ns);
      this.provider.getLogger(INSTRUMENTATION_SCOPE, INSTRUMENTATION_VERSION).emit({
        eventName: record.event_name,
        // The SDK sends a missing body as an empty value, which the contract refuses as a structured body
        body: record.event_name,
        timestamp: [Number(unixNs / 1_000_000_000n), Number(unixNs % 1_000_000_000n)],
        severityNumber: SeverityNumber.INFO,
        attributes: toLogAttributes(record),
      });
    } catch (e) {
      this.pending--;
      this.metrics?.exportErrors.inc();
      this.drop(record.event_name, "export_failed");
      this.logger.debug("Failed to emit pq telemetry", {event: record.event_name}, e as Error);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.provider.shutdown(),
        new Promise((resolve) => {
          timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
        }),
      ]);
    } catch (e) {
      this.logger.warn("Failed to flush pq telemetry", {}, e as Error);
    } finally {
      clearTimeout(timer);
    }
  }

  private drop(event: TelemetryEvent, reason: DropReason): void {
    this.metrics?.dropped.inc({event, reason});
  }

  private counting(exporter: LogRecordExporter): LogRecordExporter {
    return {
      export: (logs: ReadableLogRecord[], resultCallback) => {
        let settled = false;
        const finish: typeof resultCallback = (result) => {
          if (settled) return;
          settled = true;
          this.pending -= logs.length;
          resultCallback(result);
          // 0 is success
          if (result.code !== 0) {
            this.metrics?.exportErrors.inc();
            for (const log of logs) this.drop(log.eventName as TelemetryEvent, "export_failed");
            this.logger.debug("Failed to export pq telemetry", {records: logs.length}, result.error);
          }
        };
        try {
          exporter.export(logs, finish);
        } catch (e) {
          finish({code: 1, error: e as Error});
        }
      },
      shutdown: () => exporter.shutdown(),
      forceFlush: () => exporter.forceFlush(),
    };
  }
}
