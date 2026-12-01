const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const std = @import("std");
const bls = @import("bls");
const time = @import("time");
const ct = @import("consensus_types");
const CachedBeaconState = @import("../cache/state_cache.zig").CachedBeaconState;
const cache_module = @import("../cache/builder_deposit_signature_cache.zig");
const deposit_module = @import("../block/process_deposit.zig");
const isBuilderWithdrawalCredential = @import("gloas.zig").isBuilderWithdrawalCredential;
const isValidatorKnown = @import("electra.zig").isValidatorKnown;
const PubkeyHashContext = @import("../cache/pubkey_cache.zig").PubkeyHashContext;

pub const max_scanned_deposits_per_call = 100_000;
const batch_size = deposit_module.deposit_signature_batch_size;

pub const PreVerifyBuilderDepositsResult = struct {
    valid_builder_signatures_count: usize = 0,
    invalid_builder_signatures_count: usize = 0,
    valid_validator_signatures_count: usize = 0,
    invalid_validator_signatures_count: usize = 0,
    scanned_pending_deposits: usize = 0,
    total_cached_deposits: usize = 0,
    total_builder_pubkeys: usize = 0,
    pending_deposits_count: usize = 0,
};

/// Called on committed Fulu head states during the scheduler's pre-Gloas window.
/// Both scanning and BLS share one deadline, checked every batch. Validator deposits are
/// checked only once their pubkey has appeared on a builder deposit, so those preceding it
/// in the queue are picked up on a later pass.
/// A valid deposit can suppress only later entries in this scan, never earlier entries
/// or entries in another state. A cache miss still falls back to verification at the fork.
pub fn preVerifyBuilderDepositsPreGloas(
    io: std.Io,
    pool: *bls.ThreadPool,
    state: *CachedBeaconState,
    max_deposits: usize,
    max_duration_ms: u64,
    diag: ?*Diagnostics,
) !PreVerifyBuilderDepositsResult {
    if (diag) |d| d.* = .{};
    errdefer |err| Diagnostics.fallback(
        diag,
        err,
        "operation=pre_verify_builder_deposits fork={s} max_deposits={d}",
        .{ @tagName(state.state.forkSeq()), max_deposits },
    );
    if (state.state.forkSeq() != .fulu) try Diagnostics.fail(diag, error.ExpectedFuluState, "expected=fulu actual={s}", .{@tagName(state.state.forkSeq())});
    const started = time.start(io);
    const cache_rc = state.epoch_cache.builder_deposit_signature_cache;
    const cache = &cache_rc.instance;
    const allocator = cache_rc.allocator;
    var pending = try state.state.castToFork(.fulu).pendingDeposits();
    const len = try pending.length();
    var result: PreVerifyBuilderDepositsResult = .{ .pending_deposits_count = len };
    const verification_limit = @min(max_deposits, cache_module.max_deposits_per_call);
    const scan_limit = @min(len, max_scanned_deposits_per_call);
    // Unlike the NodeJS scanner, which rescans from 0 each tick so a forked head state's
    // different pendingDeposits gets full coverage, the scan resumes from the persisted cursor
    // because each scanned element here decodes a value and runs a validator-known lookup.
    // The cursor stays correct when the list changes (fork, epoch compaction, appends): the
    // cache is keyed by deposit root, not list position, and the cursor wraps to 0 at the list
    // end, so entries shifted before the cursor are pre-verified at most one wrap cycle late.
    // The fork transition verifies on cache miss, so this timing difference costs CPU only,
    // never correctness.
    const start_cursor = if (cache.scan_cursor < len) cache.scan_cursor else 0;
    cache.scan_cursor = start_cursor;
    errdefer cache.scan_cursor = start_cursor;
    var iterator = pending.iteratorReadonly(start_cursor);
    var verified: usize = 0;
    var batch_verify = true;
    var resolved: ResolvedPubkeys = .empty;
    defer resolved.deinit(allocator);

    while (result.scanned_pending_deposits < scan_limit and
        verified < verification_limit and
        cache.validity.count() < cache.capacity)
    {
        var deposits: [batch_size]ct.electra.PendingDeposit.Type = undefined;
        var deposit_roots: [batch_size][32]u8 = undefined;
        var count: usize = 0;
        const scan_count = @min(batch_size, scan_limit - result.scanned_pending_deposits);
        const batch_limit = @min(verification_limit - verified, cache.capacity - cache.validity.count());
        for (0..scan_count) |_| {
            if (count == batch_limit) break;
            const item = try iterator.nextValueWithRoot();
            const deposit = item.value;
            result.scanned_pending_deposits += 1;
            cache.scan_cursor += 1;
            const is_builder = isBuilderWithdrawalCredential(&deposit.withdrawal_credentials);
            if (is_builder) {
                try cache.addBuilderPubkey(allocator, deposit.pubkey);
            }
            const resolved_by = resolved.getContext(deposit.pubkey, cache.hash_context);
            // The fork checks every builder deposit until one registers a builder for its pubkey,
            // whether or not a validator holds the key. It walks same-pubkey validator deposits only
            // for an unknown validator, and stops at the first valid one.
            const needs_check = if (is_builder)
                resolved_by != .builder
            else
                cache.isBuilderPubkey(deposit.pubkey) and resolved_by == null and
                    !try isValidatorKnown(
                        .fulu,
                        state.state.castToFork(.fulu),
                        state.epoch_cache.pubkey_cache.get(io, deposit.pubkey),
                    );
            if (needs_check) {
                if (cache.get(item.root)) |valid| {
                    if (valid) try markResolved(allocator, &resolved, cache, deposit.pubkey, is_builder);
                }
                // otherwise, put it in queue for verification
                else {
                    deposits[count] = deposit;
                    deposit_roots[count] = item.root;
                    count += 1;
                }
            }
            if (cache.scan_cursor == len) break;
        }
        if (count > 0) {
            var results: [batch_size]bool = undefined;
            try deposit_module.verifyDepositSignatures(io, pool, state.config, deposits[0..count], results[0..count], batch_verify);
            // Avoid repeating pairings in an invalid flood; resume batching after an all-valid chunk.
            batch_verify = std.mem.allEqual(bool, results[0..count], true);
            for (deposits[0..count], deposit_roots[0..count], results[0..count]) |*deposit, deposit_root, valid| {
                try cache.put(allocator, deposit_root, valid);
                const is_builder = isBuilderWithdrawalCredential(&deposit.withdrawal_credentials);
                if (valid) {
                    try markResolved(allocator, &resolved, cache, deposit.pubkey, is_builder);
                    if (is_builder)
                        result.valid_builder_signatures_count += 1
                    else
                        result.valid_validator_signatures_count += 1;
                } else {
                    if (is_builder)
                        result.invalid_builder_signatures_count += 1
                    else
                        result.invalid_validator_signatures_count += 1;
                }
            }
            verified += count;
        }
        if (cache.scan_cursor == len) {
            cache.scan_cursor = 0;
            iterator = pending.iteratorReadonly(0);
            resolved.clearRetainingCapacity();
        }
        if (time.since(io, started).toMilliseconds() >= max_duration_ms) break;
    }
    result.total_cached_deposits = cache.validity.count();
    result.total_builder_pubkeys = cache.builder_pubkeys.count();
    return result;
}

/// Valid deposits seen for a pubkey in the current scan, builder taking precedence. A valid validator
/// deposit settles the fork's validator walk but not later builder deposits, which the fork
/// still checks. A valid builder deposit registers the builder, so the fork checks nothing
/// after it for that pubkey.
const ResolvedBy = enum { validator, builder };
const ResolvedPubkeys = std.array_hash_map.Custom([48]u8, ResolvedBy, PubkeyHashContext, true);

fn markResolved(
    allocator: std.mem.Allocator,
    resolved: *ResolvedPubkeys,
    cache: *const cache_module.BuilderDepositSignatureCache,
    pubkey: [48]u8,
    is_builder: bool,
) !void {
    const kind: ResolvedBy = if (is_builder) .builder else .validator;
    if (resolved.getPtrContext(pubkey, cache.hash_context)) |existing| {
        if (kind == .builder) existing.* = .builder;
        return;
    }
    if (resolved.count() < cache_module.max_deposits_per_call)
        try resolved.putContext(allocator, pubkey, kind, cache.hash_context);
}

test {
    _ = @import("pre_verify_builder_deposits_test.zig");
}
