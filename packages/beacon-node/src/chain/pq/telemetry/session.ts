import {randomUUID} from "node:crypto";
import {Logger} from "@lodestar/utils";
import {PqTelemetryMetrics, UNKNOWN_EVENT} from "./exporter.js";
import {SESSION_HOOKS, TelemetryGuard, TelemetryHook} from "./guard.js";
import {
  ClockReading,
  DropReason,
  PqPublishObserver,
  PqTelemetryExporter,
  RecordData,
  Ref,
  SCHEMA_VERSION,
  TelemetryEvent,
  TelemetryRecord,
  TimePoint,
} from "./types.js";

const DROP_REASONS: DropReason[] = ["queue_full", "record_invalid", "export_rejected", "export_failed", "shutdown"];
/** The wall clock resolution the contexts declare, that of `Date.now()` */
const WALL_RESOLUTION_NS = 1_000_000n;
/** The pending summaries a process tracks at once, which the `cl` contract bounds and shares */
const MAX_PENDING_SUMMARIES = 4096;

/**
 * What the event families of a process share: its identity, its clocks, the one sequence its
 * records are numbered in and the exporter that takes them.
 */
export class TelemetrySession {
  readonly processId = randomUUID();
  private readonly originMonoNs = process.hrtime.bigint();
  private readonly exporter: PqTelemetryExporter;
  private readonly hooks: TelemetryGuard<TelemetryHook>;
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
    this.hooks = new TelemetryGuard<TelemetryHook>(logger, (hook) => metrics?.hookFailures.inc({hook}));
    this.registerHooks(SESSION_HOOKS);
    this.exporter = createExporter(this.processId);
    metrics?.exportErrors.inc(0);
    metrics?.dropped.inc({event: UNKNOWN_EVENT, reason: "export_rejected"}, 0);
    metrics?.rejectedSubmissions.inc({event: UNKNOWN_EVENT}, 0);
  }

  /** Makes the counters of `events` read zero before the first of them is made */
  registerEvents(events: TelemetryEvent[]): void {
    for (const event of events) {
      this.metrics?.generated.inc({event}, 0);
      this.metrics?.rejectedSubmissions.inc({event}, 0);
      for (const reason of DROP_REASONS) this.metrics?.dropped.inc({event, reason}, 0);
    }
  }

  /** Makes the failure counters of `hooks` read zero before the first of them runs */
  registerHooks(hooks: readonly TelemetryHook[]): void {
    for (const hook of hooks) this.metrics?.hookFailures.inc({hook}, 0);
  }

  /** Now on both clocks, each read where this is called: the wall clock with its steps, to the millisecond */
  now(): TimePoint {
    return {
      process_id: this.processId,
      unix_ns: String(BigInt(Date.now()) * 1_000_000n),
      mono_ns: String(process.hrtime.bigint() - this.originMonoNs),
    };
  }

  /**
   * A reading of both clocks taken on another thread of the process, which shares them: the wall
   * clock in nanoseconds and `process.hrtime.bigint()`, read together where the observation was
   * made. The wall clock is floored to the resolution of `now()`, so that points order alike on
   * both clocks.
   */
  pointAt(wallNs: bigint, hrtimeNs: bigint): TimePoint {
    return {
      process_id: this.processId,
      unix_ns: String(wallNs - (wallNs % WALL_RESOLUTION_NS)),
      mono_ns: String(hrtimeNs - this.originMonoNs),
    };
  }

  pointOf(reading: ClockReading): TimePoint {
    return this.pointAt(BigInt(reading.unixMs) * 1_000_000n, reading.hrtimeNs);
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

  /** Sends a context made before once more, as it is */
  reannounce(record: TelemetryRecord): void {
    this.guard("reannounce", () => this.exporter.export(record, true));
  }

  /**
   * Runs a hook, which the code that is measured calls: what it throws is logged and goes no
   * further. Gives what `fn` returns, or undefined if it throws.
   */
  guard<T>(hook: TelemetryHook, fn: () => T): T | undefined {
    return this.hooks.run(hook, fn);
  }

  /** The observer `create` makes, kept from throwing into the publish it is told of: one of nothing if `create` throws */
  publishObserver(hook: TelemetryHook, create: () => PqPublishObserver | undefined): PqPublishObserver {
    const observer = this.guard(hook, create);
    return {
      requested: (topic, data) => {
        this.guard(hook, () => observer?.requested(topic, data));
      },
      returned: (recipients, observation) => {
        this.guard(hook, () => observer?.returned(recipients, observation));
      },
      failed: (e, clocks) => {
        this.guard(hook, () => observer?.failed(e, clocks));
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
