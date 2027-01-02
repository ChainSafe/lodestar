import {RootHex, Slot, ValidatorIndex} from "@lodestar/types";
import {CheckpointWithHex, FinalizedBlockDependentRoots, JustifiedBalances} from "../forkChoice/store.js";
import {ProtoBlock} from "../protoArray/interface.js";

/**
 * Fork choice inputs needed to rebuild it after a restart. Node weights, best child and descendant links and applied
 * votes are left out, the first head update recomputes them. The proposer boost, queued attestations of the capture
 * slot, fast confirmation state and blocks the execution engine found invalid are not kept.
 */
export type ForkChoiceSnapshot = {
  currentSlot: Slot;
  justified: CheckpointWithBalances;
  unrealizedJustified: CheckpointWithBalances;
  finalized: CheckpointWithHex;
  finalizedBlockDependentRoots: FinalizedBlockDependentRoots | null;
  unrealizedFinalized: CheckpointWithHex;
  equivocatingIndices: ValidatorIndex[];
  /** Proto-array nodes in insertion order, so every parent index points to an earlier node */
  nodes: SnapshotNode[];
  ptcVotes: PtcVotesSnapshot[];
  /** Latest message of each validator as an index into `nodes`, or NULL_VOTE_INDEX */
  voteNextIndices: Uint32Array;
  voteNextSlots: Uint32Array;
};

export type CheckpointWithBalances = {checkpoint: CheckpointWithHex; balances: JustifiedBalances};

export type SnapshotNode = ProtoBlock & {parent?: number};

/** PTC vote bitvectors of a Gloas block, as `BitArray.uint8Array` bytes */
export type PtcVotesSnapshot = {
  blockRoot: RootHex;
  timeliness: Uint8Array;
  dataAvailability: Uint8Array;
  attested: Uint8Array;
};
