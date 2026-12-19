const ssz = @import("ssz");
const p = @import("primitive.zig");
const c = @import("constants");
const preset = @import("preset").preset;
const heze = @import("heze.zig");

pub const Fork = heze.Fork;
pub const ForkData = heze.ForkData;
pub const Checkpoint = heze.Checkpoint;
pub const AttestationData = heze.AttestationData;
pub const PendingAttestation = heze.PendingAttestation;
pub const Eth1Data = heze.Eth1Data;
pub const Eth1DataVotes = heze.Eth1DataVotes;
pub const HistoricalBatch = heze.HistoricalBatch;
pub const DepositMessage = heze.DepositMessage;
pub const DepositData = heze.DepositData;
pub const BeaconBlockHeader = heze.BeaconBlockHeader;
pub const SigningData = heze.SigningData;
pub const Deposit = heze.Deposit;
pub const VoluntaryExit = heze.VoluntaryExit;
pub const SignedVoluntaryExit = heze.SignedVoluntaryExit;
pub const Eth1Block = heze.Eth1Block;
pub const HistoricalBlockRoots = heze.HistoricalBlockRoots;
pub const HistoricalStateRoots = heze.HistoricalStateRoots;
pub const Deposits = heze.Deposits;
pub const VoluntaryExits = heze.VoluntaryExits;
pub const Slashings = heze.Slashings;
pub const Balances = heze.Balances;
pub const EpochParticipation = heze.EpochParticipation;
pub const InactivityScores = heze.InactivityScores;
pub const RandaoMixes = heze.RandaoMixes;
pub const SyncAggregate = heze.SyncAggregate;
pub const SyncCommittee = heze.SyncCommittee;
pub const SyncCommitteeMessage = heze.SyncCommitteeMessage;
pub const SyncCommitteeContribution = heze.SyncCommitteeContribution;
pub const ContributionAndProof = heze.ContributionAndProof;
pub const SignedContributionAndProof = heze.SignedContributionAndProof;
pub const SyncAggregatorSelectionData = heze.SyncAggregatorSelectionData;
pub const PowBlock = heze.PowBlock;
pub const Withdrawal = heze.Withdrawal;
pub const Withdrawals = heze.Withdrawals;
pub const BLSToExecutionChange = heze.BLSToExecutionChange;
pub const SignedBLSToExecutionChange = heze.SignedBLSToExecutionChange;
pub const BLSToExecutionChanges = heze.BLSToExecutionChanges;
pub const HistoricalSummary = heze.HistoricalSummary;
pub const BlobIdentifier = heze.BlobIdentifier;
pub const BlobKZGCommitments = heze.BlobKZGCommitments;
pub const PendingDeposit = heze.PendingDeposit;
pub const PendingPartialWithdrawal = heze.PendingPartialWithdrawal;
pub const PendingConsolidation = heze.PendingConsolidation;
pub const PendingDeposits = heze.PendingDeposits;
pub const PendingPartialWithdrawals = heze.PendingPartialWithdrawals;
pub const PendingConsolidations = heze.PendingConsolidations;
pub const DepositRequest = heze.DepositRequest;
pub const WithdrawalRequest = heze.WithdrawalRequest;
pub const ConsolidationRequest = heze.ConsolidationRequest;
pub const BuilderDepositRequest = heze.BuilderDepositRequest;
pub const BuilderExitRequest = heze.BuilderExitRequest;
pub const DepositRequests = heze.DepositRequests;
pub const WithdrawalRequests = heze.WithdrawalRequests;
pub const ConsolidationRequests = heze.ConsolidationRequests;
pub const BuilderDepositRequests = heze.BuilderDepositRequests;
pub const BuilderExitRequests = heze.BuilderExitRequests;
pub const ValidatorPQRegistrationRequest = heze.ValidatorPQRegistrationRequest;
pub const ValidatorPQRegistrationRequests = heze.ValidatorPQRegistrationRequests;
pub const ValidatorPQRegistration = heze.ValidatorPQRegistration;
pub const ValidatorPQRegistrations = heze.ValidatorPQRegistrations;
pub const BuilderPQRegistrationRequest = heze.BuilderPQRegistrationRequest;
pub const BuilderPQRegistrationRequests = heze.BuilderPQRegistrationRequests;
pub const BuilderPQRegistration = heze.BuilderPQRegistration;
pub const BuilderPQRegistrations = heze.BuilderPQRegistrations;
pub const AggregationBits = heze.AggregationBits;
pub const AttestingIndices = heze.AttestingIndices;
pub const ExecutionPayloadHeader = heze.ExecutionPayloadHeader;
pub const VersionedHashes = heze.VersionedHashes;
pub const BlockAccessList = heze.BlockAccessList;
pub const Transaction = heze.Transaction;
pub const Transactions = heze.Transactions;
pub const ExecutionPayload = heze.ExecutionPayload;
pub const RowIndex = heze.RowIndex;
pub const ColumnIndex = heze.ColumnIndex;
pub const CustodyIndex = heze.CustodyIndex;
pub const DataColumnIndices = heze.DataColumnIndices;
pub const DataColumnsByRootIdentifier = heze.DataColumnsByRootIdentifier;
pub const Cell = heze.Cell;
pub const MatrixEntry = heze.MatrixEntry;
pub const ProposerLookahead = heze.ProposerLookahead;
pub const PayloadTimelinessCommitteeIndices = heze.PayloadTimelinessCommitteeIndices;
pub const PayloadTimelinessCommitteeBits = heze.PayloadTimelinessCommitteeBits;
pub const ExecutionBranch = heze.ExecutionBranch;
pub const CurrentSyncCommitteeBranch = heze.CurrentSyncCommitteeBranch;
pub const NextSyncCommitteeBranch = heze.NextSyncCommitteeBranch;
pub const FinalityBranch = heze.FinalityBranch;
pub const LightClientHeader = heze.LightClientHeader;
pub const LightClientBootstrap = heze.LightClientBootstrap;
pub const LightClientUpdate = heze.LightClientUpdate;
pub const LightClientFinalityUpdate = heze.LightClientFinalityUpdate;
pub const LightClientOptimisticUpdate = heze.LightClientOptimisticUpdate;
pub const BuilderIndex = heze.BuilderIndex;
pub const BuilderPendingWithdrawal = heze.BuilderPendingWithdrawal;
pub const BuilderPendingPayment = heze.BuilderPendingPayment;
pub const PayloadAttestationData = heze.PayloadAttestationData;
pub const PayloadAttestation = heze.PayloadAttestation;
pub const IndexedPayloadAttestation = heze.IndexedPayloadAttestation;
pub const ProposerPreferences = heze.ProposerPreferences;
pub const DataColumnSidecar = heze.DataColumnSidecar;
pub const BlobSidecar = heze.BlobSidecar;
pub const BuilderPendingPayments = heze.BuilderPendingPayments;
pub const BuilderPendingWithdrawals = heze.BuilderPendingWithdrawals;
pub const PayloadAttestations = heze.PayloadAttestations;
pub const DataColumn = heze.DataColumn;
pub const KZGProofs = heze.KZGProofs;
pub const ExecutionPayloadBid = heze.ExecutionPayloadBid;

// [New in PQ:EIP8530]
pub const XMSSPubkey = ssz.ByteVectorType(c.XMSS_PUBKEY_SIZE);
pub const XMSSSignature = ssz.ByteVectorType(c.XMSS_SIGNATURE_SIZE);
/// [New in PQ:EIP8530] A STARK proof of the leanXMSS signatures of attestations.
pub const AttestationProof = ssz.ByteListType(preset.MAX_STARK_PROOF_SIZE);
pub const VRFValue = ssz.ByteVectorType(c.VRF_VALUE_SIZE);
pub const VRFRoot = VRFValue;
/// The secret of a slot followed by the Merkle branch of its leaf.
pub const VRFProof = ssz.FixedVectorType(VRFValue, c.VRF_TREE_DEPTH + 1, .{});

// [Modified in Izar] an execution address and a max effective balance replace the withdrawal credentials
pub const Validator = ssz.StructProgressiveContainerType(struct {
    version: p.Uint8,
    pubkey: XMSSPubkey,
    vrf_root: VRFRoot,
    execution_address: p.ExecutionAddress,
    max_effective_balance: p.Gwei,
    effective_balance: p.Gwei,
    slashed: p.Boolean,
    activation_eligibility_epoch: p.Epoch,
    activation_epoch: p.Epoch,
    exit_epoch: p.Epoch,
    withdrawable_epoch: p.Epoch,
}, &.{ 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1 });
pub const Validators = ssz.FixedProgressiveListType(Validator, .{});

pub const SignedBeaconBlockHeader = ssz.FixedContainerType(struct {
    message: BeaconBlockHeader,
    signature: XMSSSignature,
});
pub const ProposerSlashing = ssz.FixedContainerType(struct {
    signed_header_1: SignedBeaconBlockHeader,
    signed_header_2: SignedBeaconBlockHeader,
});
pub const ProposerSlashings = ssz.FixedProgressiveListType(ProposerSlashing, .{ .limit = preset.MAX_PROPOSER_SLASHINGS });

pub const SingleAttestation = ssz.FixedContainerType(struct {
    committee_index: p.CommitteeIndex,
    attester_index: p.ValidatorIndex,
    data: AttestationData,
    signature: XMSSSignature,
});
// [Modified in Izar:EIP8530] Removed `signature`, the block or aggregate proof covers it.
pub const Attestation = ssz.VariableProgressiveContainerType(struct {
    aggregation_bits: AggregationBits,
    data: AttestationData,
    committee_bits: ssz.BitVectorType(preset.MAX_COMMITTEES_PER_SLOT_PQ),
}, &.{ 1, 1, 0, 1 });
pub const Attestations = ssz.VariableProgressiveListType(Attestation, .{ .limit = preset.MAX_ATTESTATIONS_PQ });
// [Modified in PQ:EIP8530] index 2 held the signature
pub const IndexedAttestation = ssz.VariableProgressiveContainerType(struct {
    attesting_indices: AttestingIndices,
    data: AttestationData,
    proof: AttestationProof,
}, &.{ 1, 1, 0, 1 });
pub const AttesterSlashing = ssz.VariableContainerType(struct {
    attestation_1: IndexedAttestation,
    attestation_2: IndexedAttestation,
});
pub const AttesterSlashings = ssz.VariableProgressiveListType(AttesterSlashing, .{ .limit = preset.MAX_ATTESTER_SLASHINGS_ELECTRA });

pub const Builder = ssz.FixedContainerType(struct {
    pubkey: XMSSPubkey,
    version: p.Uint8,
    execution_address: p.ExecutionAddress,
    balance: p.Gwei,
    deposit_epoch: p.Epoch,
    withdrawable_epoch: p.Epoch,
});
pub const Builders = ssz.FixedProgressiveListType(Builder, .{});

pub const PayloadTimelinessCommittee = ssz.FixedVectorType(p.ValidatorIndex, preset.PTC_SIZE_IZAR, .{});
pub const PtcWindow = ssz.FixedVectorType(
    PayloadTimelinessCommittee,
    (2 + preset.MIN_SEED_LOOKAHEAD) * preset.SLOTS_PER_EPOCH,
    .{},
);
pub const PayloadTimelinessCommitteeWindow = PtcWindow;
pub const PayloadAttestationMessage = ssz.FixedContainerType(struct {
    validator_index: p.ValidatorIndex,
    data: PayloadAttestationData,
    signature: XMSSSignature,
});
pub const SignedProposerPreferences = ssz.FixedContainerType(struct {
    message: ProposerPreferences,
    signature: XMSSSignature,
});
pub const SignedExecutionPayloadBid = ssz.VariableContainerType(struct {
    message: ExecutionPayloadBid,
    signature: XMSSSignature,
});

// [New in PQ:EIP8205] The system contracts verify the signature of a preregistration and of a
// voluntary exit, so their requests carry none.
pub const ValidatorPreregistrationRequest = ssz.FixedContainerType(struct {
    pubkey: XMSSPubkey,
    withdrawal_credentials: p.Bytes32,
    vrf_root: VRFRoot,
});
pub const ValidatorPreregistration = ssz.FixedContainerType(struct {
    pubkey: XMSSPubkey,
    withdrawal_credentials: p.Bytes32,
    vrf_root: VRFRoot,
    expiry_epoch: p.Epoch,
});
pub const BuilderPreregistrationRequest = ssz.FixedContainerType(struct {
    pubkey: XMSSPubkey,
    withdrawal_credentials: p.Bytes32,
});
pub const BuilderPreregistration = ssz.FixedContainerType(struct {
    pubkey: XMSSPubkey,
    withdrawal_credentials: p.Bytes32,
    expiry_epoch: p.Epoch,
});
pub const VoluntaryExitRequest = ssz.FixedContainerType(struct {
    pubkey: XMSSPubkey,
});
pub const ValidatorPreregistrationRequests = ssz.FixedProgressiveListType(ValidatorPreregistrationRequest, .{ .limit = preset.MAX_VALIDATOR_PREREGISTRATION_REQUESTS_PER_PAYLOAD });
pub const BuilderPreregistrationRequests = ssz.FixedProgressiveListType(BuilderPreregistrationRequest, .{ .limit = preset.MAX_BUILDER_PREREGISTRATION_REQUESTS_PER_PAYLOAD });
pub const VoluntaryExitRequests = ssz.FixedProgressiveListType(VoluntaryExitRequest, .{ .limit = preset.MAX_VOLUNTARY_EXIT_REQUESTS_PER_PAYLOAD });
// `PREREGISTRATIONS_LIMIT` is checked where a preregistration is stored
pub const ValidatorPreregistrations = ssz.FixedProgressiveListType(ValidatorPreregistration, .{});
pub const BuilderPreregistrations = ssz.FixedProgressiveListType(BuilderPreregistration, .{});

// [New in Izar:EIP8148]
pub const SetSweepThresholdRequest = ssz.FixedContainerType(struct {
    source_address: p.ExecutionAddress,
    validator_pubkey: XMSSPubkey,
    threshold: p.Gwei,
});
pub const SweepThresholdRequests = ssz.FixedProgressiveListType(SetSweepThresholdRequest, .{ .limit = preset.MAX_SET_SWEEP_THRESHOLD_REQUESTS_PER_PAYLOAD });

// [New in PQ:EIP8530]
pub const AggregateAndProof = ssz.VariableContainerType(struct {
    aggregator_index: p.ValidatorIndex,
    aggregate: Attestation,
    proof: AttestationProof,
});
pub const SignedAggregateAndProof = ssz.VariableContainerType(struct {
    message: AggregateAndProof,
    signature: XMSSSignature,
});
/// The aggregators of a beacon committee.
pub const AggregationCommittee = ssz.FixedProgressiveListType(p.ValidatorIndex, .{});
/// The aggregation committee of each beacon committee of a slot.
pub const AggregationCommittees = ssz.VariableProgressiveListType(AggregationCommittee, .{});
/// The aggregation committees of the previous, current and lookahead epochs.
pub const AggregationCommitteeWindow = ssz.VariableVectorType(AggregationCommittees, (preset.MIN_SEED_LOOKAHEAD + 2) * preset.SLOTS_PER_EPOCH);

// The PQ registration request lists stay so that the first block after the upgrade can carry the
// requests of a full parent from before it.
pub const ExecutionRequests = ssz.VariableProgressiveContainerType(struct {
    deposits: DepositRequests,
    withdrawals: WithdrawalRequests,
    consolidations: ConsolidationRequests,
    builder_deposits: BuilderDepositRequests,
    builder_exits: BuilderExitRequests,
    validator_pq_registrations: ValidatorPQRegistrationRequests,
    builder_pq_registrations: BuilderPQRegistrationRequests,
    validator_preregistrations: ValidatorPreregistrationRequests,
    builder_preregistrations: BuilderPreregistrationRequests,
    voluntary_exits: VoluntaryExitRequests,
    sweep_thresholds: SweepThresholdRequests,
}, &@as([11]u1, @splat(1)));

pub const NewPayloadRequest = ssz.VariableProgressiveContainerType(struct {
    execution_payload: ExecutionPayload,
    versioned_hashes: VersionedHashes,
    parent_beacon_block_root: p.Root,
    execution_requests: ExecutionRequests,
}, &@as([4]u1, @splat(1)));

pub const ExecutionPayloadEnvelope = ssz.VariableProgressiveContainerType(struct {
    payload: ExecutionPayload,
    execution_requests: ExecutionRequests,
    builder_index: BuilderIndex,
    beacon_block_root: p.Root,
    parent_beacon_block_root: p.Root,
}, &@as([5]u1, @splat(1)));
pub const SignedExecutionPayloadEnvelope = ssz.VariableContainerType(struct {
    message: ExecutionPayloadEnvelope,
    signature: XMSSSignature,
});

// [Modified in PQ:EIP8390:EIP8530:EIP8531] Removed voluntary_exits (7), sync_aggregate (8),
// bls_to_execution_changes (9) and payload_attestations (11)
pub const BeaconBlockBody = ssz.VariableProgressiveContainerType(struct {
    randao_reveal: VRFProof,
    graffiti: p.Bytes32,
    proposer_slashings: ProposerSlashings,
    attester_slashings: AttesterSlashings,
    attestations: Attestations,
    signed_execution_payload_bid: SignedExecutionPayloadBid,
    parent_execution_requests: ExecutionRequests,
    // [New in PQ:EIP8530]
    proof: AttestationProof,
}, &.{ 1, 0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 0, 1, 1 });

pub const BeaconBlock = ssz.VariableContainerType(struct {
    slot: p.Slot,
    proposer_index: p.ValidatorIndex,
    parent_root: p.Root,
    state_root: p.Root,
    body: BeaconBlockBody,
});

pub const SignedBeaconBlock = ssz.VariableContainerType(struct {
    message: BeaconBlock,
    signature: XMSSSignature,
});

// [Modified in Izar:EIP8205:EIP8390:EIP8530] Removed the sync committees (22, 23) and the
// EIP-8483 registrations (46, 47)
pub const BeaconState = ssz.VariableProgressiveContainerType(struct {
    genesis_time: p.Uint64,
    genesis_validators_root: p.Root,
    slot: p.Slot,
    fork: Fork,
    latest_block_header: BeaconBlockHeader,
    block_roots: HistoricalBlockRoots,
    state_roots: HistoricalStateRoots,
    historical_roots: ssz.FixedListType(p.Root, preset.HISTORICAL_ROOTS_LIMIT, .{}),
    validators: Validators,
    balances: Balances,
    randao_mixes: ssz.FixedVectorType(p.Bytes32, preset.EPOCHS_PER_HISTORICAL_VECTOR, .{}),
    slashings: ssz.FixedVectorType(p.Gwei, preset.EPOCHS_PER_SLASHINGS_VECTOR, .{}),
    previous_epoch_participation: EpochParticipation,
    current_epoch_participation: EpochParticipation,
    justification_bits: ssz.BitVectorType(c.JUSTIFICATION_BITS_LENGTH),
    previous_justified_checkpoint: Checkpoint,
    current_justified_checkpoint: Checkpoint,
    finalized_checkpoint: Checkpoint,
    inactivity_scores: InactivityScores,
    latest_block_hash: p.Bytes32,
    next_withdrawal_index: p.WithdrawalIndex,
    next_withdrawal_validator_index: p.ValidatorIndex,
    historical_summaries: ssz.FixedListType(HistoricalSummary, preset.HISTORICAL_ROOTS_LIMIT, .{}),
    deposit_balance_to_consume: p.Gwei,
    exit_balance_to_consume: p.Gwei,
    earliest_exit_epoch: p.Epoch,
    consolidation_balance_to_consume: p.Gwei,
    earliest_consolidation_epoch: p.Epoch,
    pending_deposits: PendingDeposits,
    pending_partial_withdrawals: PendingPartialWithdrawals,
    pending_consolidations: PendingConsolidations,
    proposer_lookahead: ProposerLookahead,
    builders: Builders,
    next_withdrawal_builder_index: BuilderIndex,
    execution_payload_availability: ssz.BitVectorType(preset.SLOTS_PER_HISTORICAL_ROOT),
    builder_pending_payments: BuilderPendingPayments,
    builder_pending_withdrawals: BuilderPendingWithdrawals,
    latest_execution_payload_bid: ExecutionPayloadBid,
    payload_expected_withdrawals: Withdrawals,
    ptc_window: PtcWindow,
    validator_preregistrations: ValidatorPreregistrations,
    builder_preregistrations: BuilderPreregistrations,
    // [New in PQ:EIP8530]
    aggregation_committee_window: AggregationCommitteeWindow,
}, &.{ 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 1, 1, 1 });
