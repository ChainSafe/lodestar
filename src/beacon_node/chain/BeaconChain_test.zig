const std = @import("std");
const testing = std.testing;
const config_mod = @import("config");
const ChainConfig = config_mod.ChainConfig;
const BeaconChain = @import("BeaconChain.zig");

const base_chain_config = config_mod.mainnet.config.chain;

test "create and destroy do not leak" {
    const chain = try BeaconChain.create(testing.allocator, testing.io, .{ .initial_pubkey_capacity = 8 });
    defer chain.destroy();
    try testing.expectEqual(@as(u32, 0), chain.pubkey_cache.count(testing.io));
    try testing.expectEqual(@as(usize, 0), chain.committee_pubkeys.readyCount(testing.io));
}

test "getConfig before configure fails" {
    const chain = try BeaconChain.create(testing.allocator, testing.io, .{});
    defer chain.destroy();
    try testing.expectError(error.BeaconChainNotConfigured, chain.getConfig());
}

test "configure sets the config once and accepts an identical repeat" {
    const chain = try BeaconChain.create(testing.allocator, testing.io, .{});
    defer chain.destroy();
    const root: [32]u8 = @splat(7);

    try chain.configure(base_chain_config, root);
    const first = try chain.getConfig();
    try testing.expectEqualSlices(u8, &root, &first.genesis_validator_root);

    try chain.configure(base_chain_config, root);
    try testing.expectEqual(first, try chain.getConfig());
}

test "configure rejects a different config" {
    const chain = try BeaconChain.create(testing.allocator, testing.io, .{});
    defer chain.destroy();
    const root: [32]u8 = @splat(0);
    try chain.configure(base_chain_config, root);

    var other_version = base_chain_config;
    other_version.GENESIS_FORK_VERSION = .{ 9, 9, 9, 9 };
    try testing.expectError(error.BeaconChainConfigMismatch, chain.configure(other_version, root));

    try testing.expectError(error.BeaconChainConfigMismatch, chain.configure(base_chain_config, @as([32]u8, @splat(1))));

    const base_schedule = base_chain_config.BLOB_SCHEDULE;
    try testing.expect(base_schedule.len > 0);
    var schedule: [BeaconChain.max_blob_schedule_entries]ChainConfig.BlobScheduleEntry = undefined;
    @memcpy(schedule[0..base_schedule.len], base_schedule);
    schedule[0].MAX_BLOBS_PER_BLOCK += 1;
    var other_schedule = base_chain_config;
    other_schedule.BLOB_SCHEDULE = schedule[0..base_schedule.len];
    try testing.expectError(error.BeaconChainConfigMismatch, chain.configure(other_schedule, root));
}

test "configure copies CONFIG_NAME and BLOB_SCHEDULE" {
    const chain = try BeaconChain.create(testing.allocator, testing.io, .{});
    defer chain.destroy();

    var name_buf = "devnet".*;
    var schedule: [2]ChainConfig.BlobScheduleEntry = .{
        .{ .EPOCH = 1, .MAX_BLOBS_PER_BLOCK = 6 },
        .{ .EPOCH = 2, .MAX_BLOBS_PER_BLOCK = 9 },
    };
    var chain_config = base_chain_config;
    chain_config.CONFIG_NAME = &name_buf;
    chain_config.BLOB_SCHEDULE = &schedule;
    try chain.configure(chain_config, @as([32]u8, @splat(0)));

    name_buf[0] = 'X';
    schedule[1].MAX_BLOBS_PER_BLOCK = 99;

    const cfg = try chain.getConfig();
    try testing.expectEqualStrings("devnet", cfg.chain.CONFIG_NAME);
    try testing.expectEqual(@as(u64, 9), cfg.chain.BLOB_SCHEDULE[1].MAX_BLOBS_PER_BLOCK);
}

test "configure rejects oversized CONFIG_NAME and BLOB_SCHEDULE" {
    const chain = try BeaconChain.create(testing.allocator, testing.io, .{});
    defer chain.destroy();

    var long_name = base_chain_config;
    const name: [BeaconChain.max_config_name_len + 1]u8 = @splat('x');
    long_name.CONFIG_NAME = &name;
    try testing.expectError(error.ConfigNameTooLong, chain.configure(long_name, @as([32]u8, @splat(0))));

    const schedule: [BeaconChain.max_blob_schedule_entries + 1]ChainConfig.BlobScheduleEntry =
        @splat(.{ .EPOCH = 0, .MAX_BLOBS_PER_BLOCK = 0 });
    var long_schedule = base_chain_config;
    long_schedule.BLOB_SCHEDULE = &schedule;
    try testing.expectError(error.BlobScheduleTooLong, chain.configure(long_schedule, @as([32]u8, @splat(0))));
    try testing.expectError(error.BeaconChainNotConfigured, chain.getConfig());
}

test "resetConfig allows configuring another config" {
    const chain = try BeaconChain.create(testing.allocator, testing.io, .{});
    defer chain.destroy();
    try chain.configure(base_chain_config, @as([32]u8, @splat(0)));

    chain.resetConfig();
    try testing.expectError(error.BeaconChainNotConfigured, chain.getConfig());

    const other_root: [32]u8 = @splat(2);
    try chain.configure(base_chain_config, other_root);
    try testing.expectEqualSlices(u8, &other_root, &(try chain.getConfig()).genesis_validator_root);
}

test "configure accepts CONFIG_NAME and BLOB_SCHEDULE at their maximum lengths" {
    const chain = try BeaconChain.create(testing.allocator, testing.io, .{});
    defer chain.destroy();

    const name: [BeaconChain.max_config_name_len]u8 = @splat('n');
    var schedule: [BeaconChain.max_blob_schedule_entries]ChainConfig.BlobScheduleEntry = undefined;
    for (&schedule, 0..) |*entry, i| entry.* = .{ .EPOCH = i, .MAX_BLOBS_PER_BLOCK = i + 1 };
    var chain_config = base_chain_config;
    chain_config.CONFIG_NAME = &name;
    chain_config.BLOB_SCHEDULE = &schedule;
    try chain.configure(chain_config, @as([32]u8, @splat(0)));

    const cfg = try chain.getConfig();
    try testing.expectEqualSlices(u8, &name, cfg.chain.CONFIG_NAME);
    try testing.expectEqualSlices(ChainConfig.BlobScheduleEntry, &schedule, cfg.chain.BLOB_SCHEDULE);
    try chain.configure(chain_config, @as([32]u8, @splat(0)));
}

test "configure accepts an empty CONFIG_NAME and BLOB_SCHEDULE" {
    const chain = try BeaconChain.create(testing.allocator, testing.io, .{});
    defer chain.destroy();

    var chain_config = base_chain_config;
    chain_config.CONFIG_NAME = "";
    chain_config.BLOB_SCHEDULE = &.{};
    try chain.configure(chain_config, @as([32]u8, @splat(0)));
    const cfg = try chain.getConfig();
    try testing.expectEqual(@as(usize, 0), cfg.chain.CONFIG_NAME.len);
    try testing.expectEqual(@as(usize, 0), cfg.chain.BLOB_SCHEDULE.len);
    try chain.configure(chain_config, @as([32]u8, @splat(0)));
}

test "configure rejects a mismatch on any field and keeps the stored config" {
    const chain = try BeaconChain.create(testing.allocator, testing.io, .{});
    defer chain.destroy();
    const root: [32]u8 = @splat(3);
    try chain.configure(base_chain_config, root);
    const before = try chain.getConfig();

    var other_seconds = base_chain_config;
    other_seconds.SECONDS_PER_SLOT += 1;
    try testing.expectError(error.BeaconChainConfigMismatch, chain.configure(other_seconds, root));

    var other_name = base_chain_config;
    other_name.CONFIG_NAME = "other-network";
    try testing.expectError(error.BeaconChainConfigMismatch, chain.configure(other_name, root));

    var other_preset = base_chain_config;
    other_preset.PRESET_BASE = if (base_chain_config.PRESET_BASE == .mainnet) .minimal else .mainnet;
    try testing.expectError(error.BeaconChainConfigMismatch, chain.configure(other_preset, root));

    const base_schedule = base_chain_config.BLOB_SCHEDULE;
    try testing.expect(base_schedule.len > 0);
    var shorter_schedule = base_chain_config;
    shorter_schedule.BLOB_SCHEDULE = base_schedule[0 .. base_schedule.len - 1];
    try testing.expectError(error.BeaconChainConfigMismatch, chain.configure(shorter_schedule, root));

    // Over-long inputs on a configured chain are a mismatch too; nothing is copied over the stored config.
    var long_name = base_chain_config;
    const name: [BeaconChain.max_config_name_len + 1]u8 = @splat('x');
    long_name.CONFIG_NAME = &name;
    try testing.expectError(error.BeaconChainConfigMismatch, chain.configure(long_name, root));

    const after = try chain.getConfig();
    try testing.expectEqual(before, after);
    try testing.expectEqualStrings(base_chain_config.CONFIG_NAME, after.chain.CONFIG_NAME);
    try testing.expectEqual(base_chain_config.SECONDS_PER_SLOT, after.chain.SECONDS_PER_SLOT);
    try testing.expectEqualSlices(ChainConfig.BlobScheduleEntry, base_schedule, after.chain.BLOB_SCHEDULE);
    try testing.expectEqualSlices(u8, &root, &after.genesis_validator_root);
    try chain.configure(base_chain_config, root);
}

test "pubkey cache survives configure and resetConfig" {
    const chain = try BeaconChain.create(testing.allocator, testing.io, .{ .initial_pubkey_capacity = 4 });
    defer chain.destroy();
    try chain.configure(base_chain_config, @as([32]u8, @splat(0)));
    const capacity = chain.pubkey_cache.capacity(testing.io);
    chain.resetConfig();
    try chain.configure(base_chain_config, @as([32]u8, @splat(1)));
    try testing.expectEqual(capacity, chain.pubkey_cache.capacity(testing.io));
}

const bls = @import("bls");
const CommitteePubkeys = @import("state_transition").CommitteePubkeys;
const committee_pubkeys_cache = @import("committee_pubkeys_cache.zig");

const test_validator_count = 8;

fn appendInteropPubkeys(chain: *BeaconChain) !void {
    for (0..test_validator_count) |i| {
        var ikm: [32]u8 = @splat(0);
        std.mem.writeInt(u64, ikm[0..8], i, .little);
        const sk = try bls.SecretKey.keyGen(&ikm, null);
        try chain.pubkey_cache.append(testing.io, sk.toPublicKey().compress(), i);
    }
}

/// Reserves an entry, computes its aggregates from the chain's pubkey cache and publishes it.
fn computeEntry(chain: *BeaconChain) !u32 {
    const cache = &chain.committee_pubkeys;
    const index = try cache.reserve(testing.io);
    errdefer cache.unreserve(testing.io, index);
    const shuffling = try testing.allocator.alloc(u32, test_validator_count);
    for (shuffling, 0..) |*v, i| v.* = @intCast(i);
    const computed = CommitteePubkeys.init(testing.allocator, testing.io, &chain.pubkey_cache, shuffling, 1, 1, cache.entryStorage(index)[0..]) catch |err| {
        testing.allocator.free(shuffling);
        return err;
    };
    cache.setEntry(index, computed);
    return cache.publish(testing.io, index);
}

test "committee pubkeys computed from the chain's pubkey cache aggregate its participants" {
    const chain = try BeaconChain.create(testing.allocator, testing.io, .{});
    defer chain.destroy();
    try appendInteropPubkeys(chain);

    const id = try computeEntry(chain);
    try testing.expect(id != 0);
    try testing.expectEqual(@as(usize, 1), chain.committee_pubkeys.readyCount(testing.io));

    // Participants 0, 2 and 7 of the single 8-member committee.
    const bits = [_]u8{0b1000_0101};
    const participants = (try chain.committee_pubkeys.aggregateParticipants(testing.io, &chain.pubkey_cache, id, 0, &.{0}, &bits, test_validator_count)).?;
    try testing.expectEqual(@as(usize, 3), participants.count);
    const expected = try chain.pubkey_cache.aggregate(testing.io, &.{ 0, 2, 7 });
    try testing.expect(participants.public_key.isEqual(&expected));

    try testing.expect(try chain.committee_pubkeys.remove(testing.io, id));
    try testing.expect(!try chain.committee_pubkeys.remove(testing.io, id));
    try testing.expectEqual(@as(usize, 0), chain.committee_pubkeys.readyCount(testing.io));
    try testing.expectEqual(@as(?@import("state_transition").CommitteeParticipants, null), try chain.committee_pubkeys.aggregateParticipants(testing.io, &chain.pubkey_cache, id, 0, &.{0}, &bits, test_validator_count));
}

test "committee pubkeys budget is shared and an unreserved entry is reusable" {
    const chain = try BeaconChain.create(testing.allocator, testing.io, .{});
    defer chain.destroy();

    var reserved: [committee_pubkeys_cache.MAX_ENTRIES]usize = undefined;
    for (&reserved) |*index| index.* = try chain.committee_pubkeys.reserve(testing.io);
    try testing.expectError(error.TooManyCommitteePubkeys, chain.committee_pubkeys.reserve(testing.io));
    try testing.expectEqual(@as(usize, 0), chain.committee_pubkeys.readyCount(testing.io));

    chain.committee_pubkeys.unreserve(testing.io, reserved[3]);
    try testing.expectEqual(reserved[3], try chain.committee_pubkeys.reserve(testing.io));
    for (reserved) |index| chain.committee_pubkeys.unreserve(testing.io, index);
}

test "clearing committee pubkeys keeps the config and in-flight entries" {
    const chain = try BeaconChain.create(testing.allocator, testing.io, .{});
    defer chain.destroy();
    try chain.configure(base_chain_config, @as([32]u8, @splat(4)));
    try appendInteropPubkeys(chain);

    _ = try computeEntry(chain);
    _ = try computeEntry(chain);
    const in_flight = try chain.committee_pubkeys.reserve(testing.io);
    try testing.expectEqual(@as(usize, 2), chain.committee_pubkeys.readyCount(testing.io));

    try chain.pubkey_cache.clear(testing.io);
    chain.committee_pubkeys.clear(testing.io);
    try testing.expectEqual(@as(usize, 0), chain.committee_pubkeys.readyCount(testing.io));
    try testing.expectEqual(@as(u32, 0), chain.pubkey_cache.count(testing.io));
    const cfg = try chain.getConfig();
    try testing.expectEqualSlices(u8, &@as([32]u8, @splat(4)), &cfg.genesis_validator_root);

    // The reserved entry was not freed by clear: every other slot is still available, but not one more.
    var others: [committee_pubkeys_cache.MAX_ENTRIES - 1]usize = undefined;
    for (&others) |*index| index.* = try chain.committee_pubkeys.reserve(testing.io);
    try testing.expectError(error.TooManyCommitteePubkeys, chain.committee_pubkeys.reserve(testing.io));
    for (others) |index| chain.committee_pubkeys.unreserve(testing.io, index);
    chain.committee_pubkeys.unreserve(testing.io, in_flight);
}

test "destroy frees published committee pubkeys" {
    const chain = try BeaconChain.create(testing.allocator, testing.io, .{});
    defer chain.destroy();
    try appendInteropPubkeys(chain);
    _ = try computeEntry(chain);
    _ = try computeEntry(chain);
}
