//! Tests for `process_builder_deposit_request.zig`.

const std = @import("std");
const Node = @import("persistent_merkle_tree").Node;
const ct = @import("consensus_types");
const c = @import("constants");
const config_module = @import("config");
const AnyBeaconState = @import("fork_types").AnyBeaconState;
const pq = @import("../utils/pq.zig");
const processBuilderDepositRequest = @import("process_builder_deposit_request.zig").processBuilderDepositRequest;

const amount = 1_000_000_000;

fn builderDepositRequest(pubkey: [48]u8, execution_address: u8) ct.pq.BuilderDepositRequest.Type {
    var request = ct.pq.BuilderDepositRequest.default_value;
    request.pubkey = pubkey;
    request.withdrawal_credentials[0] = c.BUILDER_WITHDRAWAL_PREFIX;
    @memset(request.withdrawal_credentials[12..32], execution_address);
    request.amount = amount;
    return request;
}

/// A regular deposit registers a builder for the key derived from a BLS public key at
/// `builder_address`, then a legacy deposit for that BLS public key names `legacy_address`.
/// Returns the builder's balance.
fn legacyTopUpBalance(builder_address: u8, legacy_address: u8) !u64 {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 400_000 });
    defer pool.deinit();
    var any_state = try AnyBeaconState.fromValue(allocator, &pool, .pq, &ct.pq.BeaconState.default_value);
    defer any_state.deinit();
    const state = any_state.castToFork(.pq);
    const active_config = if (@import("preset").active_preset == .mainnet) config_module.mainnet.chain_config else config_module.minimal.chain_config;
    const config = config_module.BeaconConfig.init(active_config, c.ZERO_HASH);

    // Its first 16 bytes are not zero, so a deposit for it is a legacy one.
    const bls_pubkey: [48]u8 = @splat(0xaa);
    const regular = builderDepositRequest(pq.requestPubkey(&pq.computeDepositPubkey(&bls_pubkey)), builder_address);
    try processBuilderDepositRequest(.pq, allocator, &config, state, &regular);
    const legacy = builderDepositRequest(bls_pubkey, legacy_address);
    try processBuilderDepositRequest(.pq, allocator, &config, state, &legacy);

    var builders = try state.inner.get("builders");
    try std.testing.expectEqual(1, try builders.length());
    var builder: ct.pq.Builder.Type = undefined;
    try builders.getValue(allocator, 0, &builder);
    return builder.balance;
}

test "a legacy deposit does not top up a builder with another execution address" {
    try std.testing.expectEqual(amount, try legacyTopUpBalance(0x77, 0x11));
}

test "a legacy deposit tops up a builder with the same execution address" {
    try std.testing.expectEqual(2 * amount, try legacyTopUpBalance(0x11, 0x11));
}
