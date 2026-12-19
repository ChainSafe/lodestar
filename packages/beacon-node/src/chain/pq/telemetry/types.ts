import type {izar} from "@lodestar/types";

/**
 * The records of the `pq.*` measurement events, in the normalized form of the contract:
 * https://github.com/ethDreamer/pq-measurement-spec/blob/2644078e0afb5e9f3d5de3f77cbd3767ea3882a4/spec/pq.md
 */

export const SCHEMA_VERSION = "eth.telemetry/0.6";

export enum PqEvent {
  context = "pq.context",
  aggregateReceived = "pq.aggregate_received",
  aggregateReceiveIncomplete = "pq.aggregate_receive_incomplete",
  aggregateProcessed = "pq.aggregate_processed",
  aggregatePublication = "pq.aggregate_publication",
  operationAdmitted = "pq.operation_admitted",
  operationCompleted = "pq.operation_completed",
  dutyScheduled = "pq.duty_scheduled",
  dutyCompleted = "pq.duty_completed",
  aggregateTraffic = "pq.aggregate_traffic",
}

/**
 * The events of the `cl` family, of signed blocks and signed payload envelopes:
 * https://github.com/ethDreamer/pq-measurement-spec/blob/2644078e0afb5e9f3d5de3f77cbd3767ea3882a4/spec/cl.md
 */
export enum ClEvent {
  context = "eth.cl.context",
  objectPublication = "eth.cl.object_publication",
  objectReceived = "eth.cl.object_received",
  objectProcessed = "eth.cl.object_processed",
  objectStage = "eth.cl.object_stage",
  attestationSubscription = "eth.cl.attestation_subscription",
}

export type TelemetryEvent = PqEvent | ClEvent;

/** A family of events `--telemetry-events` selects */
export type TelemetryFamily = "pq" | "cl" | "cl-ptc" | "cl-attestation";

/** Why a record this process made is not delivered */
export type DropReason = "queue_full" | "export_failed" | "shutdown";

export type TimePoint = {process_id: string; unix_ns: string; mono_ns: string};
/** Raw wall and monotonic clock pair captured on any thread of this process */
export type RawTimePoint = {unixNs: bigint; monoNs: bigint};

export function captureRawTimePoint(): RawTimePoint {
  return {unixNs: BigInt(Date.now()) * 1_000_000n, monoNs: process.hrtime.bigint()};
}

export type Missing<R extends string> = {missing: R};
export type Point = TimePoint | Missing<"not_reached" | "not_exposed" | "not_applicable">;
export const NOT_EXPOSED: Point = {missing: "not_exposed"};
export const NOT_REACHED: Point = {missing: "not_reached"};
export const NOT_APPLICABLE: Point = {missing: "not_applicable"};
export type Ref = {process_id: string; id: string};
/** A gossip message of the `cl` family, by the topic it is on and its message id */
export type Message = {topic: string; gossip_id: string};
export type GossipsubAggregateMessage = {topic: string; transport: "gossipsub"; gossip_message_id: string};
export type WaggleAggregateMessage = {
  topic: string;
  transport: "waggle";
  woof_header_root: string;
  slot: number;
  aggregator_index: number;
};
/** An aggregate, by the transport that carries it and the id that transport gives it */
export type AggregateMessage = GossipsubAggregateMessage | WaggleAggregateMessage;

/**
 * What the queue an attempt was submitted to made of it. Every gossip queue of this node takes what
 * it is given, so an attempt is accepted or its submission is unknown: a later eviction to make
 * room is not observed. Inline waggle processing has no queue (`not_applicable`).
 */
export type Admission =
  | {outcome: "accepted"; at: Missing<"not_exposed">}
  | {outcome: "unknown"}
  | {outcome: "not_applicable"};
export const ADMISSION_ACCEPTED: Admission = {outcome: "accepted", at: {missing: "not_exposed"}};
export const ADMISSION_UNKNOWN: Admission = {outcome: "unknown"};
export const ADMISSION_NOT_APPLICABLE: Admission = {outcome: "not_applicable"};

/** The summary of an attempt or a publication, closed with what came of it, at its expiry, or on shutdown */
export type Closed = {at: TimePoint; cause: "resolved" | "expired" | "interrupted"};

/**
 * What came of a publish: refused on this node before the network was called (`local`), or what the
 * call returned (`network`). `pending` when the call has not returned, `unknown` when it is not known
 * whether it was made.
 */
export type PublicationResult =
  | {outcome: "pending" | "unknown"}
  | {outcome: "accepted"; stage: "network"; at: TimePoint; reason: "none" | "accepted_zero_recipients"}
  | {outcome: "duplicate_suppressed"; stage: "network"; at: TimePoint; reason: "duplicate"}
  | {outcome: "failed"; stage: "local"; at: TimePoint; reason: "encode_error" | "no_topic" | "no_peers" | "other"}
  | {outcome: "failed"; stage: "network"; at: TimePoint; reason: "encode_error" | "no_peers" | "other"};

export type Reason =
  | "none"
  | "invalid"
  | "duplicate"
  | "already_covered"
  | "missing_state"
  | "no_inputs"
  | "deadline"
  | "reorg"
  | "shutdown"
  | "backend_error"
  | "queue_full"
  | "other"
  | "decode_error"
  | "early_gate"
  | "dependency_timeout"
  | "pool_error"
  | "duplicate_suppressed"
  | "accepted_zero_recipients";

export type CommitteeWorkload = {
  kind: "committee";
  purpose: "committee_duty";
  vote_slot: number;
  committee_index: number;
  committees_per_slot: number;
  committee_members: number;
  signatures: number;
};

export type MergeWorkload = {
  kind: "merge";
  purpose: "proposal_preparation";
  proposal_slot: number;
  vote_slots: number[];
  input_proofs: number;
  raw_signatures: number;
  input_messages: number;
  sequence: Ref;
  attempt_index: number;
  plan: Ref;
  plan_call_index: number;
};

export type Workload = CommitteeWorkload | MergeWorkload;

export type OperationOutcome = "success" | "failed" | "expired" | "cancelled" | "discarded_late";
export type ReadyKind = "committee" | "intermediate" | "proposal" | "reusable";

export type DutyOutcome =
  | "published"
  | "suppressed"
  | "no_inputs"
  | "empty"
  | "unavailable"
  | "failed"
  | "cancelled"
  | "superseded"
  | "missed_deadline";

export type RecordData = Record<string, unknown>;

export type TelemetryRecord = {
  schema_version: typeof SCHEMA_VERSION;
  event_name: TelemetryEvent;
  node_id: string;
  service_name: string;
  process_id: string;
  event_seq: number;
  context_id: string;
  timestamp_unix_ns: string;
  mode: "production";
  data: RecordData;
};

/** Takes the records of a process to their collector. It never blocks or throws. */
export interface PqTelemetryExporter {
  export(record: TelemetryRecord): void;
  close(): Promise<void>;
}

/** Told of one publish to the network: when it is asked for, and what comes of it */
export interface PqPublishObserver {
  requested(topic: string, data: Uint8Array): void;
  returned(recipients: number): void;
  /** With what the publish threw. Without `requested` before it, the message could not be serialized. */
  failed(e: unknown): void;
}

/** Sentinel offset in `waggle_progress.piece_offsets_us` for a chunk never retained */
export const WAGGLE_PIECE_MISSING = 0xffffffff;

export type WaggleProgressRaw = {
  headerReady: RawTimePoint | null;
  firstValidPiece: RawTimePoint | null;
  pieceOffsetsUs: number[];
};

export type WaggleCompletedTelemetry = {
  id: izar.AggregateId;
  trackingId: string;
  reconstructionReady: RawTimePoint;
  progress?: WaggleProgressRaw;
};

export type WaggleIncompleteOutcome = "failed" | "expired" | "cancelled";
export type WaggleIncompleteReason = "assembly_error" | "invalid" | "timeout" | "cancelled";

export type WaggleIncompleteEvent = {
  topic: string;
  id: izar.AggregateId;
  trackingId: string;
  terminal: RawTimePoint;
  outcome: WaggleIncompleteOutcome;
  reason: WaggleIncompleteReason;
  reconstructionReady: RawTimePoint | null;
  progress?: WaggleProgressRaw;
};

export type WagglePublishResult =
  | {outcome: "accepted"; invoked: RawTimePoint; at: RawTimePoint}
  | {outcome: "no_topic"; at: RawTimePoint};

/** Told of one waggle aggregate publish, from handoff to native admission or refusal */
export type WagglePublishObserver = (result: WagglePublishResult | "encode_error" | "network_error") => void;

/** One observer of several, or none of none */
export function joinPublishObservers(...observers: (PqPublishObserver | undefined)[]): PqPublishObserver | undefined {
  const present = observers.filter((observer) => observer !== undefined);
  if (present.length <= 1) return present[0];
  return {
    requested: (topic, data) => {
      for (const observer of present) observer.requested(topic, data);
    },
    returned: (recipients) => {
      for (const observer of present) observer.returned(recipients);
    },
    failed: (e) => {
      for (const observer of present) observer.failed(e);
    },
  };
}
