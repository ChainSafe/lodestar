import {randomUUID} from "node:crypto";
import {Logger} from "@lodestar/utils";
import {PqTelemetryMetrics} from "./exporter.js";
import {TelemetryGuard} from "./guard.js";
import {
  DropReason,
  PqPublishObserver,
  PqTelemetryExporter,
  RawTimePoint,
  RecordData,
  Ref,
  SCHEMA_VERSION,
  TelemetryEvent,
  TelemetryRecord,
  TimePoint,
} from "./types.js";

const DROP_REASONS: DropReason[] = ["queue_full", "export_failed", "shutdown"];
/** The pending summaries a process tracks at once, which the `cl` contract bounds and shares */
const MAX_PENDING_SUMMARIES = 4096;

/**
 * What the event families of a process share: its identity, its clocks, the one sequence its
 * records are numbered in and the exporter that takes them.
 */
export class TelemetrySession {
  readonly processId = randomUUID();
  private readonly originWallNs = BigInt(Date.now()) * 1_000_000n;
  private readonly originMonoNs = process.hrtime.bigint();
  private readonly exporter: PqTelemetryExporter;
  private readonly hooks: TelemetryGuard;
  private readonly closers: (() => void)[] = [];
  private eventSeq = 0;
  private refCount = 0;
  private pendingSummaries = 0;

  constructor(
    private readonly identity: {nodeId: string; serviceName: string},
    createExporter: (processId: string) => PqTelemetryExporter,
    readonly metrics: PqTelemetryMetrics | null,
    logger: Logger
  ) {
    this.hooks = new TelemetryGuard(logger);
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

  /** Now on both clocks, each read where this is called: the wall clock with its steps, to the millisecond */
  now(): TimePoint {
    return {
      process_id: this.processId,
      unix_ns: String(BigInt(Date.now()) * 1_000_000n),
      mono_ns: String(process.hrtime.bigint() - this.originMonoNs),
    };
  }

  /** Formats a clock reading taken on any thread of this process in this session's monotonic origin */
  toTimePoint(raw: RawTimePoint): TimePoint {
    return {
      process_id: this.processId,
      unix_ns: String(raw.unixNs),
      mono_ns: String(raw.monoNs - this.originMonoNs),
    };
  }

  /**
   * The label of a nominal boundary on the monotonic clock of the process, `process.hrtime.bigint()`
   * as any of its threads reads it. Its wall time is mapped from the one pair of readings this began
   * with and does not follow a step of the wall clock: for the windows of traffic alone, which no
   * clock was read at. Every other point is a reading, `now`.
   *
   * https://github.com/ethDreamer/pq-measurement-spec/blob/2644078e0afb5e9f3d5de3f77cbd3767ea3882a4/spec/pq.md#short-aggregate-traffic-buckets
   */
  timeAt(hrtimeNs: bigint): TimePoint {
    const monoNs = hrtimeNs - this.originMonoNs;
    return {process_id: this.processId, unix_ns: String(this.originWallNs + monoNs), mono_ns: String(monoNs)};
  }

  /**
   * A reading of both clocks taken on another thread of the process, which shares them: the wall
   * clock in nanoseconds and `process.hrtime.bigint()`, read together where the observation was
   * made.
   */
  pointAt(wallNs: bigint, hrtimeNs: bigint): TimePoint {
    return {process_id: this.processId, unix_ns: String(wallNs), mono_ns: String(hrtimeNs - this.originMonoNs)};
  }

  /** Claims one of the pending summaries the process may track at once. False when all are taken. */
  takeSummarySlot(): boolean {
    if (this.pendingSummaries >= MAX_PENDING_SUMMARIES) return false;
    this.pendingSummaries++;
    return true;
  }

  releaseSummarySlot(): void {
    if (this.pendingSummaries > 0) this.pendingSummaries--;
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
    this.guard("reannounce", () => this.exporter.export(record));
  }

  /**
   * Runs a hook, which the code that is measured calls: what it throws is logged and goes no
   * further. Gives what `fn` returns, or undefined if it throws.
   */
  guard<T>(hook: string, fn: () => T): T | undefined {
    return this.hooks.run(hook, fn);
  }

  /** The observer `create` makes, kept from throwing into the publish it is told of: one of nothing if `create` throws */
  publishObserver(hook: string, create: () => PqPublishObserver): PqPublishObserver {
    const observer = this.guard(hook, create);
    return {
      requested: (topic, data) => {
        this.guard(hook, () => observer?.requested(topic, data));
      },
      returned: (recipients) => {
        this.guard(hook, () => observer?.returned(recipients));
      },
      failed: (e) => {
        this.guard(hook, () => observer?.failed(e));
      },
    };
  }

  /** Runs `closer` when the session closes, before its exporter does */
  onClose(closer: () => void): void {
    this.closers.push(closer);
  }

  async close(): Promise<void> {
    for (const closer of this.closers) this.guard("close", closer);
    try {
      await this.exporter.close();
    } catch (e) {
      this.hooks.failed("close", e);
    }
  }
}
