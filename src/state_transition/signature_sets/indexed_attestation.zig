const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const std = @import("std");
const Allocator = std.mem.Allocator;
const bls = @import("bls");
const PublicKey = bls.PublicKey;
const types = @import("consensus_types");
const Epoch = types.primitive.Epoch.Type;
const AttestationData = types.phase0.AttestationData.Type;
const BLSSignature = types.primitive.BLSSignature.Type;
const Root = types.primitive.Root.Type;
const BeaconConfig = @import("config").BeaconConfig;
const ForkSeq = @import("config").ForkSeq;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const ForkTypes = @import("fork_types").ForkTypes;
const c = @import("constants");
const pq = @import("../utils/pq.zig");
const computeSigningRoot = @import("../utils/signing_root.zig").computeSigningRoot;
const AggregatedSignatureSet = @import("../utils/signature_sets.zig").AggregatedSignatureSet;
const createAggregateSignatureSetFromComponents = @import("../utils/signature_sets.zig").createAggregateSignatureSetFromComponents;

pub fn getAttestationDataSigningRoot(config: *const BeaconConfig, state_epoch: Epoch, data: *const AttestationData, out: *[32]u8) !void {
    const domain = try config.getDomainAtEpoch(state_epoch, c.DOMAIN_BEACON_ATTESTER, data.target.epoch);

    try computeSigningRoot(types.phase0.AttestationData, data, domain, out);
}

/// Appends the claim that each of `attesting_indices` signed `data`.
pub fn appendAttestationClaims(
    allocator: Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    data: *const AttestationData,
    attesting_indices: []const u64,
    claims: *std.ArrayList(pq.Claim),
) !void {
    var signing_root: Root = undefined;
    try getAttestationDataSigningRoot(config, epoch_cache.epoch, data, &signing_root);
    try claims.ensureUnusedCapacity(allocator, attesting_indices.len);
    for (attesting_indices) |index| {
        const pubkey = epoch_cache.pubkey_cache.getXmssPubkey(io, index) orelse return error.PubkeyNotFound;
        claims.appendAssumeCapacity(.{ .public_key = pubkey, .message = signing_root });
    }
}

/// Consumer need to free the returned pubkeys array
pub fn getAttestationWithIndicesSignatureSet(
    allocator: Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    data: *const AttestationData,
    signature: BLSSignature,
    attesting_indices: []u64,
    diag: ?*Diagnostics,
) !AggregatedSignatureSet {
    const pubkeys = try allocator.alloc(PublicKey, attesting_indices.len);
    errdefer allocator.free(pubkeys);
    try epoch_cache.pubkey_cache.getParticipantPubkeys(io, attesting_indices, pubkeys, diag);

    var signing_root: Root = undefined;
    try getAttestationDataSigningRoot(config, epoch_cache.epoch, data, &signing_root);

    return createAggregateSignatureSetFromComponents(pubkeys, signing_root, signature);
}

/// Consumer need to free the returned pubkeys array
pub fn getIndexedAttestationSignatureSet(
    comptime fork: ForkSeq,
    allocator: Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    indexed_attestation: *const ForkTypes(fork).IndexedAttestation.Type,
    diag: ?*Diagnostics,
) !AggregatedSignatureSet {
    return try getAttestationWithIndicesSignatureSet(
        allocator,
        io,
        config,
        epoch_cache,
        &indexed_attestation.data,
        indexed_attestation.signature,
        indexed_attestation.attesting_indices.items,
        diag,
    );
}

test "getAttestationDataSigningRoot selects the domain from the target epoch" {
    const config = @import("config").mainnet.config;
    const state_epoch = config.chain.ELECTRA_FORK_EPOCH;
    inline for (.{
        .{ std.math.maxInt(Epoch), ForkSeq.electra },
        .{ state_epoch - 1, ForkSeq.deneb },
    }) |case| {
        var data = types.phase0.AttestationData.default_value;
        data.target.epoch = case[0];
        var expected: Root = undefined;
        try computeSigningRoot(types.phase0.AttestationData, &data, try config.domain_cache.get(case[1], c.DOMAIN_BEACON_ATTESTER), &expected);
        var actual: Root = undefined;
        try getAttestationDataSigningRoot(&config, state_epoch, &data, &actual);
        try std.testing.expectEqualSlices(u8, &expected, &actual);
    }
}
