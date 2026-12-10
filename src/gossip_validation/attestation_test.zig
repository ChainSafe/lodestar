const std = @import("std");
const bls = @import("bls");
const constants = @import("constants");
const consensus_types = @import("consensus_types");
const preset = @import("preset").preset;
const config = @import("config");
const state_transition = @import("state_transition");
const Projection = @import("Projection.zig");
const attestation = @import("attestation.zig");
const SeenAttesters = @import("SeenAttesters.zig");

const AttestationData = consensus_types.phase0.AttestationData;
const validator_count = 256;
const spe = preset.SLOTS_PER_EPOCH;
const att_slot = 2 * spe + 2;

fn root(n: u8) [32]u8 {
    return @splat(n);
}

const Fixture = struct {
    allocator: std.mem.Allocator,
    keys: [validator_count]bls.SecretKey,
    pubkeys: state_transition.PubkeyCache,
    shuffling: *attestation.EpochShuffling,
    projection: Projection,
    beacon_config: config.BeaconConfig,
    shufflings: [1]attestation.Shuffling,
    pool: *bls.ThreadPool,
    /// Fork of the topic the fixture's messages arrive on.
    topic_fork: config.ForkSeq,

    // Chain: A (slot 31) <- B (slot 63) <- T (slot 64) <- H (slot 65). A vote at slot 66 for H
    // targets T, and the epoch 2 shuffling depends on A, the last block before epoch 1.
    fn create(allocator: std.mem.Allocator) !*Fixture {
        const io = std.testing.io;
        const self = try allocator.create(Fixture);
        errdefer allocator.destroy(self);
        self.allocator = allocator;

        self.pubkeys = try state_transition.PubkeyCache.initCapacity(allocator, io, validator_count);
        errdefer self.pubkeys.deinit();
        for (&self.keys, 0..) |*key, i| {
            var ikm: [32]u8 = @splat(0);
            std.mem.writeInt(u32, ikm[0..4], @intCast(i + 1), .little);
            key.* = try bls.SecretKey.keyGen(&ikm, null);
            try self.pubkeys.append(io, key.toPublicKey().compress(), i);
        }

        const active = try allocator.alloc(u32, validator_count);
        for (active, 0..) |*index, i| index.* = @intCast(i);
        self.shuffling = try attestation.EpochShuffling.init(allocator, io, @splat(7), 2, active);
        errdefer self.shuffling.deinit();

        self.projection = try Projection.init(allocator, &chain(.absent));
        self.beacon_config = config.BeaconConfig.init(config.mainnet.chain_config, @splat(0));
        self.topic_fork = .fulu;
        self.shufflings = .{.{ .epoch = 2, .decision_root = root(1), .shuffling = self.shuffling }};
        self.pool = try bls.ThreadPool.init(allocator, io, .{ .n_workers = 2 });
        return self;
    }

    /// Gloas from `fork_epoch` on gloas topics, with the FULL payload of H in `head_payload`.
    fn useGloas(self: *Fixture, head_payload: Projection.FullPayload, fork_epoch: u64) !void {
        self.projection.deinit();
        self.projection = try Projection.init(self.allocator, &chain(head_payload));
        const gloas = config.mainnet.chain_config.merge(.{ .GLOAS_FORK_EPOCH = fork_epoch });
        self.beacon_config = config.BeaconConfig.init(gloas, @splat(0));
        self.topic_fork = .gloas;
    }

    fn destroy(self: *Fixture) void {
        self.pool.deinit(std.testing.io);
        self.projection.deinit();
        self.shuffling.deinit();
        self.pubkeys.deinit();
        self.allocator.destroy(self);
    }

    fn context(self: *const Fixture) attestation.Context {
        return .{
            .projection = &self.projection,
            .shufflings = &self.shufflings,
            .config = &self.beacon_config,
            .max_skip_slots = 32,
        };
    }

    fn committee(self: *const Fixture) []const u32 {
        return self.shuffling.committees[att_slot % spe][0];
    }

    fn subnet(self: *const Fixture) u8 {
        return @intCast((self.shuffling.committees_per_slot * (att_slot % spe)) % constants.ATTESTATION_SUBNET_COUNT);
    }

    /// A `SingleAttestation` from `validator` in committee `committee_index`, signed by
    /// `signer` over `data`.
    fn message(self: *const Fixture, data: AttestationData.Type, committee_index: u64, validator: u64, signer: u64) ![attestation.single_attestation_len]u8 {
        var out: [attestation.single_attestation_len]u8 = undefined;
        std.mem.writeInt(u64, out[0..8], committee_index, .little);
        std.mem.writeInt(u64, out[8..16], validator, .little);
        _ = AttestationData.serializeIntoBytes(&data, out[16..144]);
        const domain = try self.beacon_config.getDomain(data.target.epoch, constants.DOMAIN_BEACON_ATTESTER, state_transition.computeStartSlotAtEpoch(data.target.epoch));
        var signing_root: [32]u8 = undefined;
        try state_transition.computeSigningRoot(AttestationData, &data, domain, &signing_root);
        out[144..240].* = state_transition.bls.sign(self.keys[@intCast(signer)], &signing_root).compress();
        return out;
    }
};

fn chain(head_payload: Projection.FullPayload) [4]Projection.Block {
    return .{
        .{ .root = root(1), .parent_root = root(0), .slot = spe - 1 },
        .{ .root = root(2), .parent_root = root(1), .slot = 2 * spe - 1 },
        .{ .root = root(3), .parent_root = root(2), .slot = 2 * spe },
        .{ .root = root(4), .parent_root = root(3), .slot = 2 * spe + 1, .full_payload = head_payload },
    };
}

fn goodData() AttestationData.Type {
    return .{
        .slot = att_slot,
        .index = 0,
        .beacon_block_root = root(4),
        .source = .{ .epoch = 1, .root = root(1) },
        .target = .{ .epoch = 2, .root = root(3) },
    };
}

const window: attestation.Window = .{ .latest_slot = att_slot + 1, .earliest_epoch = 1 };

fn run(f: *const Fixture, subnet: u8, messages: []const []const u8, results: []attestation.MessageResult) !attestation.BatchResult {
    var batch: attestation.BatchResult = .{};
    const ctx = f.context();
    var subnets: [8]u8 = @splat(subnet);
    const forks: [8]config.ForkSeq = @splat(f.topic_fork);
    const skip: [8]bool = @splat(false);
    try attestation.validateBatch(&ctx, f.pool, &f.pubkeys, std.testing.io, subnets[0..messages.len], forks[0..messages.len], skip[0..messages.len], null, window, messages, results, &batch);
    return batch;
}

test "valid votes pass in one aggregate check and report their committee position" {
    const f = try Fixture.create(std.testing.allocator);
    defer f.destroy();
    const committee = f.committee();
    var bytes: [3][attestation.single_attestation_len]u8 = undefined;
    var messages: [3][]const u8 = undefined;
    for (&bytes, &messages, 0..) |*b, *m, i| {
        b.* = try f.message(goodData(), 0, committee[i], committee[i]);
        m.* = b;
    }
    var results: [3]attestation.MessageResult = undefined;
    const batch = try run(f, f.subnet(), &messages, &results);

    var expected_root: [32]u8 = undefined;
    try AttestationData.hashTreeRoot(&goodData(), &expected_root);
    try std.testing.expectEqual(expected_root, batch.data_root);
    for (results, 0..) |r, i| {
        try std.testing.expectEqual(attestation.Code.valid, r.code);
        try std.testing.expect(r.signature_valid);
        try std.testing.expectEqual(committee[i], r.validator_index);
        try std.testing.expectEqual(i, r.committee_position);
        try std.testing.expectEqual(committee.len, r.committee_size);
    }
}

test "a bad signature in a batch is found by the per-message fallback" {
    const f = try Fixture.create(std.testing.allocator);
    defer f.destroy();
    const committee = f.committee();
    const good = try f.message(goodData(), 0, committee[0], committee[0]);
    const forged = try f.message(goodData(), 0, committee[1], committee[2]);
    var garbage = try f.message(goodData(), 0, committee[2], committee[2]);
    @memset(garbage[144..240], 0xff);
    var results: [3]attestation.MessageResult = undefined;
    _ = try run(f, f.subnet(), &.{ &good, &forged, &garbage }, &results);
    try std.testing.expect(results[0].signature_valid);
    try std.testing.expect(!results[1].signature_valid);
    try std.testing.expect(!results[2].signature_valid);
    for (results) |r| try std.testing.expectEqual(attestation.Code.valid, r.code);
}

test "message checks: committee range, membership and subnet" {
    const f = try Fixture.create(std.testing.allocator);
    defer f.destroy();
    const committee = f.committee();
    const outsider: u64 = for (0..validator_count) |v| {
        if (std.mem.indexOfScalar(u32, committee, @intCast(v)) == null) break v;
    } else unreachable;
    const out_of_range = try f.message(goodData(), f.shuffling.committees_per_slot, committee[0], committee[0]);
    const not_member = try f.message(goodData(), 0, outsider, outsider);
    const member = try f.message(goodData(), 0, committee[0], committee[0]);
    var results: [3]attestation.MessageResult = undefined;
    _ = try run(f, f.subnet(), &.{ &out_of_range, &not_member, &member }, &results);
    try std.testing.expectEqual(attestation.Code.committee_index_out_of_range, results[0].code);
    try std.testing.expectEqual(attestation.Code.attester_not_in_committee, results[1].code);
    try std.testing.expectEqual(attestation.Code.valid, results[2].code);

    // One data voted for on two subnets: each message is checked against its own.
    var mixed: [2]attestation.MessageResult = undefined;
    var batch: attestation.BatchResult = .{};
    const ctx = f.context();
    try attestation.validateBatch(&ctx, f.pool, &f.pubkeys, std.testing.io, &.{ f.subnet() +% 1, f.subnet() }, &.{ .fulu, .fulu }, &.{ false, false }, null, window, &.{ &member, &member }, &mixed, &batch);
    try std.testing.expectEqual(attestation.Code.invalid_subnet_id, mixed[0].code);
    try std.testing.expectEqual(attestation.Code.valid, mixed[1].code);
}

test "data checks in TypeScript order" {
    const f = try Fixture.create(std.testing.allocator);
    defer f.destroy();
    const Case = struct { code: attestation.Code, data: AttestationData.Type };
    var cases: [8]Case = undefined;
    for (&cases) |*c| c.data = goodData();
    cases[0].code = .non_zero_attestation_data_index;
    cases[0].data.index = 1;
    cases[1].code = .bad_target_epoch;
    cases[1].data.target.epoch = 1;
    cases[2].code = .future_slot;
    cases[2].data.slot = window.latest_slot + 1;
    cases[3].code = .past_epoch;
    cases[3].data = .{ .slot = 5, .index = 0, .beacon_block_root = root(4), .source = goodData().source, .target = .{ .epoch = 0, .root = root(3) } };
    cases[4].code = .unknown_block;
    cases[4].data.beacon_block_root = root(9);
    cases[5].code = .invalid_target_root;
    cases[5].data.target.root = root(2);
    cases[6].code = .invalid_target_root; // head from a later epoch than the vote
    cases[6].data = .{ .slot = spe + 3, .index = 0, .beacon_block_root = root(4), .source = goodData().source, .target = .{ .epoch = 1, .root = root(1) } };
    cases[7].code = .too_many_skipped_slots;
    cases[7].data.beacon_block_root = root(1);
    cases[7].data.target.root = root(1);

    const committee = f.committee();
    for (cases, 0..) |c, i| {
        const m = try f.message(c.data, 0, committee[0], committee[0]);
        var one: [1]attestation.MessageResult = undefined;
        _ = try run(f, f.subnet(), &.{&m}, &one);
        std.testing.expectEqual(c.code, one[0].code) catch |err| {
            std.debug.print("case {}\n", .{i});
            return err;
        };
    }
}

test "messages that cannot share the batch data are undecidable" {
    const f = try Fixture.create(std.testing.allocator);
    defer f.destroy();
    const committee = f.committee();
    const first = try f.message(goodData(), 0, committee[0], committee[0]);
    var other_data = goodData();
    other_data.source.epoch = 0;
    const other = try f.message(other_data, 0, committee[1], committee[1]);
    var results: [3]attestation.MessageResult = undefined;
    _ = try run(f, f.subnet(), &.{ &first, &other, first[0..100] }, &results);
    try std.testing.expectEqual(attestation.Code.valid, results[0].code);
    try std.testing.expectEqual(attestation.Code.undecidable, results[1].code);
    try std.testing.expectEqual(attestation.Code.undecidable, results[2].code);
}

test "a vote whose shuffling the snapshot lacks is ignored, naming the epoch and block it needs" {
    const f = try Fixture.create(std.testing.allocator);
    defer f.destroy();
    const committee = f.committee();
    const m = try f.message(goodData(), 0, committee[0], committee[0]);
    var ctx = f.context();
    const other: [1]attestation.Shuffling = .{.{ .epoch = 2, .decision_root = root(9), .shuffling = f.shuffling }};
    ctx.shufflings = &other;
    var one: [1]attestation.MessageResult = undefined;
    var batch: attestation.BatchResult = .{};
    try attestation.validateBatch(&ctx, f.pool, &f.pubkeys, std.testing.io, &.{f.subnet()}, &.{.fulu}, &.{false}, null, window, &.{&m}, &one, &batch);
    try std.testing.expectEqual(attestation.Code.missing_shuffling, one[0].code);
    try std.testing.expectEqualDeep(attestation.ShufflingMiss{ .epoch = 2, .block_root = root(4) }, batch.shuffling_miss.?);

    const unreadable = m[0 .. m.len - 1];
    try attestation.validateBatch(&ctx, f.pool, &f.pubkeys, std.testing.io, &.{f.subnet()}, &.{.fulu}, &.{false}, null, window, &.{unreadable}, &one, &batch);
    try std.testing.expectEqual(null, batch.shuffling_miss);
}

test "a vote uses the shuffling of its decision root among several of its epoch" {
    const allocator = std.testing.allocator;
    const f = try Fixture.create(allocator);
    defer f.destroy();

    const fork_shuffling = blk: {
        const active = try allocator.alloc(u32, validator_count);
        errdefer allocator.free(active);
        for (active, 0..) |*index, i| index.* = @intCast(i);
        break :blk try attestation.EpochShuffling.init(allocator, std.testing.io, @splat(8), 2, active);
    };
    defer fork_shuffling.deinit();

    const committee = f.committee();
    const m = try f.message(goodData(), 0, committee[1], committee[1]);
    var ctx = f.context();
    const both: [2]attestation.Shuffling = .{
        .{ .epoch = 2, .decision_root = root(9), .shuffling = fork_shuffling },
        .{ .epoch = 2, .decision_root = root(1), .shuffling = f.shuffling },
    };
    ctx.shufflings = &both;
    var one: [1]attestation.MessageResult = undefined;
    var batch: attestation.BatchResult = .{};
    try attestation.validateBatch(&ctx, f.pool, &f.pubkeys, std.testing.io, &.{f.subnet()}, &.{.fulu}, &.{false}, null, window, &.{&m}, &one, &batch);
    try std.testing.expectEqual(attestation.Code.valid, one[0].code);
    try std.testing.expectEqual(@as(u32, 1), one[0].committee_position);
    try std.testing.expect(one[0].signature_valid);
}

test "swapped signatures cancel out in a plain aggregate but fail the randomized check" {
    const f = try Fixture.create(std.testing.allocator);
    defer f.destroy();
    const committee = f.committee();
    var a = try f.message(goodData(), 0, committee[0], committee[0]);
    var b = try f.message(goodData(), 0, committee[1], committee[1]);
    const signature_a = a[144..240].*;
    a[144..240].* = b[144..240].*;
    b[144..240].* = signature_a;
    var results: [2]attestation.MessageResult = undefined;
    _ = try run(f, f.subnet(), &.{ &a, &b }, &results);
    for (results) |r| {
        try std.testing.expectEqual(attestation.Code.valid, r.code);
        try std.testing.expect(!r.signature_valid);
    }
}

test "signatures of already seen attesters are not checked" {
    const f = try Fixture.create(std.testing.allocator);
    defer f.destroy();
    const committee = f.committee();
    const m = try f.message(goodData(), 0, committee[0], committee[0]);
    var one: [1]attestation.MessageResult = undefined;
    var batch: attestation.BatchResult = .{};
    const ctx = f.context();
    try attestation.validateBatch(&ctx, f.pool, &f.pubkeys, std.testing.io, &.{f.subnet()}, &.{.fulu}, &.{true}, null, window, &.{&m}, &one, &batch);
    try std.testing.expectEqual(attestation.Code.valid, one[0].code);
    try std.testing.expect(!one[0].signature_valid);
}

test "with seen attesters, known and duplicate attesters are ignored and the first valid one marks" {
    const f = try Fixture.create(std.testing.allocator);
    defer f.destroy();
    var seen = try SeenAttesters.init(std.testing.allocator, validator_count);
    defer seen.deinit();
    seen.advance(2);
    const committee = f.committee();
    _ = seen.markFirst(2, committee[0]).?;
    const known = try f.message(goodData(), 0, committee[0], committee[0]);
    const fresh = try f.message(goodData(), 0, committee[1], committee[1]);
    const duplicate = try f.message(goodData(), 0, committee[1], committee[1]);
    const forged = try f.message(goodData(), 0, committee[2], committee[3]);
    var results: [4]attestation.MessageResult = undefined;
    var batch: attestation.BatchResult = .{};
    const ctx = f.context();
    const s = f.subnet();
    try attestation.validateBatch(&ctx, f.pool, &f.pubkeys, std.testing.io, &.{ s, s, s, s }, &.{ .fulu, .fulu, .fulu, .fulu }, &.{ false, false, false, false }, &seen, window, &.{ &known, &fresh, &duplicate, &forged }, &results, &batch);
    try std.testing.expectEqual(attestation.Code.attestation_already_known, results[0].code);
    try std.testing.expectEqual(attestation.Code.valid, results[1].code);
    try std.testing.expect(results[1].signature_valid);
    try std.testing.expectEqual(attestation.Code.attestation_already_known, results[2].code);
    // An invalid signature does not mark its attester.
    try std.testing.expectEqual(attestation.Code.valid, results[3].code);
    try std.testing.expect(!results[3].signature_valid);
    try std.testing.expectEqual(false, seen.isKnown(2, committee[2]).?);
    try std.testing.expectEqual(true, seen.isKnown(2, committee[1]).?);

    // Outside the tracked window the attester is undecidable.
    var late = try SeenAttesters.init(std.testing.allocator, validator_count);
    defer late.deinit();
    var one: [1]attestation.MessageResult = undefined;
    try attestation.validateBatch(&ctx, f.pool, &f.pubkeys, std.testing.io, &.{s}, &.{.fulu}, &.{false}, &late, window, &.{&fresh}, &one, &batch);
    try std.testing.expectEqual(attestation.Code.undecidable, one[0].code);
}

test "gloas payload status checks" {
    const f = try Fixture.create(std.testing.allocator);
    defer f.destroy();
    const committee = f.committee();
    const Case = struct { payload: Projection.FullPayload, index: u64, slot: u64 = att_slot, code: attestation.Code };
    const cases = [_]Case{
        .{ .payload = .valid, .index = 0, .code = .valid },
        .{ .payload = .valid, .index = 1, .code = .valid },
        .{ .payload = .valid, .index = 2, .code = .invalid_payload_status_value },
        // Voting for the payload of a block from the vote's own slot.
        .{ .payload = .valid, .index = 1, .slot = 2 * spe + 1, .code = .prematurely_indicated_payload_present },
        .{ .payload = .absent, .index = 1, .code = .execution_payload_not_seen },
        .{ .payload = .syncing, .index = 1, .code = .execution_payload_optimistic },
        .{ .payload = .invalid, .index = 1, .code = .execution_payload_invalid },
        // A vote for the empty payload does not depend on the FULL variant.
        .{ .payload = .absent, .index = 0, .code = .valid },
    };
    for (cases, 0..) |c, i| {
        try f.useGloas(c.payload, 0);
        var data = goodData();
        data.index = c.index;
        data.slot = c.slot;
        const m = try f.message(data, 0, committee[0], committee[0]);
        var one: [1]attestation.MessageResult = undefined;
        _ = try run(f, f.subnet(), &.{&m}, &one);
        std.testing.expectEqual(c.code, one[0].code) catch |err| {
            std.debug.print("case {}\n", .{i});
            return err;
        };
        if (c.code == .valid) try std.testing.expect(one[0].signature_valid);
    }
}

test "gloas payload status needs a gloas topic, and a batch takes its first message's topic fork" {
    const f = try Fixture.create(std.testing.allocator);
    defer f.destroy();
    try f.useGloas(.valid, 0);
    const committee = f.committee();
    var data = goodData();
    data.index = 1;
    const m = try f.message(data, 0, committee[0], committee[0]);
    const n = try f.message(data, 0, committee[1], committee[1]);

    // A topic from before gloas keeps the zero index rule even for a gloas slot.
    f.topic_fork = .fulu;
    var one: [1]attestation.MessageResult = undefined;
    _ = try run(f, f.subnet(), &.{&m}, &one);
    try std.testing.expectEqual(attestation.Code.non_zero_attestation_data_index, one[0].code);

    const ctx = f.context();
    var two: [2]attestation.MessageResult = undefined;
    var batch: attestation.BatchResult = .{};
    try attestation.validateBatch(&ctx, f.pool, &f.pubkeys, std.testing.io, &.{ f.subnet(), f.subnet() }, &.{ .gloas, .fulu }, &.{ false, false }, null, window, &.{ &m, &n }, &two, &batch);
    try std.testing.expectEqual(attestation.Code.valid, two[0].code);
    try std.testing.expectEqual(attestation.Code.valid, two[1].code);
}

test "gloas index rules need a gloas slot, and payload votes for blocks outside the snapshot" {
    const f = try Fixture.create(std.testing.allocator);
    defer f.destroy();
    const committee = f.committee();
    var data = goodData();
    data.index = 1;
    var one: [1]attestation.MessageResult = undefined;

    // A gloas topic carrying a vote from a slot before the fork keeps the zero index rule.
    try f.useGloas(.valid, att_slot / spe + 1);
    const early = try f.message(data, 0, committee[0], committee[0]);
    _ = try run(f, f.subnet(), &.{&early}, &one);
    try std.testing.expectEqual(attestation.Code.non_zero_attestation_data_index, one[0].code);

    // An unknown block is left to the head check, after the epoch checks.
    try f.useGloas(.valid, 0);
    data.beacon_block_root = root(9);
    data.target.epoch = 1;
    const bad_epoch = try f.message(data, 0, committee[0], committee[0]);
    _ = try run(f, f.subnet(), &.{&bad_epoch}, &one);
    try std.testing.expectEqual(attestation.Code.bad_target_epoch, one[0].code);
    data.target.epoch = 2;
    const unknown = try f.message(data, 0, committee[0], committee[0]);
    _ = try run(f, f.subnet(), &.{&unknown}, &one);
    try std.testing.expectEqual(attestation.Code.unknown_block, one[0].code);

    // A block fork choice holds below finality has no FULL variant, seen before the epoch checks.
    var rows = chain(.valid);
    rows[3].known = false;
    f.projection.deinit();
    f.projection = try Projection.init(f.allocator, &rows);
    data.beacon_block_root = root(4);
    data.target.epoch = 1;
    const below_finality = try f.message(data, 0, committee[0], committee[0]);
    _ = try run(f, f.subnet(), &.{&below_finality}, &one);
    try std.testing.expectEqual(attestation.Code.execution_payload_not_seen, one[0].code);
}

test "revokeStale revokes acceptances whose voted block fell behind finality" {
    const allocator = std.testing.allocator;
    const f = try Fixture.create(allocator);
    defer f.destroy();
    const committee = f.committee();
    const vote = try f.message(goodData(), 0, committee[0], committee[0]);
    const decided = [_]attestation.MessageResult{ .{ .code = .valid, .signature_valid = true }, .{ .code = .invalid_subnet_id } };
    var results = decided;

    attestation.revokeStale(&f.projection, &vote, &results);
    try std.testing.expectEqualDeep(decided, results);

    var rows = chain(.valid);
    rows[3].known = false;
    var pruned = try Projection.init(allocator, &rows);
    defer pruned.deinit();
    attestation.revokeStale(&pruned, &vote, &results);
    try std.testing.expectEqual(attestation.Code.unknown_block, results[0].code);
    try std.testing.expectEqual(attestation.Code.invalid_subnet_id, results[1].code);
}
