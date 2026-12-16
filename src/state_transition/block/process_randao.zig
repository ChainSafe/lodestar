const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const BeaconConfig = @import("config").BeaconConfig;
const ForkSeq = @import("config").ForkSeq;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const BeaconState = @import("fork_types").BeaconState;
const BlockType = @import("fork_types").BlockType;
const BeaconBlockBody = @import("fork_types").BeaconBlockBody;
const getRandaoMix = @import("../utils/seed.zig").getRandaoMix;
const verifyRandaoSignature = @import("../signature_sets/randao.zig").verifyRandaoSignature;
const Sha256 = std.crypto.hash.sha2.Sha256;
const c = @import("constants");
const pq = @import("../utils/pq.zig");

pub fn processRandao(
    comptime fork: ForkSeq,
    io: std.Io,
    beacon_config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    state: *BeaconState(fork),
    comptime block_type: BlockType,
    body: *const BeaconBlockBody(block_type, fork),
    proposer_idx: u64,
    verify_signature: bool,
    diag: ?*Diagnostics,
) !void {
    const epoch = epoch_cache.epoch;
    const randao_reveal = body.randaoReveal();
    if (comptime fork.gte(.izar)) return processVrfRandao(epoch, state, randao_reveal, proposer_idx, diag);

    errdefer Diagnostics.fallback(diag, "operation=process_randao proposer_index={d} epoch={d}", .{ proposer_idx, epoch });
    // verify RANDAO reveal
    if (verify_signature) {
        errdefer Diagnostics.fallback(diag, "operation=verify_randao proposer_index={d} epoch={d}", .{ proposer_idx, epoch });
        if (!try verifyRandaoSignature(
            io,
            beacon_config,
            epoch_cache,
            randao_reveal,
            try state.slot(),
            proposer_idx,
            diag,
        )) {
            try Diagnostics.fail(
                diag,
                error.InvalidRandaoSignature,
                "proposer_index={d} epoch={d}",
                .{ proposer_idx, epoch },
            );
        }
    }

    // mix in RANDAO reveal
    var randao_reveal_digest: [32]u8 = undefined;
    Sha256.hash(randao_reveal, &randao_reveal_digest, .{});

    var randao_mix: [32]u8 = undefined;
    const current_mix = try getRandaoMix(fork, state, epoch);
    xor(current_mix, &randao_reveal_digest, &randao_mix);
    try state.setRandaoMix(epoch, &randao_mix);
}

/// [Modified in PQ:EIP8530] The RANDAO reveal is the proposer's VRF proof for the slot: the secret
/// that the leaf at the slot of the tree under its VRF root commits to. It is checked whatever the
/// signature verification options, since it is no signature.
fn processVrfRandao(
    epoch: u64,
    state: *BeaconState(.izar),
    proof: *const pq.VrfProof,
    proposer_idx: u64,
    diag: ?*Diagnostics,
) !void {
    var validators = try state.validators();
    var proposer = try validators.getReadonly(@intCast(proposer_idx));
    var vrf_root: pq.VrfValue = undefined;
    try proposer.getValue(undefined, "vrf_root", &vrf_root);
    const slot = try state.slot();
    if (!pq.isValidVrfProof(&vrf_root, slot, proof)) try Diagnostics.fail(
        diag,
        error.InvalidVrfProof,
        "proposer_index={d} slot={d}",
        .{ proposer_idx, slot },
    );

    const prev_randao = try getRandaoMix(.izar, state, epoch);
    var mix: [32]u8 = undefined;
    var hasher = Sha256.init(.{});
    hasher.update(prev_randao);
    hasher.update(&proof[0]);
    hasher.update(&c.DOMAIN_RANDAO);
    hasher.final(&mix);
    try state.setRandaoMix(epoch, &mix);
}

fn xor(a: *const [32]u8, b: *const [32]u8, out: *[32]u8) void {
    inline for (a, b, out) |a_i, b_i, *out_i| {
        out_i.* = a_i ^ b_i;
    }
}
