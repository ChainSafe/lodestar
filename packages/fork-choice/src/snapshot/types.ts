import {RootHex, Slot, ValidatorIndex} from "@lodestar/types";
import {CheckpointWithHex, JustifiedBalances} from "../forkChoice/store.js";
import {ProtoBlock} from "../protoArray/interface.js";

/**
 * Fork choice inputs needed to rebuild it after a restart. Derived data is left out: node weights, best child and
 * descendant links, applied votes and proposer boost are recomputed by the first head update. Queued attestations of
 * the capture slot and fast confirmation state are not kept either.
 */
export type ForkChoiceSnapshot = {
  currentSlot: Slot;
  justified: CheckpointWithBalances;
  unrealizedJustified: CheckpointWithBalances;
  finalized: CheckpointWithHex;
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
