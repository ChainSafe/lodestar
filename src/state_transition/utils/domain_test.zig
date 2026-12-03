//! Tests for `domain.zig`.

const std = @import("std");
const types = @import("consensus_types");
const Domain = types.primitive.Domain.Type;
const Root = types.primitive.Root.Type;
const Fork = types.phase0.Fork.Type;
const testing = std.testing;
const constants = @import("constants");
const DOMAIN_BEACON_PROPOSER = constants.DOMAIN_BEACON_PROPOSER;
const DOMAIN_BEACON_ATTESTER = constants.DOMAIN_BEACON_ATTESTER;
const DOMAIN_VOLUNTARY_EXIT = constants.DOMAIN_VOLUNTARY_EXIT;
const domain_mod = @import("domain.zig");
const computeDomain = domain_mod.computeDomain;
const computeForkDataRoot = domain_mod.computeForkDataRoot;
const forkVersion = domain_mod.forkVersion;

test "computeDomain and computeForkDataRoot separate domain types and fork versions" {
    const version_a = [4]u8{ 0x01, 0x00, 0x00, 0x00 };
    const version_b = [4]u8{ 0x02, 0x00, 0x00, 0x00 };
    const genesis_root = @as([32]u8, @splat(0xAA));

    var exit_domain: Domain = undefined;
    try computeDomain(DOMAIN_VOLUNTARY_EXIT, version_a, @as([32]u8, @splat(0)), &exit_domain);
    try testing.expectEqualSlices(u8, &DOMAIN_VOLUNTARY_EXIT, exit_domain[0..4]);

    var proposer_a: Domain = undefined;
    var attester_a: Domain = undefined;
    var proposer_b: Domain = undefined;
    try computeDomain(DOMAIN_BEACON_PROPOSER, version_a, genesis_root, &proposer_a);
    try computeDomain(DOMAIN_BEACON_ATTESTER, version_a, genesis_root, &attester_a);
    try computeDomain(DOMAIN_BEACON_PROPOSER, version_b, genesis_root, &proposer_b);

    try testing.expect(!std.mem.eql(u8, &proposer_a, &attester_a));
    try testing.expectEqualSlices(u8, proposer_a[0..4], proposer_b[0..4]);
    try testing.expect(!std.mem.eql(u8, proposer_a[4..32], proposer_b[4..32]));

    var root_a: Root = undefined;
    var root_b: Root = undefined;
    try computeForkDataRoot(version_a, @as([32]u8, @splat(0xDD)), &root_a);
    try computeForkDataRoot(version_b, @as([32]u8, @splat(0xDD)), &root_b);
    try testing.expect(!std.mem.eql(u8, &root_a, &root_b));
}

test "forkVersion selects previous or current version by epoch" {
    const fork: Fork = .{
        .previous_version = [4]u8{ 0x01, 0x00, 0x00, 0x00 },
        .current_version = [4]u8{ 0x02, 0x00, 0x00, 0x00 },
        .epoch = 100,
    };
    try testing.expectEqualSlices(u8, &fork.previous_version, &forkVersion(fork, 99));
    try testing.expectEqualSlices(u8, &fork.current_version, &forkVersion(fork, 100));
    try testing.expectEqualSlices(u8, &fork.current_version, &forkVersion(fork, 200));
}
