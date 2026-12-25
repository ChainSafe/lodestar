const std = @import("std");
const BeaconConfig = @import("BeaconConfig.zig");
const DOMAIN_VOLUNTARY_EXIT = @import("constants").DOMAIN_VOLUNTARY_EXIT;

test "Heze fork activation and domains" {
    const preset = @import("preset").preset;
    const domain_type = @import("constants").DOMAIN_BEACON_ATTESTER;
    const chain = @import("networks/mainnet.zig").chain_config.merge(.{ .GLOAS_FORK_EPOCH = 1, .HEZE_FORK_EPOCH = 3 });
    const config = BeaconConfig.init(chain, @splat(7));
    try std.testing.expectEqual(.gloas, config.forkInfo(3 * preset.SLOTS_PER_EPOCH - 1).fork_seq);
    const info = config.forkInfo(3 * preset.SLOTS_PER_EPOCH);
    try std.testing.expectEqual(.heze, info.fork_seq);
    try std.testing.expectEqual(.gloas, info.prev_fork_seq);
    try std.testing.expectEqualSlices(u8, &chain.HEZE_FORK_VERSION, &info.version);
    try std.testing.expectEqualSlices(u8, &chain.GLOAS_FORK_VERSION, &info.prev_version);
    try std.testing.expectEqual(config.getMaxBlobsPerBlock(2), config.getMaxBlobsPerBlock(3));
    const domain = try config.getDomain(3, domain_type, 3 * preset.SLOTS_PER_EPOCH);
    try std.testing.expectEqualSlices(u8, &domain_type, domain[0..4]);
    try std.testing.expectEqualSlices(u8, try config.domain_cache.get(.heze, domain_type), domain);
    try std.testing.expectEqualSlices(u8, try config.domain_cache.get(.gloas, domain_type), try config.getDomain(3, domain_type, 2 * preset.SLOTS_PER_EPOCH));
    try std.testing.expect(!std.mem.eql(u8, domain, try config.domain_cache.get(.gloas, domain_type)));
}

test "Izar fork activation" {
    const preset = @import("preset").preset;
    const chain = @import("networks/mainnet.zig").chain_config.merge(.{ .GLOAS_FORK_EPOCH = 1, .HEZE_FORK_EPOCH = 2, .IZAR_FORK_EPOCH = 3 });
    const config = BeaconConfig.init(chain, @splat(7));
    try std.testing.expectEqual(.heze, config.forkInfo(3 * preset.SLOTS_PER_EPOCH - 1).fork_seq);
    const info = config.forkInfo(3 * preset.SLOTS_PER_EPOCH);
    try std.testing.expectEqual(.izar, info.fork_seq);
    try std.testing.expectEqual(.heze, info.prev_fork_seq);
    try std.testing.expectEqualSlices(u8, &chain.IZAR_FORK_VERSION, &info.version);
    try std.testing.expectEqualSlices(u8, &chain.HEZE_FORK_VERSION, &info.prev_version);
    try std.testing.expectEqual(config.getMaxBlobsPerBlock(2), config.getMaxBlobsPerBlock(3));
}

test "getDomainAtEpoch selects the fork from the message epoch" {
    const domain_type = @import("constants").DOMAIN_BEACON_ATTESTER;
    const chain = @import("networks/mainnet.zig").chain_config.merge(.{ .GLOAS_FORK_EPOCH = 1, .HEZE_FORK_EPOCH = 3 });
    const config = BeaconConfig.init(chain, @splat(7));
    try std.testing.expectEqualSlices(u8, try config.domain_cache.get(.gloas, domain_type), try config.getDomainAtEpoch(3, domain_type, 2));
    try std.testing.expectEqualSlices(u8, try config.domain_cache.get(.heze, domain_type), try config.getDomainAtEpoch(3, domain_type, std.math.maxInt(u64)));
}

test "slot component durations derive from the slot duration" {
    const mainnet = @import("networks/mainnet.zig").chain_config;
    // slot duration, attestation due, gloas attestation due, proposer reorg cutoff
    inline for (.{
        .{ 12000, 4000, 3000, 2000 },
        .{ 6000, 2000, 1500, 1000 },
    }) |case| {
        const config = BeaconConfig.init(mainnet.merge(.{ .SLOT_DURATION_MS = case[0] }), @splat(0));
        try std.testing.expectEqual(case[0], config.getSlotDurationMs(.fulu));
        try std.testing.expectEqual(case[1], config.getAttestationDueMs(.fulu));
        try std.testing.expectEqual(case[2], config.getAttestationDueMs(.gloas));
        try std.testing.expectEqual(case[3], config.getProposerReorgCutoffMs(.fulu));
    }
}

test "getDomain matches independently computed domain bytes" {
    const mainnet = @import("networks/mainnet.zig");
    const b = @import("hex").hexToBytesComptime;
    const config = BeaconConfig.init(mainnet.chain_config, mainnet.genesis_validators_root);

    // domain_type || SHA256(fork_version || zero_bytes(28) || genesis_validators_root)[:28].
    // These vectors use the mainnet Altair version (0x01000000) and genesis validators root.
    const exit_domain = b(32, "0x04000000afcaaba0efab1ca832a15152469bb09bb84641c405171dfa2d3fb45f");
    const attester_domain = b(32, "0x01000000afcaaba0efab1ca832a15152469bb09bb84641c405171dfa2d3fb45f");
    try std.testing.expectEqualSlices(u8, &exit_domain, try config.getDomain(mainnet.chain_config.ALTAIR_FORK_EPOCH, DOMAIN_VOLUNTARY_EXIT, null));
    try std.testing.expectEqualSlices(u8, &attester_domain, try config.getDomain(mainnet.chain_config.ALTAIR_FORK_EPOCH, @import("constants").DOMAIN_BEACON_ATTESTER, null));
}

test "getDomainForVoluntaryExit selects the fork from the exit epoch before Deneb" {
    const mainnet = @import("networks/mainnet.zig");
    const config = BeaconConfig.init(mainnet.chain_config, mainnet.genesis_validators_root);
    const capella_epoch = mainnet.chain_config.CAPELLA_FORK_EPOCH;
    try std.testing.expectEqualSlices(u8, try config.domain_cache.get(.bellatrix, DOMAIN_VOLUNTARY_EXIT), try config.getDomainForVoluntaryExit(capella_epoch, capella_epoch - 1));
    try std.testing.expectEqualSlices(u8, try config.domain_cache.get(.capella, DOMAIN_VOLUNTARY_EXIT), try config.getDomainForVoluntaryExit(capella_epoch, capella_epoch));
}

test "blob parameters select latest active entry and share payload bounds" {
    const Epoch = @import("consensus_types").primitive.Epoch.Type;
    var chain = @import("networks/mainnet.zig").chain_config;
    chain.FULU_FORK_EPOCH = 100;
    chain.ELECTRA_FORK_EPOCH = 9;
    chain.DENEB_FORK_EPOCH = 0;
    chain.CAPELLA_FORK_EPOCH = 0;
    chain.BELLATRIX_FORK_EPOCH = 0;
    chain.ALTAIR_FORK_EPOCH = 0;
    chain.BLOB_SCHEDULE = &.{
        .{ .EPOCH = 200, .MAX_BLOBS_PER_BLOCK = 21 },
        .{ .EPOCH = 150, .MAX_BLOBS_PER_BLOCK = 15 },
    };
    const config = BeaconConfig.init(chain, @splat(0));
    for ([_]struct { epoch: Epoch, from: Epoch, count: u64 }{
        .{ .epoch = 100, .from = 9, .count = 9 },
        .{ .epoch = 149, .from = 9, .count = 9 },
        .{ .epoch = 150, .from = 150, .count = 15 },
        .{ .epoch = 199, .from = 150, .count = 15 },
        .{ .epoch = 200, .from = 200, .count = 21 },
    }) |case| {
        const params = config.getBlobParameters(case.epoch);
        try std.testing.expectEqual(case.from, params.epoch);
        try std.testing.expectEqual(case.count, params.max_blobs_per_block);
        try std.testing.expectEqual(case.count, config.getMaxBlobsPerBlock(case.epoch));
    }
}

test "computeDomain - domain type is first 4 bytes" {
    const fork_version = [4]u8{ 0x01, 0x00, 0x00, 0x00 };
    const genesis_root = @as([32]u8, @splat(0));
    var domain: [32]u8 = undefined;

    BeaconConfig.computeDomain(DOMAIN_VOLUNTARY_EXIT, fork_version, genesis_root, &domain);

    try std.testing.expectEqualSlices(u8, &DOMAIN_VOLUNTARY_EXIT, domain[0..4]);
}

test "computeDomain - different domain types produce different domains" {
    const constants = @import("constants");
    const fork_version = [4]u8{ 0x01, 0x00, 0x00, 0x00 };
    const genesis_root = @as([32]u8, @splat(0xAA));

    var domain_a: [32]u8 = undefined;
    var domain_b: [32]u8 = undefined;

    BeaconConfig.computeDomain(constants.DOMAIN_BEACON_PROPOSER, fork_version, genesis_root, &domain_a);
    BeaconConfig.computeDomain(constants.DOMAIN_BEACON_ATTESTER, fork_version, genesis_root, &domain_b);

    try std.testing.expect(!std.mem.eql(u8, &domain_a, &domain_b));
}

test "computeDomain - different fork versions produce different domains" {
    const DOMAIN_BEACON_PROPOSER = @import("constants").DOMAIN_BEACON_PROPOSER;
    const genesis_root = @as([32]u8, @splat(0xBB));

    var domain_a: [32]u8 = undefined;
    var domain_b: [32]u8 = undefined;
    const version_a = [4]u8{ 0x01, 0x00, 0x00, 0x00 };
    const version_b = [4]u8{ 0x02, 0x00, 0x00, 0x00 };

    BeaconConfig.computeDomain(DOMAIN_BEACON_PROPOSER, version_a, genesis_root, &domain_a);
    BeaconConfig.computeDomain(DOMAIN_BEACON_PROPOSER, version_b, genesis_root, &domain_b);

    try std.testing.expectEqualSlices(u8, domain_a[0..4], domain_b[0..4]);
    try std.testing.expect(!std.mem.eql(u8, domain_a[4..32], domain_b[4..32]));
}

test "computeForkDataRoot - different inputs produce different roots" {
    const genesis_root = @as([32]u8, @splat(0xDD));
    var root_a: [32]u8 = undefined;
    var root_b: [32]u8 = undefined;

    BeaconConfig.computeForkDataRoot([4]u8{ 0x01, 0x00, 0x00, 0x00 }, genesis_root, &root_a);
    BeaconConfig.computeForkDataRoot([4]u8{ 0x02, 0x00, 0x00, 0x00 }, genesis_root, &root_b);

    try std.testing.expect(!std.mem.eql(u8, &root_a, &root_b));
}

test "computeForkDataRoot - matches spec hash_tree_root(ForkData)" {
    const version = [4]u8{ 0x05, 0x00, 0x00, 0x01 };
    var genesis_root: [32]u8 = undefined;
    for (&genesis_root, 0..) |*b, i| b.* = @intCast(i);

    var expected: [32]u8 = undefined;
    var hasher = std.crypto.hash.sha2.Sha256.init(.{});
    hasher.update(&version);
    hasher.update(&@as([28]u8, @splat(0)));
    hasher.update(&genesis_root);
    hasher.final(&expected);

    var actual: [32]u8 = undefined;
    BeaconConfig.computeForkDataRoot(version, genesis_root, &actual);
    try std.testing.expectEqualSlices(u8, &expected, &actual);
}

test "computeDomain - mainnet deposit domain vector" {
    const constants = @import("constants");
    var domain: [32]u8 = undefined;
    BeaconConfig.computeDomain(constants.DOMAIN_DEPOSIT, .{ 0, 0, 0, 0 }, constants.ZERO_HASH, &domain);

    var expected: [32]u8 = undefined;
    _ = try std.fmt.hexToBytes(&expected, "03000000f5a5fd42d16a20302798ef6ed309979b43003d2320d9f0e8ea9831a9");
    try std.testing.expectEqualSlices(u8, &expected, &domain);
}

test "computeDomain - domain type followed by first 28 bytes of fork data root" {
    const constants = @import("constants");
    const version = [4]u8{ 0x06, 0x00, 0x00, 0x00 };
    const genesis_root: [32]u8 = @splat(0x4B);

    var fork_data_root: [32]u8 = undefined;
    BeaconConfig.computeForkDataRoot(version, genesis_root, &fork_data_root);
    var domain: [32]u8 = undefined;
    BeaconConfig.computeDomain(constants.DOMAIN_BEACON_BUILDER, version, genesis_root, &domain);

    try std.testing.expectEqualSlices(u8, &constants.DOMAIN_BEACON_BUILDER, domain[0..4]);
    try std.testing.expectEqualSlices(u8, fork_data_root[0..28], domain[4..32]);
}

test "computeDomain - matches domains served by BeaconConfig" {
    const preset = @import("preset").preset;
    const domain_type = @import("constants").DOMAIN_BEACON_PROPOSER;
    const genesis_root: [32]u8 = @splat(9);
    const chain = @import("networks/mainnet.zig").chain_config.merge(.{ .GLOAS_FORK_EPOCH = 1, .HEZE_FORK_EPOCH = 3 });
    const config = BeaconConfig.init(chain, genesis_root);

    for ([_]u64{ 0, 1, 3 }) |epoch| {
        const slot = epoch * preset.SLOTS_PER_EPOCH;
        var expected: [32]u8 = undefined;
        BeaconConfig.computeDomain(domain_type, config.forkInfo(slot).version, genesis_root, &expected);
        const actual = try config.getDomain(epoch, domain_type, slot);
        try std.testing.expectEqualSlices(u8, &expected, actual);
    }
}
