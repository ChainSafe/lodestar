import {randomUUID} from "node:crypto";
import {PqTelemetryMetrics} from "./exporter.js";
import {
  DropReason,
  PqTelemetryExporter,
  RecordData,
  Ref,
  SCHEMA_VERSION,
  TelemetryEvent,
  TelemetryRecord,
  TimePoint,
} from "./types.js";

const DROP_REASONS: DropReason[] = ["queue_full", "export_failed", "shutdown"];

/**
 * What the event families of a process share: its identity, its clocks, the one sequence its
 * records are numbered in and the exporter that takes them.
 */
export class TelemetrySession {
  readonly processId = randomUUID();
  private readonly originWallNs = BigInt(Date.now()) * 1_000_000n;
  private readonly originMonoNs = process.hrtime.bigint();
  private readonly exporter: PqTelemetryExporter;
  private readonly closers: (() => void)[] = [];
  private eventSeq = 0;
  private refCount = 0;

  constructor(
    private readonly identity: {nodeId: string; serviceName: string},
    createExporter: (processId: string) => PqTelemetryExporter,
    readonly metrics: PqTelemetryMetrics | null
  ) {
    this.exporter = createExporter(this.processId);
    metrics?.exportErrors.inc(0);
  }

  /** Makes the counters of `events` read zero before the first of them is made */
  registerEvents(events: TelemetryEvent[]): void {
    for (const event of events) {
      this.metrics?.generated.inc({event}, 0);
      for (const reason of DROP_REASONS) this.metrics?.dropped.inc({event, reason}, 0);
    }
  }

  now(): TimePoint {
    return this.timeAt(process.hrtime.bigint());
  }

  /**
   * The time point of a reading of the monotonic clock of the process, `process.hrtime.bigint()`,
   * taken on any of its threads since this began. Its wall time is that of the one pair of
   * readings this began with, so it does not follow a step of the wall clock.
   */
  timeAt(hrtimeNs: bigint): TimePoint {
    const monoNs = hrtimeNs - this.originMonoNs;
    return {process_id: this.processId, unix_ns: String(this.originWallNs + monoNs), mono_ns: String(monoNs)};
  }

  /** Now on both clocks, each read where this is called: the wall clock with its steps, to the millisecond */
  nowPaired(): TimePoint {
    return {
      process_id: this.processId,
      unix_ns: String(BigInt(Date.now()) * 1_000_000n),
      mono_ns: String(process.hrtime.bigint() - this.originMonoNs),
    };
  }

  newRef(kind: string): Ref {
    return {process_id: this.processId, id: `${kind}-${++this.refCount}`};
  }

  ref(id: string): Ref {
    return {process_id: this.processId, id};
  }

  emit(event: TelemetryEvent, contextId: string, data: RecordData, at: TimePoint): TelemetryRecord {
    const record: TelemetryRecord = {
      schema_version: SCHEMA_VERSION,
      event_name: event,
      node_id: this.identity.nodeId,
      service_name: this.identity.serviceName,
      process_id: this.processId,
      event_seq: this.eventSeq++,
      context_id: contextId,
      timestamp_unix_ns: at.unix_ns,
      mode: "production",
      data,
    };
    this.metrics?.generated.inc({event});
    this.exporter.export(record);
    return record;
  }

  /** Sends a record made before once more, as it is */
  reannounce(record: TelemetryRecord): void {
    this.exporter.export(record);
  }

  /** Runs `closer` when the session closes, before its exporter does */
  onClose(closer: () => void): void {
    this.closers.push(closer);
  }

  async close(): Promise<void> {
    for (const closer of this.closers) closer();
    await this.exporter.close();
  }
}
