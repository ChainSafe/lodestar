import {
  ForkAll,
  ForkName,
  ForkPostAltair,
  ForkPostBellatrix,
  ForkPostDeneb,
  ForkPostGloas,
  ForkSeq,
} from "@lodestar/params";
import {Epoch, SSZTypesFor, Slot, UintNum64, Version} from "@lodestar/types";

export type ForkInfo = {
  name: ForkName;
  seq: ForkSeq;
  epoch: Epoch;
  version: Version;
  prevVersion: Version;
  prevForkName: ForkName;
};

/**
 * Fork boundaries include both normal hard-forks (phase0, altair, etc.)
 * and Blob Parameter Only (BPO) forks and are used to un-/subscribe to gossip topics
 * and compute the fork digest primarily for domain separation on the p2p layer.
 */
export type ForkBoundary = {fork: ForkName; epoch: Epoch};

export type BlobParameters = {epoch: Epoch; maxBlobsPerBlock: UintNum64};

/**
 * Fork schedule and helper methods
 */
export type ForkConfig = {
  /** Forks in order order of occurence, `phase0` first */
  forks: {[K in ForkName]: ForkInfo};
  forksAscendingEpochOrder: ForkInfo[];
  forksDescendingEpochOrder: ForkInfo[];
  forkBoundariesAscendingEpochOrder: ForkBoundary[];
  forkBoundariesDescendingEpochOrder: ForkBoundary[];

  /** Get the hard-fork info for the active fork at `slot` */
  getForkInfo(slot: Slot): ForkInfo;
  /** Get the hard-fork info for the active fork at `epoch` */
  getForkInfoAtEpoch(epoch: Epoch): ForkInfo;
  /** Get the active fork boundary at a given `epoch` */
  getForkBoundaryAtEpoch(epoch: Epoch): ForkBoundary;
  /** Get the hard-fork name at a given slot */
  getForkName(slot: Slot): ForkName;
  /** Get the hard-fork sequence number at a given slot */
  getForkSeq(slot: Slot): ForkSeq;
  /** Get the hard-fork sequence number at a given epoch */
  getForkSeqAtEpoch(epoch: Epoch): ForkSeq;
  /** Get the hard-fork version at a given slot */
  getForkVersion(slot: Slot): Version;
  /** Get SSZ types by hard-fork */
  getForkTypes<F extends ForkName = ForkAll>(slot: Slot): SSZTypesFor<F>;
  /** Get post-altair SSZ types by hard-fork*/
  getPostAltairForkTypes(slot: Slot): SSZTypesFor<ForkPostAltair>;
  /** Get post-bellatrix SSZ types by hard-fork*/
  getPostBellatrixForkTypes(slot: Slot): SSZTypesFor<ForkPostBellatrix>;
  /** Get post-deneb SSZ types by hard-fork*/
  getPostDenebForkTypes(slot: Slot): SSZTypesFor<ForkPostDeneb>;
  /** Get post-gloas SSZ types by hard-fork*/
  getPostGloasForkTypes(slot: Slot): SSZTypesFor<ForkPostGloas>;
  /** Get max blobs per block at a given epoch */
  getMaxBlobsPerBlock(epoch: Epoch): number;
  /** Get blob parameters at a given epoch */
  getBlobParameters(epoch: Epoch): BlobParameters;
  /** Get the scheduled gas limit at a post-Gloas epoch, if an entry is active */
  getScheduledGasLimit(epoch: Epoch): number | undefined;
  /** Get the minimum epoch range over which blocks must be retained and served at a given epoch */
  getMinEpochsForBlockRequests(epoch: Epoch): number;

  getAttestationDueMs(fork: ForkName): number;
  /** From pq the aggregators of a committee take turns: `position` is the aggregator's in its aggregation committee */
  getAggregateDueMs(fork: ForkName, position?: number): number;
  /** How far into a pq slot the aggregator at `position` stops collecting attestations */
  getAggregationCutoffMs(fork: ForkName, position: number): number;
  getSyncMessageDueMs(fork: ForkName): number;
  getSyncContributionDueMs(fork: ForkName): number;
  getProposerReorgCutoffMs(fork: ForkName): number;
  getPayloadDueMs(fork: ForkName): number;
  getPayloadAttestationDueMs(fork: ForkName): number;

  /** Get slot duration in ms for a given fork */
  getSlotDurationMs(fork: ForkName): number;

  /** Convert basis points to milliseconds into the slot for the given fork */
  getSlotComponentDurationMs(fork: ForkName, basisPoints: number): number;
};
