const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const BeaconConfig = @import("config").BeaconConfig;
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const BLSPubkey = types.primitive.BLSPubkey.Type;
const WithdrawalCredentials = types.primitive.Root.Type;
const BLSSignature = types.primitive.BLSSignature.Type;
const DepositMessage = types.phase0.DepositMessage.Type;
const Domain = types.primitive.Domain.Type;
const Root = types.primitive.Root.Type;
const types = @import("consensus_types");
const c = @import("constants");
const preset = @import("preset").preset;
const DOMAIN_DEPOSIT = c.DOMAIN_DEPOSIT;
const ZERO_HASH = @import("constants").ZERO_HASH;
const computeDomain = BeaconConfig.computeDomain;
const computeSigningRoot = @import("../utils/signing_root.zig").computeSigningRoot;
const bls = @import("bls");
const verify = @import("../utils/bls.zig").verify;
const SignatureSetBatch = @import("../signature_sets/verifier.zig").SignatureSetBatch;
const getMaxEffectiveBalance = @import("../utils/validator.zig").getMaxEffectiveBalance;
const increaseBalance = @import("../utils/balance.zig").increaseBalance;
const validator_utils = @import("../utils/validator.zig");
const getEffectiveBalanceLimit = validator_utils.getEffectiveBalanceLimit;
const getSweepThreshold = validator_utils.getSweepThreshold;
const isSweepThresholdInRange = validator_utils.isSweepThresholdInRange;
const setSweepThreshold = validator_utils.setSweepThreshold;
const hasCompoundingWithdrawalCredential = @import("../utils/electra.zig").hasCompoundingWithdrawalCredential;
const izar = @import("../utils/izar.zig");
const verifyMerkleBranch = @import("../utils/verify_merkle_branch.zig").verifyMerkleBranch;

pub const DepositData = union(enum) {
    phase0: types.phase0.DepositData.Type,
    electra: types.electra.DepositRequest.Type,

    pub fn pubkey(self: *const DepositData) *const BLSPubkey {
        return switch (self.*) {
            .phase0 => |*data| &data.pubkey,
            .electra => |*data| &data.pubkey,
        };
    }

    pub fn withdrawalCredentials(self: *const DepositData) *const WithdrawalCredentials {
        return switch (self.*) {
            .phase0 => |*data| &data.withdrawal_credentials,
            .electra => |*data| &data.withdrawal_credentials,
        };
    }

    pub fn amount(self: *const DepositData) u64 {
        return switch (self.*) {
            .phase0 => |data| data.amount,
            .electra => |data| data.amount,
        };
    }

    pub fn signature(self: *const DepositData) BLSSignature {
        return switch (self.*) {
            .phase0 => |data| data.signature,
            .electra => |data| data.signature,
        };
    }
};

pub fn processDeposit(
    comptime fork: ForkSeq,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    deposit: *const types.phase0.Deposit.Type,
    diag: ?*Diagnostics,
) !void {
    errdefer Diagnostics.fallback(
        diag,
        "operation=process_deposit pubkey=0x{x} amount={d}",
        .{ &deposit.data.pubkey, deposit.data.amount },
    );
    // verify the merkle branch
    var deposit_data_root: Root = undefined;
    try types.phase0.DepositData.value.hashTreeRoot(&deposit.data, &deposit_data_root);

    var eth1_data = try state.eth1Data();
    const deposit_root = try eth1_data.getFieldRoot("deposit_root");
    const deposit_index = try state.eth1DepositIndex();
    if (!verifyMerkleBranch(
        deposit_data_root,
        &deposit.proof,
        c.DEPOSIT_CONTRACT_TREE_DEPTH + 1,
        @intCast(deposit_index),
        deposit_root.*,
    )) {
        try Diagnostics.fail(
            diag,
            error.InvalidMerkleProof,
            "deposit_index={d} deposit_data_root=0x{x} deposit_root=0x{x}",
            .{ deposit_index, &deposit_data_root, deposit_root },
        );
    }

    // deposits must be processed in order
    try state.incrementEth1DepositIndex();
    try applyDeposit(fork, io, config, epoch_cache, state, &.{
        .phase0 = deposit.data,
    }, diag);
}

/// Adds a new validator into the registry. Or increase balance if already exist.
/// Follows applyDeposit() in consensus spec. Will be used by processDeposit() and processDepositRequest()
pub fn applyDeposit(
    comptime fork: ForkSeq,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    deposit: *const DepositData,
    diag: ?*Diagnostics,
) !void {
    const pubkey = deposit.pubkey();
    const withdrawal_credentials = deposit.withdrawalCredentials();
    const amount = deposit.amount();
    const signature = deposit.signature();

    const cached_index = epoch_cache.pubkey_cache.get(io, pubkey.*);
    const is_new_validator = cached_index == null or cached_index.? >= try state.validatorsCount();

    if (comptime fork.lt(.electra)) {
        if (is_new_validator) {
            if (validateDepositSignature(config, pubkey, withdrawal_credentials, amount, signature)) {
                try addValidatorToRegistry(fork, io, epoch_cache, state, pubkey, withdrawal_credentials, amount, diag);
            } else |_| {
                // invalid deposit signature, ignore the deposit
                // TODO may be a useful metric to track
            }
        } else {
            // increase balance by deposit amount right away pre-electra
            const index = cached_index.?;
            try increaseBalance(fork, state, index, amount);
        }
    } else {
        const pending_deposit = types.electra.PendingDeposit.Type{
            .pubkey = pubkey.*,
            .withdrawal_credentials = withdrawal_credentials.*,
            .amount = amount,
            .signature = signature,
            .slot = c.GENESIS_SLOT, // Use GENESIS_SLOT to distinguish from a pending deposit request
        };

        var pending_deposits = try state.pendingDeposits();
        if (is_new_validator) {
            if (validateDepositSignature(config, pubkey, withdrawal_credentials, amount, signature)) {
                try addValidatorToRegistry(fork, io, epoch_cache, state, pubkey, withdrawal_credentials, 0, diag);
                try pending_deposits.pushValue(&pending_deposit);
            } else |_| {
                // invalid deposit signature, ignore the deposit
                // TODO may be a useful metric to track
            }
        } else {
            try pending_deposits.pushValue(&pending_deposit);
        }
    }
}

pub fn addValidatorToRegistry(
    comptime fork: ForkSeq,
    io: std.Io,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    pubkey: *const BLSPubkey,
    withdrawal_credentials: *const WithdrawalCredentials,
    amount: u64,
    diag: ?*Diagnostics,
) !void {
    errdefer Diagnostics.fallback(diag, "operation=add_validator pubkey=0x{x} amount={d}", .{ pubkey, amount });
    var validators = try state.validators();
    // add validator and balance entries
    const effective_balance = @min(
        amount - (amount % preset.EFFECTIVE_BALANCE_INCREMENT),
        if (comptime fork.lt(.electra)) preset.MAX_EFFECTIVE_BALANCE else getMaxEffectiveBalance(withdrawal_credentials),
    );

    const validator: types.phase0.Validator.Type = .{
        .pubkey = pubkey.*,
        .withdrawal_credentials = withdrawal_credentials.*,
        .activation_eligibility_epoch = c.FAR_FUTURE_EPOCH,
        .activation_epoch = c.FAR_FUTURE_EPOCH,
        .exit_epoch = c.FAR_FUTURE_EPOCH,
        .withdrawable_epoch = c.FAR_FUTURE_EPOCH,
        .effective_balance = effective_balance,
        .slashed = false,
    };

    try validators.pushValue(&validator);

    const validator_index = (try validators.length()) - 1;
    // In Electra, new validators start with amount=0 (actual deposit goes through pendingDeposits)
    // Updating here is better than updating at once on epoch transition
    // - Simplify genesis fn applyDeposits(): effectiveBalanceIncrements is populated immediately
    // - Keep related code together to reduce risk of breaking this cache
    // - Should have equal performance since it sets a value in a flat array
    try epoch_cache.effectiveBalanceIncrementsAppend(validator_index, effective_balance);

    try epoch_cache.pubkey_cache.appendWithDiagnostics(io, pubkey.*, validator_index, diag);

    // Only after altair:
    if (comptime fork.gte(.altair)) {
        var inactivity_scores = try state.inactivityScores();
        try inactivity_scores.push(0);

        // add participation caches
        var previous_epoch_participation = try state.previousEpochParticipation();
        try previous_epoch_participation.push(0);
        var state_current_epoch_participation = try state.currentEpochParticipation();
        try state_current_epoch_participation.push(0);
    }
    var balances = try state.balances();
    try balances.push(amount);
}

/// Deposits from Izar carry the VRF root in place of a signature.
pub fn addIzarValidatorToRegistry(
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *EpochCache,
    state: *BeaconState(.izar),
    deposit: *const types.electra.PendingDeposit.Type,
) !void {
    var credentials = deposit.withdrawal_credentials;
    if (hasCompoundingWithdrawalCredential(&credentials) and !isSweepThresholdInRange(getSweepThreshold(&credentials))) {
        setSweepThreshold(&credentials, preset.MAX_EFFECTIVE_BALANCE_IZAR);
    }
    var validator: types.izar.Validator.Type = .{
        .pubkey = izar.computeDepositPubkey(&deposit.pubkey, &deposit.withdrawal_credentials),
        .withdrawal_credentials = credentials,
        .effective_balance = 0,
        .slashed = false,
        .activation_eligibility_epoch = c.FAR_FUTURE_EPOCH,
        .activation_epoch = c.FAR_FUTURE_EPOCH,
        .exit_epoch = c.FAR_FUTURE_EPOCH,
        .withdrawable_epoch = c.FAR_FUTURE_EPOCH,
    };
    validator.effective_balance = @min(deposit.amount - deposit.amount % preset.EFFECTIVE_BALANCE_INCREMENT, getEffectiveBalanceLimit(.izar, &validator));
    if (izar.isLegacyPubkey(&deposit.pubkey)) {
        validator.exit_epoch = epoch_cache.epoch;
        validator.withdrawable_epoch = epoch_cache.epoch + config.chain.MIN_VALIDATOR_WITHDRAWABILITY_DELAY;
    }

    var validators = try state.validators();
    const validator_index = try validators.length();
    try validators.pushValue(&validator);
    const vrf_root = izar.computeDepositVrfRoot(&deposit.pubkey, &deposit.signature);
    var vrf_roots = try state.inner.get("vrf_roots");
    try vrf_roots.pushValue(&vrf_root);
    try epoch_cache.effectiveBalanceIncrementsAppend(validator_index, validator.effective_balance);
    try epoch_cache.pubkey_cache.addXmssPubkey(io, validator.pubkey, validator_index);

    var inactivity_scores = try state.inactivityScores();
    try inactivity_scores.push(0);
    var previous_epoch_participation = try state.previousEpochParticipation();
    try previous_epoch_participation.push(0);
    var current_epoch_participation = try state.currentEpochParticipation();
    try current_epoch_participation.push(0);
    var balances = try state.balances();
    try balances.push(deposit.amount);
}

/// refer to https://github.com/ethereum/consensus-specs/blob/v1.5.0/specs/electra/beacon-chain.md#new-is_valid_deposit_signature
pub fn validateDepositSignature(
    config: *const BeaconConfig,
    pubkey: *const BLSPubkey,
    withdrawal_credentials: *const WithdrawalCredentials,
    amount: u64,
    deposit_signature: BLSSignature,
) !void {
    var signing_root: Root = undefined;
    try depositSigningRoot(config, pubkey, withdrawal_credentials, amount, &signing_root);

    // Pubkeys must be checked for group + inf. This must be done only once when the validator deposit is processed
    const public_key = try bls.PublicKey.uncompress(pubkey);
    try public_key.validate();
    const signature = try bls.Signature.uncompress(&deposit_signature);
    try signature.validate(true);
    try verify(&signing_root, &public_key, &signature, .{});
}

fn depositSigningRoot(
    config: *const BeaconConfig,
    pubkey: *const BLSPubkey,
    withdrawal_credentials: *const WithdrawalCredentials,
    amount: u64,
    signing_root: *Root,
) !void {
    // verify the deposit signature (proof of posession) which is not checked by the deposit contract
    const deposit_message = DepositMessage{
        .pubkey = pubkey.*,
        .withdrawal_credentials = withdrawal_credentials.*,
        .amount = amount,
    };

    const GENESIS_FORK_VERSION = config.chain.GENESIS_FORK_VERSION;

    // fork-agnostic domain since deposits are valid across forks
    var domain: Domain = undefined;
    computeDomain(DOMAIN_DEPOSIT, GENESIS_FORK_VERSION, ZERO_HASH, &domain);
    try computeSigningRoot(types.phase0.DepositMessage, &deposit_message, &domain, signing_root);
}

pub const deposit_signature_batch_size = 32;

/// Equivalent to validateDepositSignature for each entry. Invalid signatures are false;
/// verifier infrastructure failures propagate and must never be cached as invalid deposits.
pub fn verifyDepositSignatures(
    io: std.Io,
    pool: *bls.ThreadPool,
    config: *const BeaconConfig,
    deposits: []const types.electra.PendingDeposit.Type,
    results: []bool,
    batch_verify: bool,
) !void {
    std.debug.assert(deposits.len <= deposit_signature_batch_size);
    std.debug.assert(deposits.len == results.len);
    @memset(results, false);
    var batch: SignatureSetBatch(deposit_signature_batch_size) = .{};
    var indexes: [deposit_signature_batch_size]usize = undefined;
    for (deposits, 0..) |*deposit, index| {
        const public_key = bls.PublicKey.uncompress(&deposit.pubkey) catch continue;
        public_key.validate() catch continue;
        var signing_root: Root = undefined;
        try depositSigningRoot(config, &deposit.pubkey, &deposit.withdrawal_credentials, deposit.amount, &signing_root);
        indexes[batch.count] = index;
        _ = batch.append(&public_key, &signing_root, &deposit.signature);
    }
    if (batch.count == 0) return;
    if (batch_verify and try batch.verify(io, pool)) {
        for (indexes[0..batch.count]) |index| results[index] = true;
        return;
    }
    var jobs: [deposit_signature_batch_size]DepositVerificationJob = undefined;
    var work_items: [deposit_signature_batch_size]*bls.ThreadPool.WorkItem = undefined;
    for (0..batch.count) |index| {
        jobs[index] = .{
            .base = .{ .exec_fn = DepositVerificationJob.exec },
            .message = &batch.messages[index],
            .public_key = &batch.public_keys[index],
            .signature = &batch.signatures[index],
            .result = &results[indexes[index]],
        };
        work_items[index] = &jobs[index].base;
    }
    try pool.submitAndWait(io, work_items[0..batch.count]);
}

const DepositVerificationJob = struct {
    base: bls.ThreadPool.WorkItem,
    message: *const Root,
    public_key: *const bls.PublicKey,
    signature: *const bls.Signature,
    result: *bool,

    fn exec(base: *bls.ThreadPool.WorkItem) void {
        const self: *DepositVerificationJob = @fieldParentPtr("base", base);
        // Preparation already checked both subgroups and infinity. The core_verify
        // wrapper repeats those checks unconditionally, even with validation disabled.
        var buffer: [bls.Pairing.sizeOf()]u8 align(bls.Pairing.buf_align) = undefined;
        var pairing = bls.Pairing.init(&buffer, true, bls.DST);
        pairing.aggregate(self.public_key, false, self.signature, false, self.message, null) catch return;
        pairing.commit();
        self.result.* = pairing.finalVerify(null);
    }
};
