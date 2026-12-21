import fs from "node:fs";
import path from "node:path";
import {DiagLogLevel, diag} from "@opentelemetry/api";
import {type AnyValueMap, SeverityNumber} from "@opentelemetry/api-logs";
import {OTLPExporterBase} from "@opentelemetry/otlp-exporter-base";
import {convertLegacyHttpOptions, createOtlpHttpExportDelegate} from "@opentelemetry/otlp-exporter-base/node-http";
import {convertLegacyOtlpGrpcOptions, createOtlpGrpcExportDelegate} from "@opentelemetry/otlp-grpc-exporter-base";
import {
  type IExportLogsServiceResponse,
  type ISerializer,
  LogsExporterMetricsHelper,
  ProtobufLogsSerializer,
} from "@opentelemetry/otlp-transformer";
import {resourceFromAttributes} from "@opentelemetry/resources";
import {
  BatchLogRecordProcessor,
  type LogRecordExporter,
  LoggerProvider,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import {Logger} from "@lodestar/utils";
import type {RegistryMetricCreator} from "../../../metrics/utils/registryMetricCreator.js";
import type {TelemetryHook} from "./guard.js";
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
export const INSTRUMENTATION_VERSION = "7";

/**
 * Records admitted and not yet handed to a collector. Kept below the queue of the batch processor,
 * so that every record dropped is dropped here, where it is counted.
 */
const MAX_PENDING_RECORDS = 8192;
const SDK_QUEUE_SIZE = 2 * MAX_PENDING_RECORDS;
/** Above the attributes of any record, so that the SDK never drops one for the limit */
const MAX_ATTRIBUTES = 128;
const CLOSE_TIMEOUT_MS = 5000;

/** The event a receiver's rejection is counted under when the records it may be of are of several events */
export const UNKNOWN_EVENT = "unknown";

export type PqTelemetryMetrics = {
  generated: {inc(labels: {event: TelemetryEvent}, value?: number): void};
  dropped: {inc(labels: {event: TelemetryEvent | typeof UNKNOWN_EVENT; reason: DropReason}, value?: number): void};
  exportErrors: {inc(value?: number): void};
  /** Submissions a receiver rejected in a valid partial acknowledgement, which the drops of the records overlap */
  rejectedSubmissions: {inc(labels: {event: TelemetryEvent | typeof UNKNOWN_EVENT}, value?: number): void};
  /** Exceptions of measurement hooks, each losing what its hook was observing */
  hookFailures: {inc(labels: {hook: TelemetryHook}, value?: number): void};
  /** Measurements lost before a record could be generated */
  observationLosses: {
    inc(labels: {event: TelemetryEvent; reason: ObservationLossReason}, value?: number): void;
  };
};

/**
 * Why an observation was lost: `capacity` for a key the tracking had no room for, `withheld` for a
 * delivery whose first receipt a recovery marker could not prove, `other` for the rest
 */
export type ObservationLossReason = "capacity" | "withheld" | "other";

/** Named as the pq measurement contract recommends, for the reports of every client to read */
export function createPqTelemetryMetrics(register: RegistryMetricCreator): PqTelemetryMetrics {
  return {
    generated: register.counter<{event: TelemetryEvent}>({
      name: "pq_measurement_generated_total",
      help: "Total count of pq measurement records made for export",
      labelNames: ["event"],
    }),
    dropped: register.counter<{event: TelemetryEvent | "unknown"; reason: DropReason}>({
      name: "pq_measurement_dropped_total",
      help: "Total count of pq measurement records made and not delivered",
      labelNames: ["event", "reason"],
    }),
    exportErrors: register.counter({
      name: "pq_measurement_export_errors_total",
      help: "Total count of failed calls to export pq measurement records",
    }),
    rejectedSubmissions: register.counter<{event: TelemetryEvent | "unknown"}>({
      name: "pq_measurement_export_rejected_submissions_total",
      help: "Total count of pq measurement record submissions a receiver rejected in a partial acknowledgement, announcements of a context again included. Overlaps pq_measurement_dropped_total",
      labelNames: ["event"],
    }),
    hookFailures: register.counter<{hook: TelemetryHook}>({
      name: "pq_measurement_hook_failures_total",
      help: "Total count of exceptions a pq measurement hook threw, each losing what the hook was observing",
      labelNames: ["hook"],
    }),
    observationLosses: register.counter<{event: TelemetryEvent; reason: ObservationLossReason}>({
      name: "pq_measurement_observation_losses_total",
      help: "Total count of observations lost before a measurement record was made of them: gossip messages, receipts, publications and subscription records",
      labelNames: ["event", "reason"],
    }),
  };
}

export type OtlpProtocol = "grpc" | "http/protobuf";

export type OtlpEnv = {
  nodeId: string;
  serviceName: string;
  protocol: OtlpProtocol;
  resourceAttributes: Record<string, string>;
  /** Of the configured headers and endpoint credentials, which nothing may log */
  secrets: string[];
};

/**
 * What both transports take of a decoded header: the gRPC metadata of grpc-js, whose keys it lowercases and whose
 * -bin keys need binary values, and the HTTP headers of Node
 */
const HEADER_KEY = /^[0-9a-z_.-]+$/;
const HEADER_VALUE = /^[ -~]*$/;

/** The value of the signal-specific variable of `setting`, or else of the general one, if either is set */
function getOtlpSetting(env: NodeJS.ProcessEnv, setting: string): {name: string; value: string} | undefined {
  for (const name of [`OTEL_EXPORTER_OTLP_LOGS_${setting}`, `OTEL_EXPORTER_OTLP_${setting}`]) {
    const value = env[name]?.trim();
    if (value) return {name, value};
  }
  return undefined;
}

/**
 * What the standard `OTEL_*` variables say of where and as whom to export. The endpoint, headers,
 * compression, timeout and certificates are read from them by the exporter itself, after they are
 * checked here: an empty variable is unset, and a value the exporter would ignore or could not use
 * throws.
 */
export function readOtlpEnv(env: NodeJS.ProcessEnv = process.env, defaultServiceName = "lodestar-bn"): OtlpEnv {
  const protocol = getOtlpSetting(env, "PROTOCOL")?.value ?? "grpc";
  if (protocol !== "grpc" && protocol !== "http/protobuf") {
    throw Error(`Unsupported OTLP logs protocol ${protocol}: use grpc or http/protobuf`);
  }

  const secrets: string[] = [];
  const endpoint = getOtlpSetting(env, "ENDPOINT");
  let isHttps = false;
  if (endpoint) {
    let url: URL;
    try {
      url = new URL(endpoint.value);
    } catch {
      throw Error(`Invalid ${endpoint.name}: not a URL`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw Error(`Invalid ${endpoint.name}: the scheme must be http or https`);
    }
    isHttps = url.protocol === "https:";
    for (const credential of [url.username, url.password]) {
      if (credential) secrets.push(credential, decodeURIComponent(credential));
    }
  }

  const compression = getOtlpSetting(env, "COMPRESSION");
  if (compression && compression.value !== "gzip" && compression.value !== "none") {
    throw Error(`Unsupported ${compression.name} ${compression.value}: use gzip or none`);
  }

  const timeout = getOtlpSetting(env, "TIMEOUT");
  if (timeout && !/^[1-9][0-9]*$/.test(timeout.value)) {
    throw Error(`Invalid ${timeout.name} ${timeout.value}: give a positive integer of milliseconds`);
  }

  // The exporter merges both, the signal-specific header winning
  for (const name of ["OTEL_EXPORTER_OTLP_LOGS_HEADERS", "OTEL_EXPORTER_OTLP_HEADERS"]) {
    for (const [i, item] of (env[name]?.trim() ? (env[name] as string).split(",") : []).entries()) {
      // The exporter takes a raw ";" for the start of metadata, which it drops
      if (item.includes(";")) throw Error(`Malformed item ${i} of ${name}: percent-encode a ; as %3B`);
      const separator = item.indexOf("=");
      const key = item.slice(0, separator).trim();
      const value = item.slice(separator + 1).trim();
      let decoded: string;
      let decodedKey: string;
      try {
        decoded = decodeURIComponent(value);
        decodedKey = decodeURIComponent(key).toLowerCase();
      } catch {
        decoded = "";
        decodedKey = "";
      }
      // Never with the value, which may be a credential
      if (separator <= 0 || key === "" || decoded === "") throw Error(`Malformed item ${i} of ${name}: use key=value`);
      secrets.push(value, decoded);
      if (!HEADER_KEY.test(decodedKey) || decodedKey.endsWith("-bin")) {
        throw Error(`Malformed key of item ${i} of ${name}: use letters, digits, _, . and -, not ending in -bin`);
      }
      if (!HEADER_VALUE.test(decoded)) {
        throw Error(`Malformed value of item ${i} of ${name}: decoded, it may only hold printable ASCII`);
      }
    }
  }

  const certificates = ["CERTIFICATE", "CLIENT_CERTIFICATE", "CLIENT_KEY"].map((setting) =>
    getOtlpSetting(env, setting)
  );
  for (const certificate of certificates) {
    if (!certificate) continue;
    try {
      fs.accessSync(path.resolve(certificate.value), fs.constants.R_OK);
    } catch {
      throw Error(`Cannot read ${certificate.name} ${certificate.value}`);
    }
    if (!isHttps) throw Error(`${certificate.name} needs an https endpoint in OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`);
  }
  const [, clientCertificate, clientKey] = certificates;
  if ((clientCertificate === undefined) !== (clientKey === undefined)) {
    throw Error(
      `Set both or neither of the OTLP client certificate and key: only ${(clientCertificate ?? clientKey)?.name} is set`
    );
  }

  const resourceAttributes: Record<string, string> = {};
  const rawResourceAttributes = env.OTEL_RESOURCE_ATTRIBUTES?.trim();
  for (const [i, item] of (rawResourceAttributes ? rawResourceAttributes.split(",") : []).entries()) {
    const separator = item.indexOf("=");
    const key = item.slice(0, separator).trim();
    if (separator <= 0 || key === "") throw Error(`Malformed item ${i} of OTEL_RESOURCE_ATTRIBUTES: use key=value`);
    try {
      resourceAttributes[key] = decodeURIComponent(item.slice(separator + 1).trim());
    } catch {
      throw Error(`Malformed value of ${key} in OTEL_RESOURCE_ATTRIBUTES`);
    }
  }
  const nodeId = resourceAttributes["eth.node.id"] ?? "";
  if (nodeId === "") {
    throw Error("Telemetry events need eth.node.id in OTEL_RESOURCE_ATTRIBUTES");
  }

  // As the OpenTelemetry SDKs resolve it: OTEL_SERVICE_NAME wins over a service.name resource attribute
  const serviceName = env.OTEL_SERVICE_NAME?.trim() || resourceAttributes["service.name"]?.trim() || defaultServiceName;
  return {nodeId, serviceName, protocol, resourceAttributes, secrets: secrets.filter((secret) => secret !== "")};
}

const MAX_DIAGNOSTIC_LENGTH = 1024;

function redact(text: string, secrets: string[]): string {
  for (const secret of secrets) text = text.replaceAll(secret, "<redacted>");
  return text;
}

function formatDiagnostic(arg: unknown): string {
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  if (arg instanceof Uint8Array) return `<${arg.length} bytes>`;
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg) ?? String(arg);
  } catch {
    return String(arg);
  }
}

/**
 * Logs the warnings and errors of the OpenTelemetry SDK, which it reports through the global
 * `diag` of `@opentelemetry/api`, as warnings of `logger`: bounded, and with `secrets` redacted
 */
export function logOtelDiagnostics(logger: Logger, secrets: string[]): void {
  const log = (message: string, ...args: unknown[]): void => {
    const text = redact([message, ...args.map(formatDiagnostic)].join(" "), secrets);
    logger.warn("OpenTelemetry SDK diagnostic", {message: text.slice(0, MAX_DIAGNOSTIC_LENGTH)});
  };
  const ignore = (): void => {};
  diag.setLogger(
    {error: log, warn: log, info: ignore, debug: ignore, verbose: ignore},
    {logLevel: DiagLogLevel.WARN, suppressOverrideMessage: true}
  );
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
    case OrbitEvent.dutyCompleted:
      checks = [[data, "outcome", ["failed", "missed_deadline"], "reason"]];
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

/** A logs exporter that keeps what the receiver answered to the call whose callback runs */
export type AcknowledgingLogExporter = LogRecordExporter & {
  /**
   * Read in the callback of an export call, which the SDK runs right after decoding the response:
   * the decoded response, the error decoding threw, or undefined for a call that got no body
   */
  takeResponse(): IExportLogsServiceResponse | Error | undefined;
};

/**
 * The OTLP logs exporter of the SDK for `protocol`, with the serializer it decodes responses with wrapped to keep
 * them. What its construction throws is thrown again as a message with `secrets` redacted, without the stack or cause
 * that would repeat them.
 */
export function createOtlpLogExporter(protocol: OtlpProtocol, secrets: string[] = []): AcknowledgingLogExporter {
  let response: IExportLogsServiceResponse | Error | undefined;
  const serializer: ISerializer<ReadableLogRecord[], IExportLogsServiceResponse> = {
    serializeRequest: (logs) => ProtobufLogsSerializer.serializeRequest(logs),
    deserializeResponse: (data) => {
      try {
        response = ProtobufLogsSerializer.deserializeResponse(data);
        return response;
      } catch (e) {
        response = e as Error;
        throw e;
      }
    },
  };
  let exporter: OTLPExporterBase<ReadableLogRecord[]>;
  try {
    exporter = new OTLPExporterBase(
      protocol === "grpc"
        ? createOtlpGrpcExportDelegate(
            convertLegacyOtlpGrpcOptions({}, "LOGS"),
            serializer,
            "otlp_grpc_log_exporter",
            LogsExporterMetricsHelper,
            undefined,
            "LogsExportService",
            "/opentelemetry.proto.collector.logs.v1.LogsService/Export"
          )
        : createOtlpHttpExportDelegate(
            convertLegacyHttpOptions({}, "LOGS", "v1/logs", {"Content-Type": "application/x-protobuf"}),
            serializer,
            "otlp_http_log_exporter",
            LogsExporterMetricsHelper,
            undefined
          )
    );
  } catch (e) {
    throw Error(`Failed to create the OTLP logs exporter: ${redact(formatDiagnostic(e), secrets)}`);
  }
  return {
    export: (logs, done) => exporter.export(logs, done),
    forceFlush: () => exporter.forceFlush(),
    shutdown: () => exporter.shutdown(),
    takeResponse: () => {
      const taken = response;
      response = undefined;
      return taken;
    },
  };
}

/**
 * The records a receiver rejected of a call it answered with success, as its `partial_success` tells,
 * or null if the answer is not a valid acknowledgement of the `count` records sent
 *
 * https://github.com/open-telemetry/opentelemetry-proto/blob/v1.11.0/opentelemetry/proto/collector/logs/v1/logs_service.proto#L38-L69
 */
export function getRejectedCount(
  response: IExportLogsServiceResponse | Error | undefined,
  count: number
): number | null {
  if (response === undefined || response instanceof Error) return null;
  const rejected = response.partialSuccess?.rejectedLogRecords ?? 0;
  return Number.isSafeInteger(rejected) && rejected >= 0 && rejected <= count ? rejected : null;
}

/** What became of the submissions of a context the families announce again, by its `(process_id, event_seq)` */
type RetainedContext = {record: TelemetryRecord; pending: boolean; acknowledged: boolean; dropped: boolean};

function isContextEvent(event: TelemetryEvent): boolean {
  return event === ClEvent.context || event === OrbitEvent.context;
}

function getEventOf(logs: ReadableLogRecord[]): TelemetryEvent | typeof UNKNOWN_EVENT {
  const event = logs[0]?.eventName;
  return logs.every((log) => log.eventName === event) ? (event as TelemetryEvent) : UNKNOWN_EVENT;
}

/**
 * Exports records as OTLP logs, in batches and off the path of a duty: a record that the queue has
 * no room for, that a failed export call held or that the receiver rejected is dropped and counted.
 * One failed call is one call to the exporter of the SDK, whose network retries are not seen.
 *
 * A context is kept for the families to announce again, so its failed submission is not a loss: it
 * is lost once, if it was never acknowledged when the exporter closes. Each context goes in a
 * request of its own, which tells what the receiver made of it, and has one submission at a time.
 * The first call the receiver answers after a failed one announces every kept context again, for a
 * receiver that may have lost them with the connection.
 */
export class OtlpPqTelemetryExporter implements PqTelemetryExporter {
  private readonly provider: LoggerProvider;
  private readonly records: BatchLogRecordProcessor;
  private readonly contexts: BatchLogRecordProcessor;
  private readonly retained = new Map<string, RetainedContext>();
  /** The submissions of retained contexts the SDK holds, by the log record it made of each */
  private readonly retainedLogs = new WeakMap<ReadableLogRecord, RetainedContext>();
  /** What `export` is handing the SDK: the attributes it gives and the context it is, if it is one */
  private emitting: {attributes: number; context: RetainedContext | null} | null = null;
  /** Whether the SDK kept every attribute of the record `export` handed it */
  private admitted = false;
  private pending = 0;
  /** Of the records handed to the SDK and not settled, those that are no retained context */
  private readonly pendingRecords = new Map<TelemetryEvent, number>(
    [...Object.values(ClEvent), ...Object.values(OrbitEvent)].map((event) => [event, 0])
  );
  private closed = false;
  /** Whatever was not settled when the exporter closed is counted lost, and what settles later is not counted */
  private abandoned = false;
  /** Whether the last call that settled failed */
  private disconnected = false;

  constructor(
    env: OtlpEnv,
    processId: string,
    private readonly metrics: PqTelemetryMetrics | null,
    private readonly logger: Logger,
    exporter: AcknowledgingLogExporter = createOtlpLogExporter(env.protocol, env.secrets)
  ) {
    if (env.resourceAttributes["service.instance.id"] !== undefined) {
      logger.warn("Ignoring service.instance.id of OTEL_RESOURCE_ATTRIBUTES, telemetry events identify this process", {
        processId,
      });
    }
    const counting = this.counting(exporter);
    this.records = new BatchLogRecordProcessor({exporter: counting, maxQueueSize: SDK_QUEUE_SIZE});
    this.contexts = new BatchLogRecordProcessor({
      exporter: counting,
      maxQueueSize: SDK_QUEUE_SIZE,
      maxExportBatchSize: 1,
    });
    this.provider = new LoggerProvider({
      resource: resourceFromAttributes({
        ...env.resourceAttributes,
        "service.name": env.serviceName,
        "service.instance.id": processId,
      }),
      logRecordLimits: {attributeCountLimit: MAX_ATTRIBUTES, attributeValueLengthLimit: Infinity},
      processors: [
        {
          onEmit: (logRecord) => {
            const emitting = this.emitting;
            // An attribute the SDK dropped, for a limit or a value it cannot export, leaves no record to deliver
            this.admitted =
              emitting !== null &&
              logRecord.droppedAttributesCount === 0 &&
              Object.keys(logRecord.attributes).length === emitting.attributes;
            if (!this.admitted || emitting === null) return;
            if (emitting.context === null) {
              this.records.onEmit(logRecord);
            } else {
              this.retainedLogs.set(logRecord, emitting.context);
              this.contexts.onEmit(logRecord);
            }
          },
          forceFlush: async () => {
            await Promise.all([this.records.forceFlush(), this.contexts.forceFlush()]);
          },
          // Both queues share the exporter, which only the last of them to drain may shut down
          shutdown: async () => {
            await Promise.all([this.records.shutdown(), this.contexts.shutdown()]);
            await exporter.shutdown();
          },
        },
      ],
    });
  }

  export(record: TelemetryRecord, replay = false): void {
    const context = this.getRetained(record, replay);
    if (replay && (context === null || context.pending || context.dropped || this.closed)) return;
    if (this.closed) {
      this.drop(record.event_name, "shutdown");
      if (context) context.dropped = true;
      return;
    }
    if (this.pending >= MAX_PENDING_RECORDS) {
      // A context waits for its next announcement
      if (context === null) this.drop(record.event_name, "queue_full");
      return;
    }
    this.pending++;
    if (context) {
      context.pending = true;
    } else {
      this.addPending(record.event_name, 1);
    }

    let admitted = false;
    try {
      const unixNs = BigInt(record.timestamp_unix_ns);
      const attributes = toLogAttributes(record);
      this.emitting = {attributes: Object.values(attributes).filter((value) => value !== undefined).length, context};
      this.provider.getLogger(INSTRUMENTATION_SCOPE, INSTRUMENTATION_VERSION).emit({
        eventName: record.event_name,
        // The SDK sends a missing body as an empty value, which the contract refuses as a structured body
        body: record.event_name,
        timestamp: [Number(unixNs / 1_000_000_000n), Number(unixNs % 1_000_000_000n)],
        severityNumber: SeverityNumber.INFO,
        attributes,
      });
      admitted = this.admitted;
    } catch (e) {
      this.logger.debug("Failed to emit pq telemetry", {event: record.event_name}, e as Error);
    } finally {
      this.emitting = null;
      this.admitted = false;
    }
    if (admitted) return;

    // Refused before any export call, as it would be again
    this.pending--;
    if (context === null) {
      this.addPending(record.event_name, -1);
    } else {
      context.pending = false;
      // The context it announces again stays as it was
      if (replay) return;
      context.dropped = true;
    }
    this.drop(record.event_name, "record_invalid");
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
      this.abandoned = true;
      for (const [event, count] of this.pendingRecords) {
        if (count > 0) this.drop(event, "shutdown", count);
        this.pendingRecords.set(event, 0);
      }
      for (const context of this.retained.values()) {
        if (context.acknowledged || context.dropped) continue;
        context.dropped = true;
        this.drop(context.record.event_name, "shutdown");
      }
    }
  }

  /** The state of a context the families announce again, which its first export begins */
  private getRetained(record: TelemetryRecord, replay: boolean): RetainedContext | null {
    if (!isContextEvent(record.event_name)) return null;
    const key = `${record.process_id}:${record.event_seq}`;
    let context = this.retained.get(key) ?? null;
    if (context === null && !replay) {
      context = {record, pending: false, acknowledged: false, dropped: false};
      this.retained.set(key, context);
    }
    return context;
  }

  private addPending(event: TelemetryEvent, count: number): void {
    this.pendingRecords.set(event, (this.pendingRecords.get(event) ?? 0) + count);
  }

  private drop(event: TelemetryEvent | typeof UNKNOWN_EVENT, reason: DropReason, count = 1): void {
    this.metrics?.dropped.inc({event, reason}, count);
  }

  private settle(logs: ReadableLogRecord[], rejected: number | null, error: Error | undefined): void {
    if (this.abandoned) return;
    this.pending -= logs.length;
    const contexts: RetainedContext[] = [];
    const records: ReadableLogRecord[] = [];
    for (const log of logs) {
      const context = this.retainedLogs.get(log);
      if (context) {
        context.pending = false;
        contexts.push(context);
      } else {
        this.addPending(log.eventName as TelemetryEvent, -1);
        records.push(log);
      }
    }

    if (rejected === null) {
      this.metrics?.exportErrors.inc();
      for (const log of records) this.drop(log.eventName as TelemetryEvent, "export_failed");
      this.logger.debug("Failed to export pq telemetry", {records: logs.length}, error);
    } else if (rejected === 0) {
      for (const context of contexts) context.acknowledged = true;
    } else {
      this.metrics?.rejectedSubmissions.inc({event: getEventOf(logs)}, rejected);
      // Contexts are not lost to a rejection, so only what exceeds them is known to be
      if (rejected > contexts.length) this.drop(getEventOf(records), "export_rejected", rejected - contexts.length);
    }

    const reconnected = this.disconnected && rejected !== null;
    this.disconnected = rejected === null;
    if (reconnected) {
      // The contexts of this call have their answer, which is never retried
      for (const context of this.retained.values()) {
        if (!contexts.includes(context)) this.export(context.record, true);
      }
    }
  }

  private counting(exporter: AcknowledgingLogExporter): LogRecordExporter {
    return {
      export: (logs: ReadableLogRecord[], resultCallback) => {
        let settled = false;
        const finish: typeof resultCallback = (result) => {
          if (settled) return;
          settled = true;
          const response = exporter.takeResponse();
          resultCallback(result);
          // 0 is success
          const rejected = result.code === 0 ? getRejectedCount(response, logs.length) : null;
          this.settle(
            logs,
            rejected,
            result.error ?? (response instanceof Error ? response : Error("Invalid acknowledgement"))
          );
        };
        try {
          exporter.export(logs, finish);
        } catch (e) {
          finish({code: 1, error: e as Error});
        }
      },
      // The processor of both queues shuts the exporter down
      shutdown: async () => {},
      forceFlush: () => exporter.forceFlush(),
    };
  }
}
