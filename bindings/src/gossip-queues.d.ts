import type {NativeAttestationResults} from "./gossip-validation.js";

export const gossipDependencyDecision: Readonly<{ready: 0; awaitBlock: 1; awaitPayload: 2; fatalPeer: 3}>;
export type GossipDependencyDecision = (typeof gossipDependencyDecision)[keyof typeof gossipDependencyDecision];

export interface DependencyCheck {
  token: bigint;
  kind: string;
  slot: number;
  root: Uint8Array;
  payloadPresent: boolean;
  parentBlockHash: Uint8Array | null;
  peerId: string;
}
/** An unknown block or payload a checked message names, for the host to search. */
export interface DependencySearch {
  kind: string;
  slot: number;
  root: Uint8Array;
  peerId: string;
  block: boolean;
  payload: boolean;
}
export interface GossipDelivery {
  token: bigint;
  context: string;
  slot: number | null;
  group: Uint8Array | null;
  data: Uint8Array;
  queueSeconds: number;
}
/** An attestation batch validated on the native lane. */
export interface NativeValidatedBatch {
  tokens: BigUint64Array;
  receipts: string[];
  messages: Uint8Array[];
  slots: (number | null)[];
  groups: (Uint8Array | null)[];
  queueSeconds: Float64Array;
  results: NativeAttestationResults;
}
/** A batch waiting for the host to supply the shuffling of `epoch` for votes for `blockRoot`. */
export interface NativeShufflingMiss {
  /** Worker pool slot holding the batch, for `resubmitNative`. */
  poolSlot: number;
  epoch: number;
  blockRoot: Uint8Array;
}
export interface GossipWaitStats {
  current: number;
  entered: number;
  resolved: number;
  limited: number;
  expired: number;
  resolveSeconds: number;
  expireSeconds: number;
}
export const gossipQueues: {
  /** The creating JS environment owns this queue. Other environments may only offer messages. */
  create(validators: number, maxConcurrency: number): number;
  close(id: number): void;
  /** True when the owner needs a wake. A false result requires no transport action. */
  offer(
    id: number,
    kind: string,
    fork: number,
    digest: number,
    peer: string,
    context: string,
    data: Uint8Array,
    currentSlot: number,
    latestSlot: number,
    /** The attestation subnet of the topic, or -1 for a topic native validation does not serve. */
    subnet: number
  ): boolean;
  stats(id: number): {
    topics: Record<
      string,
      {
        queued: number;
        executing: number;
        keys: number;
        drops: Record<string, number>;
        block: GossipWaitStats;
        payload: GossipWaitStats;
      }
    >;
    keyAgeMs: Uint32Array;
  };
  dump(id: number, kind: string): {context: string; data: Uint8Array}[];
  checks(id: number, slot: number): DependencyCheck[];
  /**
   * Decides the checks `checks` would return against the native fork choice store and returns
   * what they ask the host to search; nothing goes to `drain`. Null when no native store can
   * decide, and the host checks through `checks`.
   */
  checkNative(id: number, slot: number): DependencySearch[] | null;
  /**
   * Apply one decision per claimed token and select the jobs eligible in this turn. With native
   * validation configured, ready attestation batches go to its workers instead; `latestSlot` and
   * `earliestEpoch` bound their propagation range.
   */
  drain(
    id: number,
    ready: boolean,
    tokens: BigUint64Array,
    decisions: Uint8Array,
    latestSlot: number,
    earliestEpoch: number
  ): {
    jobs: GossipDelivery[][];
    delay: number;
    blocked: boolean;
  };
  complete(id: number, token: bigint, skipped?: boolean): boolean;
  notify(id: number, root: Uint8Array): void;
  dropQueued(id: number): void;
  setPeerFatal(id: number, peer: string, fatal: boolean): void;
  /**
   * Validates `beacon_attestation` batches on `workers` native threads while a gossip validation
   * snapshot is published. `onComplete` runs when batches are ready for `pollCompleted`.
   */
  configureNativeValidation(id: number, workers: number, onComplete: () => void): void;
  /**
   * Validated batches since the last call; the host completes every token. A batch missing a
   * kept shuffling is reported once as a miss instead. The host must pass every miss to
   * `resubmitNative` exactly once, or its slot and messages stay held until the queue closes.
   */
  pollCompleted(id: number): {batches: NativeValidatedBatch[]; misses: NativeShufflingMiss[]};
  /** Validates a reported miss once more, whether or not its shuffling could be supplied. */
  resubmitNative(id: number, poolSlot: number): void;
};
