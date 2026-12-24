const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const std = @import("std");
const BoundedArray = @import("bounded_array").BoundedArray;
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
const getEffectiveBalanceLimit = @import("../utils/validator.zig").getEffectiveBalanceLimit;
const increaseBalance = @import("../utils/balance.zig").increaseBalance;
const computeStartSlotAtEpoch = @import("../utils/epoch.zig").computeStartSlotAtEpoch;
const izar = @import("../utils/izar.zig");
const addIzarValidatorToRegistry = @import("../block/process_deposit.zig").addIzarValidatorToRegistry;
const ForkTypes = @import("fork_types").ForkTypes;
const PendingDeposit = types.electra.PendingDeposit.Type;
const c = @import("constants");
const GENESIS_SLOT = c.GENESIS_SLOT;
const getActivationBalanceChurnLimit = @import("../utils/validator.zig").getActivationBalanceChurnLimit;

/// Records effective balance limits for validators added during this flow.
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
    // withdrawn, which consumes churn just like the unknown pubkey it was. The exception is an Izar
    // deposit for a BLS public key: the validator it adds is already exited, and it adds one only
    // with a valid signature, so the walk checks that signature when a later deposit names the
    // same validator.
    var deposits_to_apply: BoundedArray(PendingDeposit, preset.MAX_PENDING_DEPOSITS_PER_EPOCH) = .{};
    var signature_valid: [preset.MAX_PENDING_DEPOSITS_PER_EPOCH]?bool = @splat(null);
    while (next_deposit_index < @min(pending_deposits_len, preset.MAX_PENDING_DEPOSITS_PER_EPOCH)) {
        const deposit = (try pending_deposits_it.nextValue()).?;
        if (eth1_bridge_pending and deposit.slot > GENESIS_SLOT) break;
        // Check if deposit has been finalized, otherwise, stop processing.
        if (deposit.slot > finalized_slot) break;

        // Read validator state
        var is_validator_exited = false;
        var is_validator_withdrawn = false;
        if (try findDepositValidatorIndex(fork, io, epoch_cache, state, &deposit)) |validator_index| {
            var validators = try state.validators();
            var validator = try validators.getReadonly(validator_index);
            is_validator_exited = try validator.get("exit_epoch") < c.FAR_FUTURE_EPOCH;
            is_validator_withdrawn = try validator.get("withdrawable_epoch") < next_epoch;
        } else if (comptime fork.gte(.izar)) {
            // The first deposit of this walk that adds the validator decides: it is added exited if that deposit
            // names a BLS public key, whichever way this deposit names it
            const pubkey = izar.computeDepositPubkey(&deposit.pubkey);
            const applied = deposits_to_apply.constSlice();
            is_validator_exited = for (applied, signature_valid[0..applied.len]) |*other, *other_signature_valid| {
                if (other.withdrawal_credentials[0] == c.BLS_WITHDRAWAL_PREFIX) continue;
                const other_pubkey = izar.computeDepositPubkey(&other.pubkey);
                if (!std.mem.eql(u8, &other_pubkey, &pubkey)) continue;
                if (!izar.isLegacyPubkey(&other.pubkey)) break false;
                if (other_signature_valid.* == null) other_signature_valid.* = isValidDepositSignature(config, other);
                if (other_signature_valid.*.?) break true;
            } else false;
        }

        if (is_validator_withdrawn) {
            // Deposited balance will never become active. Increase balance but do not consume churn
            deposits_to_apply.appendAssumeCapacity(deposit);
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
            deposits_to_apply.appendAssumeCapacity(deposit);
        }

        // Regardless of how the deposit was handled, we move on in the queue.
        next_deposit_index += 1;
    }

    const to_apply = deposits_to_apply.constSlice();
    const to_apply_signature_valid = signature_valid[0..to_apply.len];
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
            config,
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

/// Records the effective balance limit when this flow adds a validator.
/// `signature_valid` is the deposit's result from `checkNewValidatorSignatures`.
fn applyPendingDeposit(
    comptime fork: ForkSeq,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    deposit: PendingDeposit,
    signature_valid: ?bool,
    cache: *EpochTransitionCache,
    diag: ?*Diagnostics,
) !void {
    const validator_index = try findDepositValidatorIndex(fork, io, epoch_cache, state, &deposit);
    const pubkey = &deposit.pubkey;

    const withdrawal_credentials = &deposit.withdrawal_credentials;
    const amount = deposit.amount;
    const is_validator_known = try isValidatorKnown(fork, state, validator_index);

    if (!is_validator_known) {
        if (comptime fork.gte(.heze)) {
            if (withdrawal_credentials[0] == c.BLS_WITHDRAWAL_PREFIX) return;
        }
        const is_signed = if (comptime fork.gte(.izar)) izar.isLegacyPubkey(pubkey) else true;
        // Validators are only ever added, so an unknown pubkey now was unknown at the start too.
        if (!is_signed or (signature_valid orelse return error.MissingDepositSignatureCheck)) {
            if (comptime fork.gte(.izar)) {
                try addIzarValidatorToRegistry(io, config, epoch_cache, state, &deposit);
            } else {
                try addValidatorToRegistry(fork, io, epoch_cache, state, pubkey, withdrawal_credentials, amount, diag);
            }
            var validators = try state.validators();
            var added: ForkTypes(fork).Validator.Type = undefined;
            try validators.getValue((try validators.length()) - 1, &added);
            cache.appendEffectiveBalanceLimit(getEffectiveBalanceLimit(fork, &added));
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

fn findDepositValidatorIndex(
    comptime fork: ForkSeq,
    io: std.Io,
    epoch_cache: *const EpochCache,
    state: *BeaconState(fork),
    deposit: *const PendingDeposit,
) !?types.primitive.ValidatorIndex.Type {
    if (comptime fork.lt(.izar)) return izar.findValidatorIndex(fork, io, epoch_cache, state, &deposit.pubkey);
    const pubkey = izar.computeDepositPubkey(&deposit.pubkey);
    return izar.findXmssValidatorIndex(io, epoch_cache, state, &pubkey);
}

fn isValidDepositSignature(config: *const BeaconConfig, deposit: *const PendingDeposit) bool {
    // Verify the deposit signature (proof of possession) which is not checked by the deposit contract
    validateDepositSignature(
        config,
        &deposit.pubkey,
        &deposit.withdrawal_credentials,
        deposit.amount,
        deposit.signature,
    ) catch return false;
    return true;
}

const SignatureChecks = struct {
    config: *const BeaconConfig,
    deposits: []const PendingDeposit,
    valid: []?bool,

    // Runs on several threads at once and writes only `valid[index]`.
    fn check(checks: *const SignatureChecks, index: usize) void {
        checks.valid[index] = isValidDepositSignature(checks.config, &checks.deposits[index]);
    }
};

/// Checks, concurrently on `io`, the signature of every deposit whose pubkey is not yet a
/// validator and that has no result yet, so applying them does not verify one BLS signature at a
/// time. Each result goes to the same index of `valid`; the others are left as they are.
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
    const checks: SignatureChecks = .{ .config = config, .deposits = deposits, .valid = valid };

    var to_check: BoundedArray(usize, preset.MAX_PENDING_DEPOSITS_PER_EPOCH) = .{};
    for (deposits, valid, 0..) |*deposit, deposit_valid, index| {
        if (deposit_valid != null) continue;
        if (comptime fork.gte(.izar)) {
            // Deposits that name an XMSS public key carry no signature, and those with BLS withdrawal
            // credentials add no validator
            if (!izar.isLegacyPubkey(&deposit.pubkey) or deposit.withdrawal_credentials[0] == c.BLS_WITHDRAWAL_PREFIX) continue;
        }
        const validator_index = try findDepositValidatorIndex(fork, io, epoch_cache, state, deposit);
        if (try isValidatorKnown(fork, state, validator_index)) continue;
        to_check.appendAssumeCapacity(index);
    }
    if (to_check.empty()) return;

    // Tasks use `checks` and the caller's arrays, so none may outlive this call.
    var group: std.Io.Group = .init;
    defer group.cancel(io);

    for (to_check.constSlice()[1..]) |index| {
        group.async(io, SignatureChecks.check, .{ &checks, index });
    }
    // The calling thread checks one deposit itself rather than wait idle, so a single check
    // never pays for a task.
    checks.check(to_check.constSlice()[0]);
    try group.await(io);
}

test {
    _ = @import("process_pending_deposits_test.zig");
}
