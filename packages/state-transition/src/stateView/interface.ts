import {CompactMultiProof} from "@chainsafe/persistent-merkle-tree";
import {BitArray, ByteViews} from "@chainsafe/ssz";
import {
  ForkAll,
  ForkName,
  ForkPostAltair,
  ForkPostBellatrix,
  ForkPostCapella,
  ForkPostDeneb,
  ForkPostElectra,
  ForkPostFulu,
  ForkPostGloas,
  ForkPostHeze,
  ForkPostIzar,
  ForkSeq,
  isForkPostAltair,
  isForkPostBellatrix,
  isForkPostCapella,
  isForkPostDeneb,
  isForkPostElectra,
  isForkPostFulu,
  isForkPostGloas,
  isForkPostHeze,
  isForkPostIzar,
} from "@lodestar/params";
import {
  BLSPubkey,
  BeaconBlock,
  BeaconState,
  BlindedBeaconBlock,
  BuilderIndex,
  Bytes32,
  CommitteeIndex,
  Epoch,
  ExecutionPayloadBid,
  ExecutionPayloadHeader,
  ExecutionRequests,
  Gwei,
  Root,
  RootHex,
  SignedBeaconBlock,
  SignedBlindedBeaconBlock,
  Slot,
  ValidatorIndex,
  altair,
  capella,
  electra,
  fulu,
  gloas,
  phase0,
  rewards,
} from "@lodestar/types";
import {Checkpoint, Fork} from "@lodestar/types/phase0";
import {VoluntaryExitValidity} from "../block/processVoluntaryExit.js";
import {EffectiveBalanceIncrements} from "../cache/effectiveBalanceIncrements.js";
import {RewardCache} from "../cache/rewardCache.js";
import {SyncCommitteeCache} from "../cache/syncCommitteeCache.js";
import {SyncCommitteeWitness} from "../lightClient/types.js";
import {StateTransitionModules, StateTransitionOpts} from "../stateTransition.js";
import {EpochShuffling} from "../util/epochShuffling.js";
import {PreVerifyBuilderDepositsResult} from "../util/preVerifyBuilderDeposits.js";

/** Signed block to apply in a state transition. */
export type BlockSTFInput = {
  block: SignedBeaconBlock<ForkAll> | SignedBlindedBeaconBlock;
  /**
   * Fork-specific SSZ serialization of `block`, using the matching full or blinded block type. Native
   * implementations serialize `block` when omitted.
   */
  ssz?: Uint8Array;
};

/** State root computation result. Includes data derived from the post-state. */
export type ComputeNewStateRootResult = {
  newStateRoot: Root;
  proposerReward: Gwei;
  postState: IBeaconStateView;
  hashTreeRootTime: number;
};

/**
 * A read-only view of the BeaconState.
 */
export interface IBeaconStateView {
  // State access

  // phase0
  forkName: ForkName;
  forkSeq: ForkSeq;
  slot: Slot;
  fork: Fork;
  epoch: Epoch;
  genesisTime: number;
  genesisValidatorsRoot: Root;
  eth1Data: phase0.Eth1Data;
  latestBlockHeader: phase0.BeaconBlockHeader;
  previousJustifiedCheckpoint: Checkpoint;
  currentJustifiedCheckpoint: Checkpoint;
  finalizedCheckpoint: Checkpoint;
  getBlockRootAtSlot(slot: Slot): Root;
  getBlockRootAtEpoch(epoch: Epoch): Root;
  getStateRootAtSlot(slot: Slot): Root;
  getRandaoMix(epoch: Epoch): Bytes32;

  // Shuffling and committees
  getShufflingAtEpoch(epoch: Epoch): EpochShuffling;
  getBeaconCommittee(slot: Slot, index: CommitteeIndex): Uint32Array;
  getBeaconCommitteeCountPerSlot(epoch: Epoch): number;
  /** [New in PQ:EIP8558] The attesting set of an epoch from Izar: its core in rank order and its sorted orbit */
  getAttestingSet(epoch: Epoch): {core: Uint32Array; orbit: Uint32Array};
  // Decision roots
  previousDecisionRoot: RootHex;
  currentDecisionRoot: RootHex;
  nextDecisionRoot: RootHex;
  getShufflingDecisionRoot(epoch: Epoch): RootHex;
  getPreviousShuffling(): EpochShuffling;
  getCurrentShuffling(): EpochShuffling;
  getNextShuffling(): EpochShuffling;

  // Proposer shuffling
  previousProposers: ValidatorIndex[] | null;
  currentProposers: ValidatorIndex[];
  nextProposers: ValidatorIndex[];
  getBeaconProposer(slot: Slot): ValidatorIndex;

  // Validators and balances
  effectiveBalanceIncrements: EffectiveBalanceIncrements;
  getEffectiveBalanceIncrementsZeroInactive(): EffectiveBalanceIncrements;
  getBalance(index: number): number;
  // readonly
  getValidator(index: ValidatorIndex): phase0.Validator;
  /**
   * The validator of this state that a 48-byte public key names: before Izar its BLS key, from Izar its XMSS key behind
   * eight zero bytes, confirmed against the validator record of this state
   */
  findValidatorIndex(pubkey: BLSPubkey): ValidatorIndex | null;
  getValidatorsByStatus(statuses: Set<string>, currentEpoch: Epoch): phase0.Validator[];
  validatorCount: number;
  // this get number of active validators in the current shuffling
  activeValidatorCount: number;
  // this is needed for apis only
  getAllValidators(): phase0.Validator[];
  getAllBalances(): number[];

  // API
  proposerRewards: RewardCache;
  computeBlockRewards(block: BeaconBlock, proposerRewards?: RewardCache): Promise<rewards.BlockRewards>;
  computeAttestationsRewards(validatorIds?: (ValidatorIndex | string)[]): Promise<rewards.AttestationsRewards>;
  getLatestWeakSubjectivityCheckpointEpoch(): Epoch;

  // Validation
  getVoluntaryExitValidity(
    signedVoluntaryExit: phase0.SignedVoluntaryExit,
    verifySignature: boolean
  ): VoluntaryExitValidity;
  isValidVoluntaryExit(signedVoluntaryExit: phase0.SignedVoluntaryExit, verifySignature: boolean): boolean;

  // Proofs
  getFinalizedRootProof(): Uint8Array[];
  getSingleProof(gindex: bigint): Uint8Array[];
  createMultiProof(descriptor: Uint8Array): CompactMultiProof;

  // Fork choice
  computeUnrealizedCheckpoints(): {
    justifiedCheckpoint: phase0.Checkpoint;
    finalizedCheckpoint: phase0.Checkpoint;
  };
  computeAnchorCheckpoint(): {checkpoint: phase0.Checkpoint; blockHeader: phase0.BeaconBlockHeader};

  // this is for backward compatible
  clonedCount: number;
  clonedCountWithTransferCache: number;
  createdWithTransferCache: boolean;
  // TODO is there a better name that is less implementation specific but still conveys the meaning?
  isStateValidatorsNodesPopulated(): boolean;

  // Lifecycle
  /**
   * Release resources owned by this view.
   * Do not use the view after calling this method.
   */
  release(): void;

  // Serialization
  /** Set `preloadValidatorsAndBalances` only when the whole state will be consumed
   *  immediately (e.g. CP reload before block replay). No-op on the native backend. */
  loadOtherState(
    stateBytes: Uint8Array,
    seedValidatorsBytes?: Uint8Array,
    opts?: {preloadValidatorsAndBalances?: boolean}
  ): IBeaconStateView;
  toValue(): BeaconState;
  serialize(): Uint8Array;
  serializedSize(): number;
  serializeToBytes(output: ByteViews, offset: number): number;
  serializeValidators(): Uint8Array;
  serializedValidatorsSize(): number;
  serializeValidatorsToBytes(output: ByteViews, offset: number): number;

  hashTreeRoot(): Uint8Array;

  // State transition
  computeNewStateRoot(input: BlockSTFInput, modules: StateTransitionModules): ComputeNewStateRootResult;
  stateTransition(
    input: BlockSTFInput,
    options: StateTransitionOpts,
    modules: StateTransitionModules
  ): IBeaconStateView;
  processSlots(slot: Slot, opts?: {dontTransferCache?: boolean}, modules?: StateTransitionModules): IBeaconStateView;
}

/** Altair+ state fields — use isStatePostAltair() guard */
export interface IBeaconStateViewAltair extends IBeaconStateView {
  forkName: ForkPostAltair;
  previousEpochParticipation: Uint8Array;
  currentEpochParticipation: Uint8Array;
  getPreviousEpochParticipation(validatorIndex: ValidatorIndex): number;
  getCurrentEpochParticipation(validatorIndex: ValidatorIndex): number;
  currentSyncCommittee: altair.SyncCommittee;
  nextSyncCommittee: altair.SyncCommittee;
  currentSyncCommitteeIndexed: SyncCommitteeCache;
  readonly currentSyncCommitteeValidatorIndices: Uint32Array;
  syncProposerReward: number;
  getIndexedSyncCommitteeAtEpoch(epoch: Epoch): SyncCommitteeCache;
  /** Get indexed sync committee with slot+1 offset for duty lookups */
  getIndexedSyncCommittee(slot: Slot): SyncCommitteeCache;
  computeSyncCommitteeRewards(
    block: BeaconBlock,
    validatorIds: (ValidatorIndex | string)[]
  ): Promise<rewards.SyncCommitteeRewards>;
  getSyncCommitteesWitness(): SyncCommitteeWitness;
}

/** Bellatrix+ state fields — use isStatePostBellatrix() guard */
export interface IBeaconStateViewBellatrix extends IBeaconStateViewAltair {
  forkName: ForkPostBellatrix;
  latestExecutionPayloadHeader: ExecutionPayloadHeader;
  /**
   * The execution block number of the most recently included payload.
   * Named payloadBlockNumber (not latestBlockNumber) to mirror ExecutionPayloadHeader.blockNumber pre-gloas.
   * Only available from bellatrix through fulu — not tracked on BeaconState in gloas+ (EIP-7732).
   * Throws before bellatrix and from gloas onwards.
   */
  payloadBlockNumber: number;
  isExecutionStateType: boolean;
  isMergeTransitionComplete: boolean;
  isExecutionEnabled(block: BeaconBlock | BlindedBeaconBlock): boolean;
}

/** Capella+ state fields — use isStatePostCapella() guard */
export interface IBeaconStateViewCapella extends IBeaconStateViewBellatrix {
  forkName: ForkPostCapella;
  historicalSummaries: capella.HistoricalSummaries;
  getExpectedWithdrawals(): {
    expectedWithdrawals: capella.Withdrawal[];
    processedBuilderWithdrawalsCount: number;
    processedPartialWithdrawalsCount: number;
    processedBuildersSweepCount: number;
    processedValidatorSweepCount: number;
  };
}

/** Deneb+ state — no new state-view fields; placeholder for fork completeness and isStatePostDeneb() narrowing */
export interface IBeaconStateViewDeneb extends IBeaconStateViewCapella {
  forkName: ForkPostDeneb;
}

/** Electra+ state fields — use isStatePostElectra() guard */
export interface IBeaconStateViewElectra extends IBeaconStateViewDeneb {
  forkName: ForkPostElectra;
  pendingDeposits: electra.PendingDeposits;
  pendingDepositsCount: number;
  pendingPartialWithdrawals: electra.PendingPartialWithdrawals;
  pendingPartialWithdrawalsCount: number;
  pendingConsolidations: electra.PendingConsolidations;
  pendingConsolidationsCount: number;
}

/** Fulu+ state fields — use isStatePostFulu() guard */
export interface IBeaconStateViewFulu extends IBeaconStateViewElectra {
  forkName: ForkPostFulu;
  proposerLookahead: fulu.ProposerLookahead;
  /**
   * Pre-verify a slice of builder-prefix pending deposits and cache the results on the underlying
   * `BuilderDepositSignatureCache` (Fulu is the fork immediately before Gloas).
   */
  preVerifyBuilderDepositsPreGloas(maxBuilderDeposits: number, maxDurationMs: number): PreVerifyBuilderDepositsResult;
  /** Drop the pre-Gloas builder-deposit signature cache (called once the Gloas fork is finalized). */
  clearPreGloasBuilderDepositCache(): void;
}

/** Gloas+ state fields — use isStatePostGloas() guard */
export interface IBeaconStateViewGloas extends IBeaconStateViewFulu {
  forkName: ForkPostGloas;
  /** Removed from BeaconState in gloas. Use `latestBlockHash` instead. */
  latestExecutionPayloadHeader: never;
  /** Removed from BeaconState in gloas. */
  payloadBlockNumber: never;
  latestBlockHash: Bytes32;
  executionPayloadAvailability: BitArray;
  latestExecutionPayloadBid: ExecutionPayloadBid;
  payloadExpectedWithdrawals: capella.Withdrawal[];
  builderPendingPayments: gloas.BuilderPendingPayments;
  builderPendingWithdrawals: gloas.BuilderPendingWithdrawals;
  getBuilder(index: BuilderIndex): gloas.Builder;
  getBuildersLength(): number;
  canBuilderCoverBid(builderIndex: BuilderIndex, bidAmount: number): boolean;
  getBuilderBidLimit(builderIndex: BuilderIndex): number;
  getEpochPTCs(epoch: Epoch): Uint32Array[];
  getPayloadTimelinessCommittee(slot: Slot): Uint32Array;
  getIndicesInPayloadTimelinessCommittee(validatorIndex: ValidatorIndex, slot: Slot): number[];
  /**
   * Clone the state and apply parent execution payload effects.
   * Used during block production and prepareNextSlot so that withdrawals and
   * operation selection (e.g. voluntary exits) see the same post-apply state that the block
   * processor will see at import.
   */
  withParentPayloadApplied(executionRequests: ExecutionRequests<ForkPostGloas>): IBeaconStateViewGloas;
}

/** Heze+ state fields — use isStatePostHeze() guard */
export interface IBeaconStateViewHeze extends IBeaconStateViewGloas {
  forkName: ForkPostHeze;
}

/** Izar+ state fields, use isStatePostIzar() guard */
export interface IBeaconStateViewIzar extends IBeaconStateViewHeze {
  forkName: ForkPostIzar;
}

/**
 * Type constraint for the concrete BeaconStateView class.
 * Requires all fields from the latest fork interface (IBeaconStateViewIzar) but keeps
 * forkName as ForkName since the class wraps any fork's state.
 * Sub-interfaces retain their narrowed forkName discriminants for caller-side type guards.
 */
export type IBeaconStateViewLatestFork = Omit<
  IBeaconStateViewIzar,
  "forkName" | "latestExecutionPayloadHeader" | "payloadBlockNumber"
> & {
  forkName: ForkName;
  latestExecutionPayloadHeader: ExecutionPayloadHeader;
  payloadBlockNumber: number;
};

/**
 * Contract a BeaconStateView backing implementation must satisfy.
 *
 * Differs from `IBeaconStateViewLatestFork` in these ways:
 * - SSZ-backed lists use serialized bytes or native typed arrays at the FFI boundary.
 * - Methods that produce another view return `IBeaconStateViewNative` so callers can re-wrap them.
 * - `stateTransition` accepts the native block inputs and omits JS-only modules.
 * - `computeNewStateRoot` is implemented by the wrapper because its inputs differ between implementations.
 */
export type IBeaconStateViewNative = Omit<
  IBeaconStateViewLatestFork,
  | "computeAttestationsRewards"
  | "computeBlockRewards"
  | "computeNewStateRoot"
  | "computeSyncCommitteeRewards"
  | "currentSyncCommitteeValidatorIndices"
  | "eth1Data"
  | "executionPayloadAvailability"
  | "getBeaconCommittee"
  | "loadOtherState"
  | "pendingConsolidations"
  | "pendingDeposits"
  | "pendingPartialWithdrawals"
  | "processSlots"
  | "proposerLookahead"
  | "stateTransition"
  | "withParentPayloadApplied"
> & {
  pendingDeposits: Uint8Array;
  /** Older native addons expose indices only through currentSyncCommitteeIndexed. */
  readonly currentSyncCommitteeValidatorIndices?: Uint32Array;
  pendingPartialWithdrawals: Uint8Array;
  pendingConsolidations: Uint8Array;
  proposerLookahead: Uint32Array;
  eth1Data: phase0.Eth1Data;
  executionPayloadAvailability: {uint8Array: Uint8Array; bitLen: number};
  computeBlockRewards(
    signedBlockBytes: Uint8Array,
    isBlinded: boolean,
    proposerRewards?: RewardCache
  ): rewards.BlockRewards;
  computeAttestationsRewards(validatorIds?: (ValidatorIndex | string)[]): rewards.AttestationsRewards;
  computeSyncCommitteeRewards(
    block: BeaconBlock,
    validatorIds: (ValidatorIndex | string)[]
  ): rewards.SyncCommitteeRewards;
  getBeaconCommittee(slot: Slot, index: CommitteeIndex): Uint32Array;
  loadOtherState(...args: Parameters<IBeaconStateViewLatestFork["loadOtherState"]>): IBeaconStateViewNative;
  stateTransition(
    signedBlockBytes: Uint8Array,
    isBlinded: boolean,
    options?: StateTransitionOpts
  ): IBeaconStateViewNative;
  processSlots(slot: Slot, opts?: {dontTransferCache?: boolean}): IBeaconStateViewNative;
  withParentPayloadApplied(executionRequestsBytes: Uint8Array): IBeaconStateViewNative;
};

export function isStatePostAltair(state: IBeaconStateView): state is IBeaconStateViewAltair {
  return isForkPostAltair(state.forkName);
}

export function isStatePostBellatrix(state: IBeaconStateView): state is IBeaconStateViewBellatrix {
  return isForkPostBellatrix(state.forkName);
}

export function isStatePostCapella(state: IBeaconStateView): state is IBeaconStateViewCapella {
  return isForkPostCapella(state.forkName);
}

export function isStatePostDeneb(state: IBeaconStateView): state is IBeaconStateViewDeneb {
  return isForkPostDeneb(state.forkName);
}

export function isStatePostElectra(state: IBeaconStateView): state is IBeaconStateViewElectra {
  return isForkPostElectra(state.forkName);
}

export function isStatePostFulu(state: IBeaconStateView): state is IBeaconStateViewFulu {
  return isForkPostFulu(state.forkName);
}

export function isStatePostGloas(state: IBeaconStateView): state is IBeaconStateViewGloas {
  return isForkPostGloas(state.forkName);
}

export function isStatePostHeze(state: IBeaconStateView): state is IBeaconStateViewHeze {
  return isForkPostHeze(state.forkName);
}

export function isStatePostIzar(state: IBeaconStateView): state is IBeaconStateViewIzar {
  return isForkPostIzar(state.forkName);
}
