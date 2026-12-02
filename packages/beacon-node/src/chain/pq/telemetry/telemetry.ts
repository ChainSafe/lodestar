import {randomUUID} from "node:crypto";
import os from "node:os";
import {BeaconConfig} from "@lodestar/config";
import {ForkName} from "@lodestar/params";
import {computeTimeAtSlot} from "@lodestar/state-transition";
import {CommitteeIndex, Slot} from "@lodestar/types";
import {toHex} from "@lodestar/utils";
import {INSTRUMENTATION_SCOPE, INSTRUMENTATION_VERSION, PqTelemetryMetrics} from "./exporter.js";
import {
  DropReason,
  MergeWorkload,
  OperationOutcome,
  Point,
  PqEvent,
  PqTelemetryExporter,
  ReadyKind,
  Reason,
  RecordData,
  Ref,
  SCHEMA_VERSION,
  TelemetryRecord,
  TimePoint,
  Workload,
} from "./types.js";

const CONTEXT_ID = "context-1";
/** A collector that lost its connection needs the context of the records that follow again */
const CONTEXT_ANNOUNCE_INTERVAL_MS = 10 * 60 * 1000;
/** Duties and merge sequences of slots this far behind the newest are forgotten */
const SLOTS_RETAINED = 64;
const NOT_EXPOSED: Point = {missing: "not_exposed"};
const NOT_REACHED: Point = {missing: "not_reached"};

export type PqTelemetryOpts = {
  nodeId: string;
  serviceName: string;
  clientCommit: string;
  proverLogInvRate: number;
  genesisTime: number;
  /** The committees of a slot, as of the head */
  getCommitteesPerSlot: (slot: Slot) => number;
};

/**
 * The `pq.*` measurement events of this node: its duties as an aggregator and a proposer, and
 * the proofs it makes for them.
 *
 * A proof is timed around the call into the leanVM addon, which holds whatever the proof waited
 * behind another: the addon does not expose when the prover itself starts and ends.
 */
export class PqTelemetry {
  readonly processId = randomUUID();
  private readonly originWallNs = BigInt(Date.now()) * 1_000_000n;
  private readonly originMonoNs = process.hrtime.bigint();
  private readonly context: TelemetryRecord;
  private readonly announce: NodeJS.Timeout;
  private readonly exporter: PqTelemetryExporter;
  private readonly dutySlots = new Map<string, Slot>();
  private readonly mergeAttempts = new Map<Slot, number>();
  private eventSeq = 0;
  private refCount = 0;

  constructor(
    private readonly config: BeaconConfig,
    private readonly opts: PqTelemetryOpts,
    createExporter: (processId: string) => PqTelemetryExporter,
    private readonly metrics: PqTelemetryMetrics | null
  ) {
    this.exporter = createExporter(this.processId);
    const dropReasons: DropReason[] = ["queue_full", "export_failed", "shutdown"];
    for (const event of Object.values(PqEvent)) {
      metrics?.generated.inc({event}, 0);
      for (const reason of dropReasons) metrics?.dropped.inc({event, reason}, 0);
    }
    metrics?.exportErrors.inc(0);

    this.context = this.emit(PqEvent.context, {
      network: config.CONFIG_NAME,
      genesis_root: toHex(config.genesisValidatorsRoot),
      genesis_unix_ns: msToNs(opts.genesisTime * 1000),
      slot_ns: msToNs(config.getSlotComponentDurationMs(ForkName.pq, 10_000)),
      client_commit: opts.clientCommit,
      proof_parameters: {log_inverse_rate: opts.proverLogInvRate},
      hardware_ref: `host:${os.hostname()}`,
      metrics_node_ref: opts.nodeId,
      // leanVM starts a thread per core
      effective_prover_threads: os.availableParallelism(),
      schedule_ref: `config:${config.CONFIG_NAME}`,
      gossip_id_algorithm: "sha256(MESSAGE_DOMAIN_VALID_SNAPPY + uint64(len(topic)) + topic + uncompressed)[:20]",
      instrumentation_revision: `${INSTRUMENTATION_SCOPE}/${INSTRUMENTATION_VERSION}`,
      hooks: {
        receipt: {code_location: "unavailable: not instrumented", decompression: "unknown", deduplication: "unknown"},
        validation_start: "unavailable: not instrumented",
        validation_finish: "unavailable: not instrumented",
        usable: "unavailable: not instrumented",
        publish: "unavailable: not instrumented",
        backend_start: "unavailable: the leanVM addon does not expose it",
        backend_finish: "unavailable: the leanVM addon does not expose it",
        backend_scope: "unavailable: the leanVM addon does not expose the native call",
        caller_scope:
          "aggregateXmssSignatures of @lodestar/native/leanvm, from call to settlement: input copy, the libuv " +
          "worker queue, the wait behind another proof and lean_vm::aggregate",
        proof_verify_scope: "unavailable: not instrumented",
        validation_batching: "unknown",
        validation_batch: "unavailable: not instrumented",
      },
      unavailable: ["prover_revision"],
    });

    this.announce = setInterval(() => this.exporter.export(this.context), CONTEXT_ANNOUNCE_INTERVAL_MS);
    this.announce.unref();
  }

  now(): TimePoint {
    const monoNs = process.hrtime.bigint() - this.originMonoNs;
    return {process_id: this.processId, unix_ns: String(this.originWallNs + monoNs), mono_ns: String(monoNs)};
  }

  /**
   * The duty of this node's aggregator of a committee, made known if it is not. `position` is the
   * aggregator's in the aggregation committee: without it, the first's times are given.
   */
  committeeDuty(slot: Slot, committeeIndex: CommitteeIndex, committeeMembers: number, position?: number): Ref {
    const id = `committee:${slot}:${committeeIndex}`;
    if (!this.dutySlots.has(id)) {
      const slotStartMs = computeTimeAtSlot(this.config, slot, this.opts.genesisTime) * 1000;
      this.schedule(id, slot, {
        kind: "committee",
        collection_unix_ns: msToNs(slotStartMs + this.config.getAggregationCutoffMs(ForkName.pq, position ?? 0)),
        broadcast_unix_ns: msToNs(slotStartMs + this.config.getAggregateDueMs(ForkName.pq, position ?? 0)),
        committee_index: committeeIndex,
        committee_members: committeeMembers,
        committees_per_slot: this.opts.getCommitteesPerSlot(slot),
        ...(position === undefined ? {} : {aggregator_position: position}),
      });
    }
    return this.ref(id);
  }

  /** The duty of this node's proposer of a slot, made known if it is not */
  proposalDuty(slot: Slot): Ref {
    const id = `proposal:${slot}`;
    if (!this.dutySlots.has(id)) {
      this.schedule(id, slot, {
        kind: "proposal",
        proposal_unix_ns: msToNs(computeTimeAtSlot(this.config, slot, this.opts.genesisTime) * 1000),
      });
    }
    return this.ref(id);
  }

  /** The proof of a committee's single attestations, for its aggregator */
  committeeOperation(
    slot: Slot,
    committeeIndex: CommitteeIndex,
    committeeMembers: number,
    signatures: number
  ): PqOperation {
    return new PqOperation(this, this.committeeDuty(slot, committeeIndex, committeeMembers), {
      kind: "committee",
      purpose: "committee_duty",
      vote_slot: slot,
      committee_index: committeeIndex,
      committees_per_slot: this.opts.getCommitteesPerSlot(slot),
      committee_members: committeeMembers,
      signatures,
    });
  }

  /** One attempt to merge the attestation proofs of a block, in as many calls as it takes */
  mergePlan(proposalSlot: Slot, voteSlots: Slot[]): PqMergePlan {
    return new PqMergePlan(this, this.proposalDuty(proposalSlot), {
      proposal_slot: proposalSlot,
      vote_slots: Array.from(new Set(voteSlots)).sort((a, b) => a - b),
      sequence: this.ref(`sequence:${proposalSlot}`),
      plan: this.newRef("plan"),
    });
  }

  /** Counts the merges asked for a block, whatever came of them */
  nextMergeAttempt(proposalSlot: Slot): number {
    const attempt = (this.mergeAttempts.get(proposalSlot) ?? 0) + 1;
    this.mergeAttempts.set(proposalSlot, attempt);
    return attempt;
  }

  newRef(kind: string): Ref {
    return this.ref(`${kind}-${++this.refCount}`);
  }

  emit(event: PqEvent, data: RecordData, at: TimePoint = this.now()): TelemetryRecord {
    const record: TelemetryRecord = {
      schema_version: SCHEMA_VERSION,
      event_name: event,
      node_id: this.opts.nodeId,
      service_name: this.opts.serviceName,
      process_id: this.processId,
      event_seq: this.eventSeq++,
      context_id: CONTEXT_ID,
      timestamp_unix_ns: at.unix_ns,
      mode: "production",
      data,
    };
    this.metrics?.generated.inc({event});
    this.exporter.export(record);
    return record;
  }

  async close(): Promise<void> {
    clearInterval(this.announce);
    await this.exporter.close();
  }

  private schedule(id: string, slot: Slot, fields: RecordData): void {
    this.dutySlots.set(id, slot);
    for (const [knownId, knownSlot] of this.dutySlots) {
      if (knownSlot + SLOTS_RETAINED < slot) this.dutySlots.delete(knownId);
    }
    for (const proposalSlot of this.mergeAttempts.keys()) {
      if (proposalSlot + SLOTS_RETAINED < slot) this.mergeAttempts.delete(proposalSlot);
    }
    const known = this.now();
    this.emit(PqEvent.dutyScheduled, {duty: this.ref(id), revision: 0, slot, known, ...fields}, known);
  }

  private ref(id: string): Ref {
    return {process_id: this.processId, id};
  }
}

/** One call into the prover, from when it is asked for to what came of it */
export class PqOperation {
  private readonly admitted: RecordData;

  constructor(
    private readonly telemetry: PqTelemetry,
    duty: Ref,
    workload: Workload
  ) {
    const queued = telemetry.now();
    this.admitted = {operation: telemetry.newRef("operation"), duty, duty_revision: 0, workload, queued};
    telemetry.emit(PqEvent.operationAdmitted, this.admitted, queued);
  }

  /** Times `prove`, whose proof is for its consumer to use once this returns */
  async run<T extends {proof: Uint8Array}>(readyKind: ReadyKind, prove: () => Promise<T>): Promise<T> {
    const callerStarted = this.telemetry.now();
    try {
      const proven = await prove();
      const finished = this.telemetry.now();
      this.complete(callerStarted, finished, "success", "none", {
        ready: finished,
        ready_kind: readyKind,
        output_proof_bytes: proven.proof.length,
      });
      return proven;
    } catch (e) {
      this.complete(callerStarted, this.telemetry.now(), "failed", "backend_error", {ready: NOT_REACHED});
      throw e;
    }
  }

  private complete(
    callerStarted: TimePoint,
    callerFinished: TimePoint,
    outcome: OperationOutcome,
    reason: Reason,
    fields: RecordData
  ): void {
    this.telemetry.emit(
      PqEvent.operationCompleted,
      {
        ...this.admitted,
        started: NOT_EXPOSED,
        backend_finished: NOT_EXPOSED,
        caller_started: callerStarted,
        caller_finished: callerFinished,
        terminal: callerFinished,
        timing_scope: "caller",
        outcome,
        reason,
        ...fields,
      },
      callerFinished
    );
  }
}

type MergePlanFields = Pick<MergeWorkload, "proposal_slot" | "vote_slots" | "sequence" | "plan">;

/** The calls of one merge: leanVM takes a bounded number of proofs at once */
export class PqMergePlan {
  private calls = 0;

  constructor(
    private readonly telemetry: PqTelemetry,
    private readonly duty: Ref,
    private readonly fields: MergePlanFields
  ) {}

  /**
   * A call of the plan. `inputMessages` is how many attestation data its proofs and signatures
   * are for.
   */
  call(inputProofs: number, rawSignatures: number, inputMessages: number): PqOperation {
    return new PqOperation(this.telemetry, this.duty, {
      kind: "merge",
      purpose: "proposal_preparation",
      ...this.fields,
      input_proofs: inputProofs,
      raw_signatures: rawSignatures,
      input_messages: inputMessages,
      attempt_index: this.telemetry.nextMergeAttempt(this.fields.proposal_slot),
      plan_call_index: ++this.calls,
    });
  }
}

function msToNs(ms: number): string {
  return String(BigInt(Math.round(ms)) * 1_000_000n);
}
