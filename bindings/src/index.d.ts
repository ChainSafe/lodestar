// biome-ignore-all lint/style/useNamingConvention: spec-canonical fork names in `ForkName`

interface BeaconBlockHeader {
  slot: number;
  proposerIndex: number;
  parentRoot: Uint8Array;
  stateRoot: Uint8Array;
  bodyRoot: Uint8Array;
}

interface Checkpoint {
  epoch: number;
  root: Uint8Array;
}

export interface VoluntaryExit {
  epoch: number;
  validatorIndex: number;
}

export interface SignedVoluntaryExit {
  message: VoluntaryExit;
  signature: Uint8Array;
}

interface Eth1Data {
  depositRoot: Uint8Array;
  depositCount: bigint;
  blockHash: Uint8Array;
}

interface ExecutionPayloadHeader {
  parentHash: Uint8Array;
  feeRecipient: Uint8Array;
  stateRoot: Uint8Array;
  receiptsRoot: Uint8Array;
  logsBloom: Uint8Array;
  prevRandao: Uint8Array;
  blockNumber: number;
  gasLimit: number;
  gasUsed: number;
  timestamp: number;
  extraData: Uint8Array;
  baseFeePerGas: bigint;
  blockHash: Uint8Array;
  transactionsRoot: Uint8Array;
  withdrawalsRoot?: Uint8Array; // capella+
  blobGasUsed?: bigint; // deneb+
  excessBlobGas?: bigint; // deneb+
}

export interface ExecutionPayloadBid {
  parentBlockHash: Uint8Array;
  parentBlockRoot: Uint8Array;
  blockHash: Uint8Array;
  prevRandao: Uint8Array;
  feeRecipient: Uint8Array;
  gasLimit: bigint;
  builderIndex: number;
  slot: number;
  value: number;
  executionPayment: bigint;
  blobKzgCommitments: Uint8Array[];
  executionRequestsRoot: Uint8Array;
}

export interface Builder {
  pubkey: Uint8Array;
  version: number;
  executionAddress: Uint8Array;
  balance: number;
  depositEpoch: number;
  withdrawableEpoch: number;
}

export interface BuilderPendingWithdrawal {
  feeRecipient: Uint8Array;
  amount: number;
  builderIndex: number;
}

export interface BuilderPendingPayment {
  weight: number;
  withdrawal: BuilderPendingWithdrawal;
  proposerIndex: number;
}

export interface Withdrawal {
  index: number;
  validatorIndex: number;
  address: Uint8Array;
  amount: bigint;
}

/*
 * We don't need *all* the fields to check if a block
 * is a pre-merge or a merge transition block, so we just
 * have a minimum interface that is like a `BeaconBlock`.
 */
interface BeaconBlockLike {
  body: {
    randaoReveal: Uint8Array;
    executionPayload?: {
      parentHash: Uint8Array;
      feeRecipient: Uint8Array;
      stateRoot: Uint8Array;
      receiptsRoot: Uint8Array;
      logsBloom: Uint8Array;
      prevRandao: Uint8Array;
      blockNumber: number;
      gasLimit: number;
      gasUsed: number;
      timestamp: number;
      extraData: Uint8Array;
      baseFeePerGas: bigint;
      blockHash: Uint8Array;
      transactions: {readonly length: number};
    };
    executionPayloadHeader?: ExecutionPayloadHeader;
  };
}

interface Fork {
  previousVersion: Uint8Array;
  currentVersion: Uint8Array;
  epoch: number;
}

export enum ForkName {
  phase0 = "phase0",
  altair = "altair",
  bellatrix = "bellatrix",
  capella = "capella",
  deneb = "deneb",
  electra = "electra",
  fulu = "fulu",
  gloas = "gloas",
  heze = "heze",
  izar = "izar",
}

export enum ForkSeq {
  phase0 = 0,
  altair = 1,
  bellatrix = 2,
  capella = 3,
  deneb = 4,
  electra = 5,
  fulu = 6,
  gloas = 7,
  heze = 8,
  izar = 9,
}

interface SyncCommittee {
  pubkeys: Uint8Array[];
  aggregatePubkey: Uint8Array;
}

export interface ProcessSlotsOpts {
  /** Default: false (cache is transferred). Set to true to opt out of cache transfer. */
  dontTransferCache?: boolean;
}

interface CompactMultiProof {
  // biome-ignore lint/suspicious/noExplicitAny: native returns string literal "compactMulti", IBeaconStateView uses @chainsafe/persistent-merkle-tree's ProofType
  // TODO(bing): align types?
  type: any;
  leaves: Uint8Array[];
  descriptor: Uint8Array;
}

/**
 * Options to control how state transition is run.
 */
export interface TransitionOpts {
  /** Verify the post-state root matches the block's state root. Default: true. */
  verifyStateRoot?: boolean;
  /** Verify the proposer signature on the signed block. Default: true. */
  verifyProposer?: boolean;
  /** Verify BLS signatures during block processing. Default: true. */
  verifySignatures?: boolean;
  /** Default: false (cache is transferred). Set to true to opt out of cache transfer. */
  dontTransferCache?: boolean;
  /** Execution engine result for payload validation. Default: "valid". */
  executionPayloadStatus?: "valid" | "invalid" | "preMerge";
  /** Data availability result; Gloas beacon blocks use "NotRequired". Default: "Available". */
  dataAvailabilityStatus?: "Available" | "PreData" | "OutOfRange" | "NotRequired";
  /** Source of block processing for the process-block timing metric. Default: "block". */
  source?: "block" | "regen" | "get_historical_state";
  /** Overwritten with the stats of the block's processing, also when it throws. Untouched for undecodable bytes. */
  attestationSignatureStats?: AttestationSignatureStats;
}

/** A reading of the wall clock and of the clock of `process.hrtime.bigint()`, in nanoseconds. */
export interface ClockPoint {
  wallNs: bigint;
  monotonicNs: bigint;
}

/**
 * The XMSS verification of the signatures of an Izar block's attestations, excluding attester slashings. Left at
 * zero and null unless the transition verifies signatures of an Izar block. The interval from `started` to `finished`
 * also spans the processing of each attestation between their verifications.
 */
export interface AttestationSignatureStats {
  /** The signatures of the block's attestations. */
  inputSignatures: number;
  /** The XMSS verifications begun, including one that failed. */
  freshVerifications: number;
  /** Before the signature work of the first attestation, if any began. */
  started: ClockPoint | null;
  /** After the last XMSS verification returned, if any did. */
  finished: ClockPoint | null;
}

interface ProposerRewards {
  attestations: number;
  syncAggregate: number;
  slashing: number;
}

interface BlockRewards {
  proposerIndex: number;
  total: number;
  attestations: number;
  syncAggregate: number;
  proposerSlashings: number;
  attesterSlashings: number;
}

interface SyncCommitteeCache {
  validatorIndices: Uint32Array;
  validatorIndexMap: Map<number, number[]>;
}

interface EpochShuffling {
  epoch: number;
  activeIndices: Uint32Array;
  shuffling: Uint32Array;
  /** committees[slotInEpoch][committeeIndex] -> validator indices */
  committees: Uint32Array[][];
  committeesPerSlot: number;
}

interface HistoricalSummary {
  blockSummaryRoot: Uint8Array;
  stateSummaryRoot: Uint8Array;
}

interface Validator {
  pubkey: Uint8Array;
  withdrawalCredentials: Uint8Array;
  effectiveBalance: number;
  slashed: boolean;
  activationEligibilityEpoch: number;
  activationEpoch: number;
  exitEpoch: number;
  withdrawableEpoch: number;
}

interface IzarValidator extends Omit<Validator, "withdrawalCredentials"> {
  version: number;
  vrfRoot: Uint8Array;
  executionAddress: Uint8Array;
  maxEffectiveBalance: number;
}

type ValidatorStatus =
  | "pending_initialized"
  | "pending_queued"
  | "active_ongoing"
  | "active_exiting"
  | "active_slashed"
  | "exited_unslashed"
  | "exited_slashed"
  | "withdrawal_possible"
  | "withdrawal_done";

export type VoluntaryExitValidity =
  | "valid"
  | "inactive"
  | "already_exited"
  | "early_epoch"
  | "short_time_active"
  | "pending_withdrawals"
  | "invalid_signature";

export declare class BeaconStateView {
  /** Requires state bytes with trusted provenance; SSZ decoding does not authenticate them. */
  static createFromBytes(bytes: Uint8Array, config: BeaconConfig): BeaconStateView;

  /**
   * Idempotently release this view. Subsequent state access throws InvalidState.
   * An already-running native call retains its resources until that call returns.
   */
  release(): void;
  slot: number;
  fork: Fork;
  forkName: ForkName;
  forkSeq: ForkSeq;
  epoch: number;
  genesisTime: number;
  genesisValidatorsRoot: Uint8Array;
  /** Throws on Heze and later, where legacy deposit fields are removed. */
  eth1Data: Eth1Data;
  latestBlockHeader: BeaconBlockHeader;
  previousJustifiedCheckpoint: Checkpoint;
  currentJustifiedCheckpoint: Checkpoint;
  finalizedCheckpoint: Checkpoint;
  getBlockRoot(epoch: number): Uint8Array;
  getBlockRootAtSlot(slot: number): Uint8Array;
  getBlockRootAtEpoch(epoch: number): Uint8Array;
  getStateRootAtSlot(slot: number): Uint8Array;
  getRandaoMix(epoch: number): Uint8Array;
  previousEpochParticipation: Uint8Array;
  currentEpochParticipation: Uint8Array;
  getPreviousEpochParticipation(index: number): number;
  getCurrentEpochParticipation(index: number): number;
  latestExecutionPayloadHeader: ExecutionPayloadHeader;
  payloadBlockNumber: number;
  historicalSummaries: HistoricalSummary[];
  pendingDeposits: Uint8Array;
  pendingDepositsCount: number;
  /** Fulu only. Limits: 0..10,000 new verifications and 0..60,000 milliseconds per call. */
  preVerifyBuilderDepositsPreGloas(
    maxBuilderDeposits: number,
    maxDurationMs: number
  ): {
    validBuilderSignaturesCount: number;
    invalidBuilderSignaturesCount: number;
    validValidatorSignaturesCount: number;
    invalidValidatorSignaturesCount: number;
    scannedPendingDeposits: number;
    totalCachedDeposits: number;
    totalBuilderPubkeys: number;
    pendingDepositsCount: number;
  };
  clearPreGloasBuilderDepositCache(): void;
  pendingPartialWithdrawals: Uint8Array;
  pendingPartialWithdrawalsCount: number;
  pendingConsolidations: Uint8Array;
  pendingConsolidationsCount: number;
  proposerLookahead: Uint32Array;
  // Gloas fields throw when called on an earlier fork.
  latestBlockHash: Uint8Array;
  executionPayloadAvailability: {uint8Array: Uint8Array; bitLen: number};
  latestExecutionPayloadBid: ExecutionPayloadBid;
  payloadExpectedWithdrawals: Withdrawal[];
  builderPendingPayments: BuilderPendingPayment[];
  builderPendingWithdrawals: BuilderPendingWithdrawal[];
  getBuilder(index: number): Builder;
  canBuilderCoverBid(builderIndex: number, bidAmount: number): boolean;
  getBuilderBidLimit(builderIndex: number): number;
  getEpochPTCs(epoch: number): Uint32Array[];
  /** The attesting set of an epoch from Izar: its core in rank order and its orbit sorted by index */
  getAttestingSet(epoch: number): {core: Uint32Array; orbit: Uint32Array; orbitCandidateCount: number};
  getPayloadTimelinessCommittee(slot: number): Uint32Array;
  getIndicesInPayloadTimelinessCommittee(validatorIndex: number, slot: number): number[];
  /** Clone this view and apply serialized Gloas ExecutionRequests from the full parent. */
  withParentPayloadApplied(executionRequestsBytes: Uint8Array): BeaconStateView;

  getShufflingAtEpoch(epoch: number): EpochShuffling;
  getPreviousShuffling(): EpochShuffling;
  getCurrentShuffling(): EpochShuffling;
  getNextShuffling(): EpochShuffling;
  getBeaconCommittee(slot: number, index: number): Uint32Array;
  getBeaconCommitteeCountPerSlot(epoch: number): number;
  previousDecisionRoot: string;
  currentDecisionRoot: string;
  nextDecisionRoot: string;
  getShufflingDecisionRoot(epoch: number): string;
  previousProposers: number[] | null;
  currentProposers: number[];
  nextProposers: number[];
  getBeaconProposer(slot: number): number;
  getBeaconProposerOrNull(slot: number): number | null;
  currentSyncCommittee: SyncCommittee;
  nextSyncCommittee: SyncCommittee;
  currentSyncCommitteeIndexed: SyncCommitteeCache;
  /** Returns an owned copy in committee order, including repeated validators. */
  readonly currentSyncCommitteeValidatorIndices: Uint32Array;
  syncProposerReward: number;
  getIndexedSyncCommitteeAtEpoch(epoch: number): SyncCommitteeCache;
  getIndexedSyncCommittee(slot: number): SyncCommitteeCache;

  effectiveBalanceIncrements: Uint16Array;
  getEffectiveBalanceIncrementsZeroInactive(): Uint16Array;
  getBalance(index: number): number;
  getValidator(index: number): Validator | IzarValidator;
  /**
   * The validator of this state that a 48-byte public key names: before Izar its BLS key, from Izar its XMSS key behind
   * eight zero bytes, confirmed against the validator record of this state
   */
  findValidatorIndex(pubkey: Uint8Array): number | null;
  getAllValidators(): (Validator | IzarValidator)[];
  getBuildersLength(): number;
  getAllBalances(): number[];
  getValidatorsByStatus(statuses: Set<string>, currentEpoch: number): (Validator | IzarValidator)[];
  // TODO wrong function
  getValidatorStatus(index: number): ValidatorStatus;
  validatorCount: number;
  activeValidatorCount: number;

  isExecutionStateType: boolean;
  isMergeTransitionComplete: boolean;
  /**
   * Check whether execution is enabled for the given block at this state.
   *
   * For normal post-merge operation this short-circuits from state alone and does
   * not inspect `block`. The block object is only read for the historical pre-merge
   * Bellatrix case, where execution is enabled iff the block carries the first
   * non-default execution payload.
   */
  isExecutionEnabled(block: BeaconBlockLike): boolean;

  proposerRewards: ProposerRewards;
  computeBlockRewards(
    signedBlockBytes: Uint8Array,
    isBlinded: boolean,
    proposerRewards?: ProposerRewards
  ): BlockRewards;
  computeAttestationsRewards(validatorIds?: (number | string)[]): AttestationsRewards;
  computeSyncCommitteeRewards(
    block: SyncCommitteeRewardsBlock,
    validatorIds?: (number | string)[]
  ): SyncCommitteeReward[];
  getLatestWeakSubjectivityCheckpointEpoch(): number;

  getVoluntaryExitValidity(signedVoluntaryExit: SignedVoluntaryExit, verifySignature: boolean): VoluntaryExitValidity;
  isValidVoluntaryExit(signedVoluntaryExit: SignedVoluntaryExit, verifySignature: boolean): boolean;

  getFinalizedRootProof(): Uint8Array[];
  getSyncCommitteesWitness(): {
    /** Shared witness before Gloas; empty when separate committee branches are returned. */
    witness: Uint8Array[];
    currentSyncCommitteeRoot: Uint8Array;
    nextSyncCommitteeRoot: Uint8Array;
    currentSyncCommitteeBranch?: Uint8Array[];
    nextSyncCommitteeBranch?: Uint8Array[];
  };
  getSingleProof(gindex: bigint): Uint8Array[];
  /**
   * Compute expected withdrawals for the next payload (capella+).
   *
   * processedBuilderWithdrawalsCount is withdrawals coming from builder payment since gloas
   * processedPartialWithdrawalsCount is withdrawals coming from EL since electra (EIP-7002)
   * processedBuildersSweepCount is withdrawals from builder sweep since gloas
   * processedValidatorSweepCount is withdrawals coming from validator sweep

   */
  getExpectedWithdrawals(): {
    expectedWithdrawals: Withdrawal[];
    processedBuilderWithdrawalsCount: number;
    processedPartialWithdrawalsCount: number;
    processedBuildersSweepCount: number;
    processedValidatorSweepCount: number;
  };

  /** On phase0, serialize this call with other STF operations and cache teardown within this thread. */
  computeUnrealizedCheckpoints(): {
    justifiedCheckpoint: Checkpoint;
    finalizedCheckpoint: Checkpoint;
  };
  computeAnchorCheckpoint(): {
    checkpoint: Checkpoint;
    blockHeader: BeaconBlockHeader;
  };

  clonedCount: number;
  clonedCountWithTransferCache: number;
  createdWithTransferCache: boolean;
  isStateValidatorsNodesPopulated(): boolean;

  loadOtherState(stateBytes: Uint8Array, seedValidatorsBytes?: Uint8Array): BeaconStateView;
  loadOtherStateBench(stateBytes: Uint8Array, seedValidatorsBytes?: Uint8Array): void;
  // biome-ignore lint/suspicious/noExplicitAny: structurally a BeaconState (fork-narrowed),
  // but typing the union here would duplicate types from @lodestar/types. Caller narrows by forkName.
  toValue(): any;

  serialize(): Uint8Array;
  serializedSize(): number;
  /** Takes a `@chainsafe/ssz` ByteViews `{uint8Array, dataView}`; native uses `uint8Array` only. */
  serializeToBytes(output: {uint8Array: Uint8Array; dataView: DataView}, offset: number): number;
  serializeValidators(): Uint8Array;
  serializedValidatorsSize(): number;
  serializeValidatorsToBytes(output: {uint8Array: Uint8Array; dataView: DataView}, offset: number): number;
  hashTreeRoot(): Uint8Array;
  createMultiProof(descriptor: Uint8Array): CompactMultiProof;

  /**
   * Serialize this call with other STF operations and cache teardown within this thread.
   * Transition failures report the native error name in `code` and the failing check or operation in `message`.
   */
  processSlots(slot: number, options?: ProcessSlotsOpts): BeaconStateView;
  /**
   * Serialize this call with other STF operations and cache teardown within this thread.
   * Transition failures report the native error name in `code` and the failing check or operation in `message`.
   */
  stateTransition(signedBlockBytes: Uint8Array, isBlinded: boolean, options?: TransitionOpts): BeaconStateView;
}

/**
 * Owns a copy of the configuration inputs; states retain it for their lifetime.
 * Numeric u64 fields accept safe unsigned integers or Infinity as the maximum u64 sentinel.
 */
export declare class BeaconConfig {
  private readonly _brand: void;
  constructor(chainConfig: object, genesisValidatorsRoot: Uint8Array);
}

declare const bindings: {
  stateTransition: {
    /** Callers must exclude STF operations in this thread until teardown returns. */
    deinitReusedEpochTransitionCache: () => void;
  };
  metrics: {
    init: (options?: {historical?: boolean}) => void;
    scrapeMetrics: () => string;
    registerLocalValidator: (index: number) => void;
    unregisterLocalValidator: (index: number) => void;
  };
  BeaconStateView: typeof BeaconStateView;
  BeaconConfig: typeof BeaconConfig;
  ForkChoice: typeof import("./fork-choice.js").ForkChoice;
};

export default bindings;

export * from "./vrf.js";
export * from "./xmss.js";

export interface SyncCommitteeRewardsBlock {
  slot: number;
  body: {
    randaoReveal: Uint8Array;
    syncAggregate?: {
      syncCommitteeBits: {uint8Array: Uint8Array; bitLen: number};
    };
  };
}

export interface SyncCommitteeReward {
  validatorIndex: number;
  reward: number;
}

export interface AttestationReward {
  head: number;
  target: number;
  source: number;
  inclusionDelay: number;
  inactivity: number;
}

export interface IdealAttestationsReward extends AttestationReward {
  effectiveBalance: number;
}

export interface TotalAttestationsReward extends AttestationReward {
  validatorIndex: number;
}

export interface AttestationsRewards {
  idealRewards: IdealAttestationsReward[];
  totalRewards: TotalAttestationsReward[];
}
