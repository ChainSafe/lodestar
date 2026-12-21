const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const ForkSeq = @import("config").ForkSeq;
const BeaconConfig = @import("config").BeaconConfig;
const preset = @import("preset").preset;
const ForkTypes = @import("fork_types").ForkTypes;
const BeaconState = @import("fork_types").BeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const validateAggregatedSignatureSet = @import("../utils/signature_sets.zig").validateAggregatedSignatureSet;
const getIndexedAttestationSignatureSet = @import("../signature_sets/indexed_attestation.zig").getIndexedAttestationSignatureSet;
const c = @import("constants");
const types = @import("consensus_types");
const pq = @import("../utils/pq.zig");
const computeSigningRoot = @import("../utils/signing_root.zig").computeSigningRoot;
const computeStartSlotAtEpoch = @import("../utils/epoch.zig").computeStartSlotAtEpoch;

pub fn validateIndexedAttestation(
    comptime fork: ForkSeq,
    allocator: std.mem.Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    state: *BeaconState(fork),
    indexed_attestation: *const ForkTypes(fork).IndexedAttestation.Type,
    verify_signature: bool,
    comptime invalid: anytype,
    comptime field: []const u8,
    diag: ?*Diagnostics,
) !void {
    errdefer Diagnostics.fallback(
        diag,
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
    const validators_count = try state.validatorsCount();
    if (highest >= validators_count) {
        try Diagnostics.fail(diag, invalid, field ++ ".attesting_indices validator_index={d} validator_count={d}", .{ highest, validators_count });
    }
    if (comptime fork.gte(.izar)) {
        // [Modified in PQ:EIP8530:EIP8558] One XMSS signature for each index, in the same order.
        // The count is checked even when signatures are not verified.
        const signatures = indexed_attestation.signature.items;
        if (signatures.len != indices.len) {
            try Diagnostics.fail(diag, invalid, field ++ ".signature indices={d} signatures={d}", .{ indices.len, signatures.len });
        }
        if (!verify_signature) return;
        const domain = try config.getDomain(epoch_cache.epoch, c.DOMAIN_BEACON_ATTESTER, computeStartSlotAtEpoch(indexed_attestation.data.target.epoch));
        var signing_root: [32]u8 = undefined;
        try computeSigningRoot(types.phase0.AttestationData, &indexed_attestation.data, domain, &signing_root);
        // The keys come from the state, as an attester slashing can name exited validators and the shared cache holds the
        // key of the branches where a validator is active
        var validators = try state.validators();
        for (indices, signatures) |index, *signature| {
            var validator: ForkTypes(fork).Validator.Type = undefined;
            try validators.getValue(@intCast(index), &validator);
            if (!pq.xmssVerify(&validator.pubkey, &signing_root, signature)) {
                try Diagnostics.fail(diag, invalid, field ++ ".signature validator_index={d}", .{index});
            }
        }
        return;
    }
    if (!verify_signature) return;

    const signature_set = try getIndexedAttestationSignatureSet(fork, allocator, io, config, epoch_cache, indexed_attestation, diag);
    defer allocator.free(signature_set.pubkeys);
    try validateAggregatedSignatureSet(&signature_set, indexed_attestation.data.slot, invalid, field ++ ".signature", diag);
}
