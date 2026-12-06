const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const std = @import("std");
const types = @import("consensus_types");
const Allocator = std.mem.Allocator;
const ForkSeq = @import("config").ForkSeq;
const BeaconConfig = @import("config").BeaconConfig;
const BeaconState = @import("fork_types").BeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const EpochTransitionCache = @import("../cache/epoch_transition_cache.zig").EpochTransitionCache;
const getActivationExitChurnLimit = @import("../utils/validator.zig").getActivationExitChurnLimit;
const preset = @import("preset").preset;
const isValidatorKnown = @import("../utils/electra.zig").isValidatorKnown;
const validateDepositSignature = @import("../block/process_deposit.zig").validateDepositSignature;
const addValidatorToRegistry = @import("../block/process_deposit.zig").addValidatorToRegistry;
const addXmssValidatorToRegistry = @import("../block/process_deposit.zig").addXmssValidatorToRegistry;
const pq = @import("../utils/pq.zig");
const hasCompoundingWithdrawalCredential = @import("../utils/electra.zig").hasCompoundingWithdrawalCredential;
const increaseBalance = @import("../utils/balance.zig").increaseBalance;
const computeStartSlotAtEpoch = @import("../utils/epoch.zig").computeStartSlotAtEpoch;
const PendingDeposit = types.electra.PendingDeposit.Type;
const GENESIS_SLOT = @import("preset").GENESIS_SLOT;
const c = @import("constants");
const getActivationBalanceChurnLimit = @import("../utils/validator.zig").getActivationBalanceChurnLimit;

/// Records compounding flags for validators added during this flow.
pub fn processPendingDeposits(
    comptime fork: ForkSeq,
    allocator: Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    cache: *EpochTransitionCache,
    diag: ?*Diagnostics,
) !void {
    const next_epoch = epoch_cache.epoch + 1;
    const deposit_balance_to_consume = try state.depositBalanceToConsume();
    const churn_limit = if (comptime fork.gte(.gloas)) getActivationBalanceChurnLimit(epoch_cache) else getActivationExitChurnLimit(epoch_cache);
    const available_for_processing = deposit_balance_to_consume + churn_limit;
    const finalized_slot = computeStartSlotAtEpoch(try state.finalizedEpoch());

    var processed_amount: u64 = 0;
    var next_deposit_index: u64 = 0;
    var deposits_to_postpone: std.ArrayList(PendingDeposit) = .empty;
    defer deposits_to_postpone.deinit(allocator);
    var is_churn_limit_reached = false;

    var pending_deposits = try state.pendingDeposits();
    var pending_deposits_it = pending_deposits.iteratorReadonly(0);
    const pending_deposits_len = try pending_deposits.length();

    // Pre-fulu: do not process deposit requests if Eth1 bridge deposits are not yet applied.
    // Fulu removes this guard along with the former (Eth1 bridge) deposit mechanism.
    const eth1_bridge_pending = if (comptime fork.lt(.fulu))
        try state.eth1DepositIndex() < try state.depositRequestsStartIndex()
    else
        false;

    // The queue is walked before any deposit is applied, so that signatures are checked together
    // and only for deposits this epoch applies. Applying a deposit cannot change how a later one
    // is handled: at most it tops up a balance or adds a validator that is neither exited nor
    // withdrawn, which consumes churn just like the unknown pubkey it was.
    // From pq the one exception is a legacy deposit, whose new validator exits at once.
    // So the walk keeps the keys it adds and whether each one exits.
    var deposits_to_apply: [preset.MAX_PENDING_DEPOSITS_PER_EPOCH]PendingDeposit = undefined;
    var deposits_to_apply_count: usize = 0;
    var added_keys: [preset.MAX_PENDING_DEPOSITS_PER_EPOCH][48]u8 = undefined;
    var added_exited: [preset.MAX_PENDING_DEPOSITS_PER_EPOCH]bool = undefined;
    var added_count: usize = 0;
    while (next_deposit_index < @min(pending_deposits_len, preset.MAX_PENDING_DEPOSITS_PER_EPOCH)) {
        const deposit = try pending_deposits_it.nextValue();
        if (eth1_bridge_pending and deposit.slot > GENESIS_SLOT) break;
        // Check if deposit has been finalized, otherwise, stop processing.
        if (deposit.slot > finalized_slot) break;

        // Read validator state
        var is_validator_exited = false;
        var is_validator_withdrawn = false;
        const cache_key = depositCacheKey(fork, &deposit.pubkey);
        const validator_index = epoch_cache.pubkey_cache.get(io, cache_key);
        // Whether applying this deposit adds its validator.
        var adds_validator = false;

        if (try isValidatorKnown(fork, state, validator_index)) {
            var validators = try state.validators();
            var validator = try validators.getReadonly(validator_index.?);
            is_validator_exited = try validator.get("exit_epoch") < c.FAR_FUTURE_EPOCH;
            is_validator_withdrawn = try validator.get("withdrawable_epoch") < next_epoch;
        } else if (comptime fork == .pq) {
            // A deposit with BLS withdrawal credentials adds no validator.
            adds_validator = deposit.withdrawal_credentials[0] != c.BLS_WITHDRAWAL_PREFIX;
            for (added_keys[0..added_count], added_exited[0..added_count]) |added_key, exited| {
                if (std.mem.eql(u8, &added_key, &cache_key)) {
                    adds_validator = false;
                    // Its withdrawable epoch is the delay after this epoch, so it is not withdrawn.
                    is_validator_exited = exited;
                    break;
                }
            }
        }

        if (is_validator_withdrawn) {
            // Deposited balance will never become active. Increase balance but do not consume churn
            deposits_to_apply[deposits_to_apply_count] = deposit;
            deposits_to_apply_count += 1;
        } else if (is_validator_exited) {
            // Validator is exiting, postpone the deposit until after withdrawable epoch
            try deposits_to_postpone.append(allocator, deposit);
        } else {
            // Check if deposit fits in the churn, otherwise, do no more deposit processing in this epoch.
            is_churn_limit_reached = processed_amount + deposit.amount > available_for_processing;
            if (is_churn_limit_reached) {
                break;
            }
            // Consume churn and apply deposit.
            processed_amount += deposit.amount;
            deposits_to_apply[deposits_to_apply_count] = deposit;
            deposits_to_apply_count += 1;
            if (adds_validator) {
                added_keys[added_count] = cache_key;
                added_exited[added_count] = pq.isLegacyPubkey(&deposit.pubkey);
                added_count += 1;
            }
        }

        // Regardless of how the deposit was handled, we move on in the queue.
        next_deposit_index += 1;
    }

    var signature_valid: [preset.MAX_PENDING_DEPOSITS_PER_EPOCH]?bool = @splat(null);
    const to_apply = deposits_to_apply[0..deposits_to_apply_count];
    const to_apply_signature_valid = signature_valid[0..deposits_to_apply_count];
    try checkNewValidatorSignatures(
        fork,
        io,
        config,
        epoch_cache,
        state,
        to_apply,
        to_apply_signature_valid,
    );

    for (to_apply, to_apply_signature_valid) |deposit, deposit_signature_valid| {
        try applyPendingDeposit(
            fork,
            io,
            epoch_cache,
            state,
            deposit,
            deposit_signature_valid,
            cache,
            diag,
        );
    }

    if (next_deposit_index > 0) {
        const new_pending_deposits = try pending_deposits.sliceFrom(next_deposit_index);
        try state.setPendingDeposits(new_pending_deposits);
        pending_deposits = new_pending_deposits;
    }

    for (deposits_to_postpone.items) |deposit| {
        try pending_deposits.pushValue(&deposit);
    }

    // Accumulate churn only if the churn limit has been hit.
    try state.setDepositBalanceToConsume(if (is_churn_limit_reached)
        available_for_processing - processed_amount
    else
        0);
}

/// The pubkey cache's key for the validator a deposit names.
fn depositCacheKey(comptime fork: ForkSeq, pubkey: *const [48]u8) [48]u8 {
    if (comptime fork != .pq) return pubkey.*;
    return pq.requestPubkey(&pq.computeDepositPubkey(pubkey));
}

/// Records the compounding flag when this flow adds a validator.
/// `signature_valid` is the deposit's result from `checkNewValidatorSignatures`.
fn applyPendingDeposit(
    comptime fork: ForkSeq,
    io: std.Io,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    deposit: PendingDeposit,
    signature_valid: ?bool,
    cache: *EpochTransitionCache,
    diag: ?*Diagnostics,
) !void {
    const validator_index = epoch_cache.pubkey_cache.get(io, depositCacheKey(fork, &deposit.pubkey));
    const pubkey = &deposit.pubkey;

    const withdrawal_credentials = &deposit.withdrawal_credentials;
    const amount = deposit.amount;
    const is_validator_known = try isValidatorKnown(fork, state, validator_index);

    if (comptime fork == .pq) {
        if (is_validator_known) {
            // Anyone can deposit for the key derived from a BLS public key, so a legacy deposit
            // tops up only a validator with its withdrawal credentials and is discarded otherwise.
            if (pq.isLegacyPubkey(pubkey)) {
                var validators = try state.validators();
                var validator = try validators.getReadonly(validator_index.?);
                const validator_credentials = try validator.getFieldRoot("withdrawal_credentials");
                if (!std.mem.eql(u8, withdrawal_credentials, validator_credentials)) return;
            }
            try increaseBalance(fork, state, validator_index.?, amount);
            if (cache.balances) |*balances| balances.items[validator_index.?] += amount;
            return;
        }
        // Do not create validators with BLS withdrawal credentials, the deposit is skipped without a refund.
        if (withdrawal_credentials[0] == c.BLS_WITHDRAWAL_PREFIX) return;
        const new_index = try addXmssValidatorToRegistry(
            fork,
            io,
            epoch_cache,
            state,
            &pq.computeDepositPubkey(pubkey),
            &pq.computeDepositVrfRoot(pubkey, &deposit.signature),
            withdrawal_credentials,
            amount,
        );
        cache.appendCompoundingValidatorFlag(hasCompoundingWithdrawalCredential(withdrawal_credentials));
        if (cache.balances) |*balances| balances.appendAssumeCapacity(amount);
        if (pq.isLegacyPubkey(pubkey)) {
            // No signature verifies against a legacy deposit's key: exit its validator at once.
            var validators = try state.validators();
            var validator = try validators.get(new_index);
            try validator.set("exit_epoch", epoch_cache.epoch);
            try validator.set("withdrawable_epoch", epoch_cache.epoch + epoch_cache.config.chain.MIN_VALIDATOR_WITHDRAWABILITY_DELAY);
        }
        return;
    }

    if (!is_validator_known) {
        if (comptime fork.gte(.heze)) {
            if (withdrawal_credentials[0] == c.BLS_WITHDRAWAL_PREFIX) return;
        }
        // Validators are only ever added, so an unknown pubkey now was unknown at the start too.
        if (signature_valid orelse return error.MissingDepositSignatureCheck) {
            try addValidatorToRegistry(fork, io, epoch_cache, state, pubkey, withdrawal_credentials, amount, diag);
            cache.appendCompoundingValidatorFlag(hasCompoundingWithdrawalCredential(withdrawal_credentials));
            // set balance, so that the next deposit of same pubkey will increase the balance correctly
            // this is to fix the double deposit issue found in mekong
            // see https://github.com/ChainSafe/lodestar/pull/7255
            if (cache.balances) |*balances| {
                balances.appendAssumeCapacity(amount);
            }
        } else {
            // invalid deposit signature, ignore the deposit
            // TODO may be a useful metric to track
        }
    } else {
        if (validator_index) |val_idx| {
            // Increase balance
            try increaseBalance(fork, state, val_idx, amount);
            if (cache.balances) |*balances| {
                balances.items[val_idx] += amount;
            }
        } else {
            // should not happen since we checked in isValidatorKnown() above
            try Diagnostics.fail(diag, error.UnexpectedNullValidatorIndex, "pubkey=0x{x} deposit_slot={d}", .{ pubkey, deposit.slot });
        }
    }
}

const SignatureChecks = struct {
    config: *const BeaconConfig,
    deposits: []const PendingDeposit,
    valid: []?bool,

    // Runs on several threads at once and writes only `valid[index]`.
    fn check(checks: *const SignatureChecks, index: usize) void {
        const deposit = &checks.deposits[index];
        // Verify the deposit signature (proof of possession) which is not checked by the deposit contract
        checks.valid[index] = if (validateDepositSignature(
            checks.config,
            &deposit.pubkey,
            &deposit.withdrawal_credentials,
            deposit.amount,
            deposit.signature,
        )) true else |_| false;
    }
};

/// Checks, concurrently on `io`, the signature of every deposit whose pubkey is not yet a
/// validator, so applying them does not verify one BLS signature at a time. Each result goes
/// to the same index of `valid`; the others stay null.
fn checkNewValidatorSignatures(
    comptime fork: ForkSeq,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    deposits: []const PendingDeposit,
    valid: []?bool,
) !void {
    std.debug.assert(deposits.len == valid.len);
    std.debug.assert(deposits.len <= preset.MAX_PENDING_DEPOSITS_PER_EPOCH);
    // A pq deposit carries no signature.
    if (comptime fork == .pq) return;
    const checks: SignatureChecks = .{ .config = config, .deposits = deposits, .valid = valid };

    var to_check: [preset.MAX_PENDING_DEPOSITS_PER_EPOCH]usize = undefined;
    var to_check_count: usize = 0;
    for (deposits, 0..) |deposit, index| {
        const validator_index = epoch_cache.pubkey_cache.get(io, deposit.pubkey);
        if (try isValidatorKnown(fork, state, validator_index)) continue;
        to_check[to_check_count] = index;
        to_check_count += 1;
    }
    if (to_check_count == 0) return;

    // Tasks use `checks` and the caller's arrays, so none may outlive this call.
    var group: std.Io.Group = .init;
    defer group.cancel(io);

    for (to_check[1..to_check_count]) |index| {
        group.async(io, SignatureChecks.check, .{ &checks, index });
    }
    // The calling thread checks one deposit itself rather than wait idle, so a single check
    // never pays for a task.
    checks.check(to_check[0]);
    try group.await(io);
}

test {
    _ = @import("process_pending_deposits_test.zig");
}
