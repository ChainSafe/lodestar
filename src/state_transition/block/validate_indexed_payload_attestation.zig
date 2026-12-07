const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const bls = @import("bls");
const ForkTypes = @import("fork_types").ForkTypes;
const types = @import("consensus_types");
const ValidatorIndex = types.primitive.ValidatorIndex.Type;
const BeaconConfig = @import("config").BeaconConfig;
const ForkSeq = @import("config").ForkSeq;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const getIndexedPayloadAttestationSignatureSet = @import("../signature_sets/indexed_payload_attestation.zig").getIndexedPayloadAttestationSignatureSet;
const validateAggregatedSignatureSet = @import("../utils/signature_sets.zig").validateAggregatedSignatureSet;
const preset = @import("preset").preset;

/// The indices must obey the SSZ bound of `PTC_SIZE`.
pub fn validateIndexedPayloadAttestation(
    comptime fork: ForkSeq,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    indexed_payload_attestation: *const ForkTypes(fork).IndexedPayloadAttestation.Type,
    verify_signature: bool,
    diag: ?*Diagnostics,
) !void {
    const attesting_indices = indexed_payload_attestation.attesting_indices.items;

    std.debug.assert(attesting_indices.len <= preset.PTC_SIZE);
    if (attesting_indices.len == 0) try Diagnostics.fail(
        diag,
        error.InvalidPayloadAttestation,
        "slot={d} participants=0",
        .{indexed_payload_attestation.data.slot},
    );

    var prev: ValidatorIndex = 0;
    for (attesting_indices, 0..) |index, i| {
        if (i >= 1 and index < prev) {
            try Diagnostics.fail(
                diag,
                error.InvalidPayloadAttestation,
                "attesting_indices must be sorted position={d} previous={d} actual={d}",
                .{ i, prev, index },
            );
        }
        prev = index;
    }

    if (!verify_signature) return;

    var pubkeys_buf: [preset.PTC_SIZE]bls.PublicKey = undefined;
    const sig_set = try getIndexedPayloadAttestationSignatureSet(fork, io, config, epoch_cache, indexed_payload_attestation, pubkeys_buf[0..attesting_indices.len], diag);
    try validateAggregatedSignatureSet(&sig_set, indexed_payload_attestation.data.slot, error.InvalidPayloadAttestation, "payload_attestation.signature", diag);
}
