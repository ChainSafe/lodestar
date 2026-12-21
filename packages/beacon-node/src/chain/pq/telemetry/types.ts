export const SCHEMA_VERSION = "eth.telemetry/0.6";

export enum OrbitEvent {
  context = "eth.orbit.context",
  dutyScheduled = "eth.orbit.duty_scheduled",
  dutyCompleted = "eth.orbit.duty_completed",
  proposalAttempt = "eth.orbit.proposal_attempt",
  blockVerification = "eth.orbit.block_verification",
}

/**
 * The events of the `cl` family, of blocks, payload envelopes and individual attestations:
 * https://github.com/ethDreamer/pq-measurement-spec/blob/fbd01887e8869c4a4c8415082b25b15324648a5e/spec/cl.md
 */
export enum ClEvent {
  context = "eth.cl.context",
  objectPublication = "eth.cl.object_publication",
  objectReceived = "eth.cl.object_received",
  objectProcessed = "eth.cl.object_processed",
  objectStage = "eth.cl.object_stage",
  attestationSubscription = "eth.cl.attestation_subscription",
}

export type TelemetryEvent = ClEvent | OrbitEvent;

/** A family of events `--telemetry-events` selects */
export type TelemetryFamily = "cl" | "cl-attestation" | "orbit";

/** Why a record this process made is not delivered */
export type DropReason = "queue_full" | "record_invalid" | "export_rejected" | "export_failed" | "shutdown";

/** The deployment reference of a process its operator gave none: an unavailable source, as the contract writes it */
export const UNKNOWN_DEPLOYMENT_REF = "unknown";

/**
 * The message id rule of the gossip topics from altair on, those of every measured kind, as `msgIdFn`
 * computes it. Analysis compares the exact string: this is the label the other clients declare for it.
 */
export const GOSSIP_ID_RULE =
  "ethereum-altair:sha256(domain4||topic_len_le_u64||topic||uncompressed_ssz)[0..20];lowercase-0x-hex";

export type TimePoint = {process_id: string; unix_ns: string; mono_ns: string};
/** `Date.now()` and `process.hrtime.bigint()` read together, on whichever thread of the process observed the occurrence */
export type ClockReading = {unixMs: number; hrtimeNs: bigint};
export type Missing<R extends string> = {missing: R};
export type Point = TimePoint | Missing<"not_reached" | "not_exposed" | "not_applicable">;
/** A point a boundary that was passed has, when this implementation observes it */
export type ObservedPoint = TimePoint | Missing<"not_exposed">;
export const NOT_EXPOSED: Missing<"not_exposed"> = {missing: "not_exposed"};
export const NOT_REACHED: Point = {missing: "not_reached"};
export const NOT_APPLICABLE: Point = {missing: "not_applicable"};
export type Ref = {process_id: string; id: string};
/** A gossip message of the `cl` family, by the topic it is on and its message id */
export type Message = {topic: string; gossip_id: string};
/**
 * What the queue an attempt was submitted to made of it, when its add returned or its work began.
 * The gossip queues of blocks and envelopes drop the newest message when full, the one just added,
 * and evict none they took.
 */
export type Admission =
  | {outcome: "accepted"; at: TimePoint}
  | {outcome: "rejected"; at: TimePoint; reason: "queue_full" | "shutdown"}
  | {outcome: "unknown" | "not_reached" | "not_applicable"};
export const ADMISSION_UNKNOWN: Admission = {outcome: "unknown"};
export const ADMISSION_NOT_REACHED: Admission = {outcome: "not_reached"};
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
  | {outcome: "accepted"; stage: "network"; at: ObservedPoint; reason: "none" | "accepted_zero_recipients"}
  | {outcome: "duplicate_suppressed"; stage: "local" | "network"; at: ObservedPoint; reason: "duplicate"}
  | {outcome: "failed"; stage: "local" | "network"; at: ObservedPoint; reason: "encode_error" | "no_peers" | "other"};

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
  /** `replay` is a context exported before, announced again as it is */
  export(record: TelemetryRecord, replay?: boolean): void;
  close(): Promise<void>;
}

/** Both clocks read on the network thread immediately before gossipsub's publish and after it returned or threw */
export type GossipPublishClocks = {invoked: ClockReading; returned: ClockReading};
/** What the network thread observed of one publish to gossip: its clocks and the message id gossipsub computed, if any */
export type GossipPublishObservation = GossipPublishClocks & {msgId: string | null};
/** What a publish to gossip threw, by the fields of an error that cross the worker boundary */
export type GossipPublishError = {name: string; message: string; stack?: string};
/**
 * A publish to gossip: the number of its recipients with what the network thread observed of it,
 * or the error gossipsub's publish threw with the clocks around it
 */
export type ObservedGossipPublish =
  | {recipients: number; observation: GossipPublishObservation}
  | (GossipPublishClocks & {error: GossipPublishError});

/** Told of one publish to the network: when it is asked for, and what comes of it */
export interface PqPublishObserver {
  requested(topic: string, data: Uint8Array): void;
  returned(recipients: number, observation?: GossipPublishObservation): void;
  /**
   * With what the publish threw, and the clocks around gossipsub's publish if it was called. Without
   * `requested` before it, the message could not be serialized.
   */
  failed(e: unknown, clocks?: GossipPublishClocks): void;
}
