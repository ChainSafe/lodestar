const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const ForkSeq = @import("config").ForkSeq;
const BeaconConfig = @import("config").BeaconConfig;
const preset = @import("preset").preset;
const ForkTypes = @import("fork_types").ForkTypes;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const validateAggregatedSignatureSet = @import("../utils/signature_sets.zig").validateAggregatedSignatureSet;
const getIndexedAttestationSignatureSet = @import("../signature_sets/indexed_attestation.zig").getIndexedAttestationSignatureSet;

pub fn validateIndexedAttestation(
    comptime fork: ForkSeq,
    allocator: std.mem.Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    validators_count: usize,
    indexed_attestation: *const ForkTypes(fork).IndexedAttestation.Type,
    verify_signature: bool,
    comptime invalid: anytype,
    comptime field: []const u8,
    diag: ?*Diagnostics,
) !void {
    errdefer |err| Diagnostics.fallback(
        diag,
        err,
        field ++ " slot={d} participants={d}",
        .{ indexed_attestation.data.slot, indexed_attestation.attesting_indices.items.len },
    );
    const indices = indexed_attestation.attesting_indices.items;
    const max_indices = if (fork.gte(.electra))
        preset.MAX_VALIDATORS_PER_COMMITTEE * preset.MAX_COMMITTEES_PER_SLOT
    else
        preset.MAX_VALIDATORS_PER_COMMITTEE;

    if (indices.len == 0 or indices.len > max_indices) {
        try Diagnostics.fail(diag, invalid, field ++ ".attesting_indices min=1 max={d} actual={d}", .{ max_indices, indices.len });
    }
    for (indices[1..], indices[0 .. indices.len - 1], 1..) |index, previous, i| {
        if (index <= previous) {
            try Diagnostics.fail(diag, invalid, field ++ ".attesting_indices must increase position={d} previous={d} actual={d}", .{ i, previous, index });
        }
    }
    const highest = indices[indices.len - 1];
    if (highest >= validators_count) {
        try Diagnostics.fail(diag, invalid, field ++ ".attesting_indices validator_index={d} validator_count={d}", .{ highest, validators_count });
    }
    if (!verify_signature) return;

    const signature_set = try getIndexedAttestationSignatureSet(fork, allocator, io, config, epoch_cache, indexed_attestation, diag);
    defer allocator.free(signature_set.pubkeys);
    try validateAggregatedSignatureSet(&signature_set, indexed_attestation.data.slot, invalid, field ++ ".signature", diag);
}
