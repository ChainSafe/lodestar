const ssz = @import("ssz");
const p = @import("primitive.zig");
const c = @import("constants");
const preset = @import("preset").preset;
const heze = @import("heze.zig");

pub const Fork = heze.Fork;
pub const ForkData = heze.ForkData;
pub const Checkpoint = heze.Checkpoint;
/// The fields of every earlier fork in the same order, only the type of `pubkey` changes
pub const Validator = ssz.StructContainerType(struct {
    pubkey: p.Bytes40,
    withdrawal_credentials: p.Root,
    effective_balance: p.Gwei,
    slashed: p.Boolean,
    activation_eligibility_epoch: p.Epoch,
    activation_epoch: p.Epoch,
    exit_epoch: p.Epoch,
    withdrawable_epoch: p.Epoch,
});
pub const Validators = ssz.FixedProgressiveListType(Validator, .{});
pub const AttestationData = heze.AttestationData;
pub const PendingAttestation = heze.PendingAttestation;
pub const Eth1Data = heze.Eth1Data;
pub const Eth1DataVotes = heze.Eth1DataVotes;
pub const HistoricalBatch = heze.HistoricalBatch;
pub const DepositMessage = heze.DepositMessage;
pub const DepositData = heze.DepositData;
pub const BeaconBlockHeader = heze.BeaconBlockHeader;
pub const SigningData = heze.SigningData;
pub const ProposerSlashing = heze.ProposerSlashing;
pub const Deposit = heze.Deposit;
pub const VoluntaryExit = heze.VoluntaryExit;
pub const SignedVoluntaryExit = heze.SignedVoluntaryExit;
pub const Eth1Block = heze.Eth1Block;
pub const HistoricalBlockRoots = heze.HistoricalBlockRoots;
pub const HistoricalStateRoots = heze.HistoricalStateRoots;
pub const ProposerSlashings = heze.ProposerSlashings;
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
pub const ExecutionRequests = heze.ExecutionRequests;
pub const SingleAttestation = heze.SingleAttestation;
pub const AggregationBits = heze.AggregationBits;
pub const AttestingIndices = heze.AttestingIndices;
pub const Attestation = heze.Attestation;
pub const Attestations = heze.Attestations;
pub const IndexedAttestation = heze.IndexedAttestation;
pub const AttesterSlashing = heze.AttesterSlashing;
pub const AttesterSlashings = heze.AttesterSlashings;
pub const AggregateAndProof = heze.AggregateAndProof;
pub const SignedAggregateAndProof = heze.SignedAggregateAndProof;
pub const SignedBeaconBlockHeader = heze.SignedBeaconBlockHeader;
pub const ExecutionPayloadHeader = heze.ExecutionPayloadHeader;
pub const VersionedHashes = heze.VersionedHashes;
pub const BlockAccessList = heze.BlockAccessList;
pub const Transaction = heze.Transaction;
pub const Transactions = heze.Transactions;
pub const ExecutionPayload = heze.ExecutionPayload;
pub const NewPayloadRequest = heze.NewPayloadRequest;
pub const RowIndex = heze.RowIndex;
pub const ColumnIndex = heze.ColumnIndex;
pub const CustodyIndex = heze.CustodyIndex;
pub const DataColumnIndices = heze.DataColumnIndices;
pub const DataColumnsByRootIdentifier = heze.DataColumnsByRootIdentifier;
pub const Cell = heze.Cell;
pub const MatrixEntry = heze.MatrixEntry;
pub const ProposerLookahead = heze.ProposerLookahead;
pub const PayloadTimelinessCommittee = heze.PayloadTimelinessCommittee;
pub const PayloadTimelinessCommitteeIndices = heze.PayloadTimelinessCommitteeIndices;
pub const PayloadTimelinessCommitteeBits = heze.PayloadTimelinessCommitteeBits;
pub const PtcWindow = heze.PtcWindow;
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
pub const Builder = ssz.FixedContainerType(struct {
    pubkey: p.Bytes40,
    version: p.Uint8,
    execution_address: p.ExecutionAddress,
    balance: p.Uint64,
    deposit_epoch: p.Uint64,
    withdrawable_epoch: p.Uint64,
});
pub const BuilderPendingWithdrawal = heze.BuilderPendingWithdrawal;
pub const BuilderPendingPayment = heze.BuilderPendingPayment;
pub const PayloadAttestationData = heze.PayloadAttestationData;
pub const PayloadAttestation = heze.PayloadAttestation;
pub const PayloadAttestationMessage = heze.PayloadAttestationMessage;
pub const IndexedPayloadAttestation = heze.IndexedPayloadAttestation;
pub const ProposerPreferences = heze.ProposerPreferences;
pub const SignedProposerPreferences = heze.SignedProposerPreferences;
pub const ExecutionPayloadEnvelope = heze.ExecutionPayloadEnvelope;
pub const SignedExecutionPayloadEnvelope = heze.SignedExecutionPayloadEnvelope;
pub const DataColumnSidecar = heze.DataColumnSidecar;
pub const BlobSidecar = heze.BlobSidecar;
pub const Builders = ssz.FixedProgressiveListType(Builder, .{});
pub const BuilderPendingPayments = heze.BuilderPendingPayments;
pub const BuilderPendingWithdrawals = heze.BuilderPendingWithdrawals;
pub const PayloadAttestations = heze.PayloadAttestations;
pub const DataColumn = heze.DataColumn;
pub const KZGProofs = heze.KZGProofs;
pub const PayloadTimelinessCommitteeWindow = heze.PayloadTimelinessCommitteeWindow;
pub const ExecutionPayloadBid = heze.ExecutionPayloadBid;
pub const SignedExecutionPayloadBid = heze.SignedExecutionPayloadBid;
pub const BeaconBlockBody = heze.BeaconBlockBody;
pub const BeaconBlock = heze.BeaconBlock;
pub const SignedBeaconBlock = heze.SignedBeaconBlock;
/// The VRF root of each validator, at its index. Kept out of `Validator`, which keeps its fields and their positions
pub const VrfRoots = ssz.FixedProgressiveListType(p.Bytes40, .{});

/// The PQ registrations of Heze are consumed by the upgrade, so their lists leave gaps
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
    current_sync_committee: SyncCommittee,
    next_sync_committee: SyncCommittee,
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
    vrf_roots: VrfRoots,
}, &.{ 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 1 });
