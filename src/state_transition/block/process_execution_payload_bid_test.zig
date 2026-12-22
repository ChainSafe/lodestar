const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const Node = @import("persistent_merkle_tree").Node;
const ct = @import("consensus_types");
const c = @import("constants");
const preset = @import("preset").preset;
const config_module = @import("config");
const AnyBeaconState = @import("fork_types").AnyBeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const PubkeyCache = @import("../cache/pubkey_cache.zig").PubkeyCache;
const xmss = @import("xmss");
const processExecutionPayloadBid = @import("process_execution_payload_bid.zig").processExecutionPayloadBid;
const getExecutionPayloadBidSigningRoot = @import("../signature_sets/execution_payload_bid.zig").getExecutionPayloadBidSigningRoot;
const pq = @import("../utils/pq.zig");

test "Gloas builder bid signature is checked only when verify_signature is set" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 350_000 });
    defer pool.deinit();
    var any_state = try AnyBeaconState.fromValue(allocator, &pool, .gloas, &ct.gloas.BeaconState.default_value);
    defer any_state.deinit();
    const state = any_state.castToFork(.gloas);
    const slot = 3 * preset.SLOTS_PER_EPOCH;
    try state.setSlot(slot);
    var checkpoint = try state.inner.get("finalized_checkpoint");
    try checkpoint.set("epoch", 2);
    var builders = try state.inner.get("builders");
    var builder = ct.gloas.Builder.default_value;
    builder.pubkey = @splat(1);
    builder.balance = preset.MIN_DEPOSIT_AMOUNT;
    builder.withdrawable_epoch = c.FAR_FUTURE_EPOCH;
    try builders.pushValue(&builder);
    const active_config = if (@import("preset").active_preset == .mainnet) config_module.mainnet.chain_config else config_module.minimal.chain_config;
    var config = config_module.BeaconConfig.init(active_config, c.ZERO_HASH);
    var pubkeys = PubkeyCache.init(allocator, std.testing.io);
    defer pubkeys.deinit();
    const cache = try EpochCache.createFromState(allocator, std.testing.io, &any_state, .{ .config = &config, .pubkey_cache = &pubkeys }, .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = true });
    defer cache.deinit();

    var signed_bid = ct.gloas.SignedExecutionPayloadBid.default_value;
    signed_bid.message.slot = slot;
    signed_bid.message.builder_index = 0;
    signed_bid.message.block_hash = @splat(3);
    signed_bid.signature = @splat(4);

    var diag: Diagnostics = .{};
    try std.testing.expectError(error.InvalidBidSignature, processExecutionPayloadBid(.gloas, &config, cache, state, &signed_bid, true, &diag));
    var buffer: [128]u8 = undefined;
    try std.testing.expectEqualStrings(
        std.fmt.comptimePrint("InvalidBidSignature builder_index=0 slot={d}", .{3 * preset.SLOTS_PER_EPOCH}),
        try std.fmt.bufPrint(&buffer, "{f}", .{&diag.detail.?}),
    );

    try processExecutionPayloadBid(.gloas, &config, cache, state, &signed_bid, false, null);
    var latest_bid = try state.inner.getReadonly("latest_execution_payload_bid");
    try std.testing.expectEqualSlices(u8, &signed_bid.message.block_hash, try latest_bid.getFieldRoot("block_hash"));
}

test "Izar builder bid signature is checked with the builder's leanXMSS key" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 350_000 });
    defer pool.deinit();
    var any_state = try AnyBeaconState.fromValue(allocator, &pool, .izar, &ct.izar.BeaconState.default_value);
    defer any_state.deinit();
    const state = any_state.castToFork(.izar);
    const slot = 3 * preset.SLOTS_PER_EPOCH;
    try state.setSlot(slot);
    var checkpoint = try state.inner.get("finalized_checkpoint");
    try checkpoint.set("epoch", 2);
    var sets = try state.inner.get("attesting_sets");
    for (2..2 + preset.ATTESTING_SET_EPOCHS) |epoch| {
        const set: ct.izar.AttestingSet.Type = .{ .epoch = epoch, .core = .empty, .orbit = .empty, .orbit_candidate_count = 0 };
        try sets.setValue(epoch % preset.ATTESTING_SET_EPOCHS, &set);
    }

    var seed: xmss.Seed = @splat(7);
    var key = try xmss.SecretKey.generatePruned(&seed, 0, 0);
    defer key.deinit();
    var builders = try state.inner.get("builders");
    var builder = ct.izar.Builder.default_value;
    builder.pubkey = key.publicKey();
    builder.balance = preset.MIN_DEPOSIT_AMOUNT;
    builder.withdrawable_epoch = c.FAR_FUTURE_EPOCH;
    try builders.pushValue(&builder);
    const active_config = if (@import("preset").active_preset == .mainnet) config_module.mainnet.chain_config else config_module.minimal.chain_config;
    var config = config_module.BeaconConfig.init(active_config, c.ZERO_HASH);
    var pubkeys = PubkeyCache.init(allocator, std.testing.io);
    defer pubkeys.deinit();
    const cache = try EpochCache.createFromState(allocator, std.testing.io, &any_state, .{ .config = &config, .pubkey_cache = &pubkeys }, .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = true });
    defer cache.deinit();

    var signed_bid = ct.izar.SignedExecutionPayloadBid.default_value;
    signed_bid.message.slot = slot;
    signed_bid.message.builder_index = 0;
    signed_bid.message.block_hash = @splat(3);
    const signing_root = try getExecutionPayloadBidSigningRoot(.izar, &config, &signed_bid.message);
    signed_bid.signature = try key.sign(&pq.xmssMessage(&signing_root), 0);

    var tampered = signed_bid;
    tampered.message.block_hash = @splat(4);
    var diag: Diagnostics = .{};
    try std.testing.expectError(error.InvalidBidSignature, processExecutionPayloadBid(.izar, &config, cache, state, &tampered, true, &diag));

    try processExecutionPayloadBid(.izar, &config, cache, state, &signed_bid, true, null);
    var latest_bid = try state.inner.getReadonly("latest_execution_payload_bid");
    try std.testing.expectEqualSlices(u8, &signed_bid.message.block_hash, try latest_bid.getFieldRoot("block_hash"));
}
