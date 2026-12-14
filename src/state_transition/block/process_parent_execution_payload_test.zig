const std = @import("std");
const Node = @import("persistent_merkle_tree").Node;
const ct = @import("consensus_types");
const c = @import("constants");
const preset = @import("preset").preset;
const config_module = @import("config");
const AnyBeaconState = @import("fork_types").AnyBeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const PubkeyCache = @import("../cache/pubkey_cache.zig").PubkeyCache;
const PqRegistrationPositionsCache = @import("../cache/pq_registration_cache.zig").PqRegistrationPositionsCache;
const applyParentExecutionPayload = @import("process_parent_execution_payload.zig").applyParentExecutionPayload;
const BeaconBlock = @import("fork_types").BeaconBlock;
const processParentExecutionPayload = @import("process_parent_execution_payload.zig").processParentExecutionPayload;
const initiateValidatorExit = @import("initiate_validator_exit.zig").initiateValidatorExit;
const initiateBuilderExit = @import("../utils/gloas.zig").initiateBuilderExit;
const bls = @import("bls");

test "Gloas settles a delayed parent payment before processing its builder exit" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 350_000 });
    defer pool.deinit();
    var any_state = try AnyBeaconState.fromValue(allocator, &pool, .gloas, &ct.gloas.BeaconState.default_value);
    defer any_state.deinit();
    const state = any_state.castToFork(.gloas);
    try state.setSlot(3 * preset.SLOTS_PER_EPOCH);
    var header = try state.latestBlockHeader();
    try header.set("slot", 1);
    var checkpoint = try state.inner.get("finalized_checkpoint");
    try checkpoint.set("epoch", 2);
    var builders = try state.inner.get("builders");
    var builder = ct.gloas.Builder.default_value;
    builder.pubkey = @splat(1);
    builder.execution_address = @splat(2);
    builder.balance = 100;
    builder.withdrawable_epoch = c.FAR_FUTURE_EPOCH;
    try builders.pushValue(&builder);
    var bid = ct.gloas.ExecutionPayloadBid.default_value;
    bid.slot = 1;
    bid.value = 17;
    bid.block_hash = @splat(3);
    try state.inner.setValue("latest_execution_payload_bid", &bid);
    const active_config = if (@import("preset").active_preset == .mainnet) config_module.mainnet.chain_config else config_module.minimal.chain_config;
    var config = config_module.BeaconConfig.init(active_config, c.ZERO_HASH);
    var pubkeys = PubkeyCache.init(allocator, std.testing.io);
    defer pubkeys.deinit();
    const cache = try EpochCache.createFromState(allocator, std.testing.io, &any_state, .{ .config = &config, .pubkey_cache = &pubkeys }, .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = true });
    defer cache.deinit();
    var pq_registration_positions: PqRegistrationPositionsCache = .{ .allocator = allocator };
    defer pq_registration_positions.deinit();
    var requests = ct.gloas.ExecutionRequests.default_value;
    defer ct.gloas.ExecutionRequests.value.deinit(allocator, &requests);
    try requests.builder_exits.append(allocator, .{ .pubkey = builder.pubkey, .source_address = builder.execution_address });
    try applyParentExecutionPayload(.gloas, allocator, std.testing.io, &config, cache, state, &pq_registration_positions, &requests, null);
    try builders.getValue(undefined, 0, &builder);
    try std.testing.expectEqual(c.FAR_FUTURE_EPOCH, builder.withdrawable_epoch);
    var pending = try state.inner.getReadonly("builder_pending_withdrawals");
    try std.testing.expectEqual(@as(usize, 1), try pending.length());
    var withdrawal: ct.gloas.BuilderPendingWithdrawal.Type = undefined;
    try pending.getValue(undefined, 0, &withdrawal);
    try std.testing.expectEqual(@as(u64, 17), withdrawal.amount);
    try std.testing.expectEqualSlices(u8, &bid.block_hash, try state.inner.getFieldRoot("latest_block_hash"));
}

fn makeWithdrawalCredentials(prefix: u8, address: [20]u8) [32]u8 {
    var creds: [32]u8 = @splat(0);
    creds[0] = prefix;
    @memcpy(creds[12..32], &address);
    return creds;
}

fn interopPubkey(index: u64) ![48]u8 {
    var seed: [32]u8 = @splat(0);
    std.mem.writeInt(u64, seed[0..8], index + 1, .little);
    const sk = try bls.SecretKey.keyGen(&seed, &.{});
    return sk.toPublicKey().compress();
}

test "Heze registers, overwrites, and removes validator and builder PQ registrations" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 350_000 });
    defer pool.deinit();

    var any_state = try AnyBeaconState.fromValue(allocator, &pool, .heze, &ct.heze.BeaconState.default_value);
    defer any_state.deinit();
    const state = any_state.castToFork(.heze);
    try state.setSlot(2 * preset.SLOTS_PER_EPOCH + 1);
    var header = try state.latestBlockHeader();
    try header.set("slot", 2 * preset.SLOTS_PER_EPOCH);

    const addr0: [20]u8 = @splat(0x11);
    const addr1: [20]u8 = @splat(0x22);
    const pk0 = try interopPubkey(0);
    const pk1 = try interopPubkey(1);

    var validators = try state.validators();
    var balances = try state.balances();
    var prev_participation = try state.previousEpochParticipation();
    var curr_participation = try state.currentEpochParticipation();
    var inactivity_scores = try state.inactivityScores();
    for ([_][48]u8{ pk0, pk1 }, [_][20]u8{ addr0, addr1 }, [_]u8{ c.COMPOUNDING_WITHDRAWAL_PREFIX, c.ETH1_ADDRESS_WITHDRAWAL_PREFIX }) |pk, addr, prefix| {
        var v = ct.phase0.Validator.default_value;
        v.pubkey = pk;
        v.withdrawal_credentials = makeWithdrawalCredentials(prefix, addr);
        v.effective_balance = 32_000_000_000;
        v.exit_epoch = c.FAR_FUTURE_EPOCH;
        v.withdrawable_epoch = c.FAR_FUTURE_EPOCH;
        try validators.pushValue(&v);
        try balances.push(32_000_000_000);
        try prev_participation.push(0);
        try curr_participation.push(0);
        try inactivity_scores.push(0);
    }

    var builders = try state.inner.get("builders");
    var b0 = ct.gloas.Builder.default_value;
    b0.pubkey = @splat(0xa0);
    b0.execution_address = @splat(0xb0);
    b0.balance = preset.MIN_DEPOSIT_AMOUNT;
    b0.withdrawable_epoch = c.FAR_FUTURE_EPOCH;
    var b1 = ct.gloas.Builder.default_value;
    b1.pubkey = @splat(0xa1);
    b1.execution_address = @splat(0xb1);
    b1.balance = preset.MIN_DEPOSIT_AMOUNT;
    b1.withdrawable_epoch = c.FAR_FUTURE_EPOCH;
    try builders.pushValue(&b0);
    try builders.pushValue(&b1);

    var bid = ct.gloas.ExecutionPayloadBid.default_value;
    bid.slot = 2 * preset.SLOTS_PER_EPOCH;
    bid.block_hash = @splat(0x05);
    try state.inner.setValue("latest_execution_payload_bid", &bid);

    const active_config = if (@import("preset").active_preset == .mainnet) config_module.mainnet.chain_config else config_module.minimal.chain_config;
    var chain_config = active_config;
    chain_config.HEZE_FORK_EPOCH = 0;
    var config = config_module.BeaconConfig.init(chain_config, c.ZERO_HASH);

    var pubkeys = PubkeyCache.init(allocator, std.testing.io);
    defer pubkeys.deinit();
    try pubkeys.append(std.testing.io, pk0, 0);
    try pubkeys.append(std.testing.io, pk1, 1);

    const cache = try EpochCache.createFromState(
        allocator,
        std.testing.io,
        &any_state,
        .{ .config = &config, .pubkey_cache = &pubkeys },
        .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = true },
    );
    defer cache.deinit();
    var pq_registration_positions: PqRegistrationPositionsCache = .{ .allocator = allocator };
    defer pq_registration_positions.deinit();

    const pq_a: [72]u8 = @splat(0xaa);
    const pq_b: [72]u8 = @splat(0xbb);
    var pq_a_same_prefix: [72]u8 = @splat(0xcc);
    @memcpy(pq_a_same_prefix[0..36], pq_a[0..36]);
    var pq_a_other_suffix: [72]u8 = @splat(0xee);
    @memcpy(pq_a_other_suffix[0..36], pq_a[0..36]);
    var pq_a_other_key_tail = pq_a;
    @memset(pq_a_other_key_tail[32..36], 0xdd);

    var requests = ct.heze.ExecutionRequests.default_value;
    defer ct.heze.ExecutionRequests.value.deinit(allocator, &requests);
    try requests.validator_pq_registrations.appendSlice(allocator, &.{
        .{ .source_address = addr0, .validator_pubkey = pk0, .pq_data = pq_a },
        .{ .source_address = addr1, .validator_pubkey = pk1, .pq_data = pq_a_same_prefix },
        .{ .source_address = addr0, .validator_pubkey = pk0, .pq_data = pq_b },
        .{ .source_address = addr1, .validator_pubkey = pk1, .pq_data = pq_a },
        .{ .source_address = addr1, .validator_pubkey = pk1, .pq_data = pq_a_other_suffix },
        // A public key that differs from validator 1's only in its last 4 bytes is not taken
        .{ .source_address = addr0, .validator_pubkey = pk0, .pq_data = pq_a_other_key_tail },
    });
    try requests.builder_pq_registrations.appendSlice(allocator, &.{
        .{ .source_address = b0.execution_address, .builder_pubkey = b0.pubkey, .pq_data = @splat(0x31) },
        .{ .source_address = b1.execution_address, .builder_pubkey = b1.pubkey, .pq_data = @splat(0x31) },
        .{ .source_address = b1.execution_address, .builder_pubkey = b1.pubkey, .pq_data = @splat(0x32) },
    });

    try applyParentExecutionPayload(.heze, allocator, std.testing.io, &config, cache, state, &pq_registration_positions, &requests, null);

    var val_regs = try state.inner.getReadonly("validator_pq_registrations");
    try std.testing.expectEqual(@as(usize, 2), try val_regs.length());
    var vr0: ct.heze.ValidatorPQRegistration.Type = undefined;
    var vr1: ct.heze.ValidatorPQRegistration.Type = undefined;
    try val_regs.getValue(undefined, 0, &vr0);
    try val_regs.getValue(undefined, 1, &vr1);
    try std.testing.expectEqual(@as(u64, 0), vr0.validator_index);
    try std.testing.expectEqualSlices(u8, &pq_a_other_key_tail, &vr0.pq_data);
    try std.testing.expectEqual(@as(u64, 1), vr1.validator_index);
    try std.testing.expectEqualSlices(u8, &pq_a_other_suffix, &vr1.pq_data);

    var bld_regs = try state.inner.getReadonly("builder_pq_registrations");
    try std.testing.expectEqual(@as(usize, 2), try bld_regs.length());

    // Exiting validator 0 and builder 0 removes their PQ registrations
    const v0 = try (try state.validators()).get(0);
    try initiateValidatorExit(.heze, &config, cache, state, &pq_registration_positions, v0, 0, null);
    var val_regs_after = try state.inner.getReadonly("validator_pq_registrations");
    try std.testing.expectEqual(@as(usize, 1), try val_regs_after.length());
    try val_regs_after.getValue(undefined, 0, &vr0);
    try std.testing.expectEqual(@as(u64, 1), vr0.validator_index);

    try initiateBuilderExit(.heze, &config, state, 0);
    var bld_regs_after = try state.inner.getReadonly("builder_pq_registrations");
    try std.testing.expectEqual(@as(usize, 1), try bld_regs_after.length());
    var br0: ct.heze.BuilderPQRegistration.Type = undefined;
    try bld_regs_after.getValue(undefined, 0, &br0);
    try std.testing.expectEqualSlices(u8, &b1.pubkey, &br0.builder_pubkey);
}

test "Heze verifies a pre-Heze full parent against gloas.ExecutionRequests" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 350_000 });
    defer pool.deinit();

    const heze_fork_epoch: u64 = 2;
    const parent_bid_slot = heze_fork_epoch * preset.SLOTS_PER_EPOCH - 1;
    var any_state = try AnyBeaconState.fromValue(allocator, &pool, .heze, &ct.heze.BeaconState.default_value);
    defer any_state.deinit();
    const state = any_state.castToFork(.heze);
    try state.setSlot(heze_fork_epoch * preset.SLOTS_PER_EPOCH);
    var header = try state.latestBlockHeader();
    try header.set("slot", parent_bid_slot);

    var gloas_root: [32]u8 = undefined;
    try ct.gloas.ExecutionRequests.value.hashTreeRoot(&ct.gloas.ExecutionRequests.default_value, &gloas_root);
    var bid = ct.gloas.ExecutionPayloadBid.default_value;
    bid.slot = parent_bid_slot;
    bid.block_hash = @splat(0x77);
    bid.execution_requests_root = gloas_root;
    try state.inner.setValue("latest_execution_payload_bid", &bid);

    const active_config = if (@import("preset").active_preset == .mainnet) config_module.mainnet.chain_config else config_module.minimal.chain_config;
    var chain_config = active_config;
    chain_config.HEZE_FORK_EPOCH = heze_fork_epoch;
    var config = config_module.BeaconConfig.init(chain_config, c.ZERO_HASH);

    var pubkeys = PubkeyCache.init(allocator, std.testing.io);
    defer pubkeys.deinit();
    const cache = try EpochCache.createFromState(
        allocator,
        std.testing.io,
        &any_state,
        .{ .config = &config, .pubkey_cache = &pubkeys },
        .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = true },
    );
    defer cache.deinit();
    var pq_registration_positions: PqRegistrationPositionsCache = .{ .allocator = allocator };
    defer pq_registration_positions.deinit();

    var block: BeaconBlock(.full, .heze) = .{ .inner = ct.heze.BeaconBlock.default_value };
    defer ct.heze.BeaconBlock.value.deinit(allocator, &block.inner);
    block.inner.slot = heze_fork_epoch * preset.SLOTS_PER_EPOCH;
    block.inner.body.signed_execution_payload_bid.message.parent_block_hash = bid.block_hash;

    // Rejects PQ requests on a pre-Heze parent
    try block.inner.body.parent_execution_requests.validator_pq_registrations.append(allocator, ct.heze.ValidatorPQRegistrationRequest.default_value);
    try std.testing.expectError(
        error.PreHezeParentPqRegistrationsNotEmpty,
        processParentExecutionPayload(.heze, allocator, std.testing.io, &config, cache, state, &pq_registration_positions, &block, null),
    );
    block.inner.body.parent_execution_requests.validator_pq_registrations.clearRetainingCapacity();

    // Rejects sweep threshold requests on a pre-Heze parent
    try block.inner.body.parent_execution_requests.sweep_thresholds.append(allocator, ct.heze.SetSweepThresholdRequest.default_value);
    try std.testing.expectError(
        error.PreHezeParentSweepThresholdsNotEmpty,
        processParentExecutionPayload(.heze, allocator, std.testing.io, &config, cache, state, &pq_registration_positions, &block, null),
    );
    block.inner.body.parent_execution_requests.sweep_thresholds.clearRetainingCapacity();

    // Succeeds when PQ lists are empty and root matches gloas.ExecutionRequests
    try processParentExecutionPayload(.heze, allocator, std.testing.io, &config, cache, state, &pq_registration_positions, &block, null);
    try std.testing.expectEqualSlices(u8, &bid.block_hash, try state.inner.getFieldRoot("latest_block_hash"));
}

test "Heze rejects sweep threshold requests on an EMPTY parent" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 350_000 });
    defer pool.deinit();
    var any_state = try AnyBeaconState.fromValue(allocator, &pool, .heze, &ct.heze.BeaconState.default_value);
    defer any_state.deinit();
    const state = any_state.castToFork(.heze);
    try state.setSlot(2 * preset.SLOTS_PER_EPOCH);
    var bid = ct.gloas.ExecutionPayloadBid.default_value;
    bid.block_hash = @splat(0x77);
    try state.inner.setValue("latest_execution_payload_bid", &bid);

    const active_config = if (@import("preset").active_preset == .mainnet) config_module.mainnet.chain_config else config_module.minimal.chain_config;
    var chain_config = active_config;
    chain_config.HEZE_FORK_EPOCH = 0;
    var config = config_module.BeaconConfig.init(chain_config, c.ZERO_HASH);
    var pubkeys = PubkeyCache.init(allocator, std.testing.io);
    defer pubkeys.deinit();
    const cache = try EpochCache.createFromState(
        allocator,
        std.testing.io,
        &any_state,
        .{ .config = &config, .pubkey_cache = &pubkeys },
        .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = true },
    );
    defer cache.deinit();
    var pq_registration_positions: PqRegistrationPositionsCache = .{ .allocator = allocator };
    defer pq_registration_positions.deinit();

    var block: BeaconBlock(.full, .heze) = .{ .inner = ct.heze.BeaconBlock.default_value };
    defer ct.heze.BeaconBlock.value.deinit(allocator, &block.inner);
    block.inner.slot = 2 * preset.SLOTS_PER_EPOCH;
    block.inner.body.signed_execution_payload_bid.message.parent_block_hash = @splat(0x66);
    try block.inner.body.parent_execution_requests.sweep_thresholds.append(allocator, ct.heze.SetSweepThresholdRequest.default_value);
    try std.testing.expectError(
        error.ParentExecutionRequestsNotEmpty,
        processParentExecutionPayload(.heze, allocator, std.testing.io, &config, cache, state, &pq_registration_positions, &block, null),
    );
}
