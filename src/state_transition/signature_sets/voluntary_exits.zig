const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const std = @import("std");
const BeaconConfig = @import("config").BeaconConfig;
const ForkSeq = @import("config").ForkSeq;
const ForkTypes = @import("fork_types").ForkTypes;
const BeaconState = @import("fork_types").BeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const SingleSignatureSet = @import("../utils/signature_sets.zig").SingleSignatureSet;
const types = @import("consensus_types");
const SignedVoluntaryExit = types.phase0.SignedVoluntaryExit.Type;
const computeSigningRoot = @import("../utils/signing_root.zig").computeSigningRoot;
const verifySingleSignatureSet = @import("../utils/signature_sets.zig").verifySingleSignatureSet;

pub fn verifyVoluntaryExitSignature(
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    signed_voluntary_exit: *const SignedVoluntaryExit,
    diag: ?*Diagnostics,
) !bool {
    const signature_set = try getVoluntaryExitSignatureSet(
        io,
        config,
        epoch_cache,
        signed_voluntary_exit,
        diag,
    );
    return try verifySingleSignatureSet(&signature_set);
}

pub fn getVoluntaryExitSignatureSet(
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    signed_voluntary_exit: *const SignedVoluntaryExit,
    diag: ?*Diagnostics,
) !SingleSignatureSet {
    const domain = try config.getDomainForVoluntaryExit(epoch_cache.epoch, signed_voluntary_exit.message.epoch);
    var signing_root: [32]u8 = undefined;
    try computeSigningRoot(types.phase0.VoluntaryExit, &signed_voluntary_exit.message, domain, &signing_root);

    return .{
        .pubkey = epoch_cache.pubkey_cache.getPubkey(io, signed_voluntary_exit.message.validator_index) orelse
            try Diagnostics.fail(
                diag,
                error.PubkeyNotFound,
                "epoch={d} validator_index={d}",
                .{ signed_voluntary_exit.message.epoch, signed_voluntary_exit.message.validator_index },
            ),
        .signing_root = signing_root,
        .signature = signed_voluntary_exit.signature,
    };
}

pub fn voluntaryExitsSignatureSets(
    allocator: std.mem.Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    voluntary_exits: []types.phase0.SignedVoluntaryExit.Type,
    out: *std.ArrayList(SingleSignatureSet),
) !void {
    for (voluntary_exits) |*signed_voluntary_exit| {
        const signature_set = try getVoluntaryExitSignatureSet(
            io,
            config,
            epoch_cache,
            signed_voluntary_exit,
            null,
        );
        try out.append(allocator, signature_set);
    }
}

test "getVoluntaryExitSignatureSet uses the Capella domain for the max exit epoch" {
    const allocator = std.testing.allocator;
    const Node = @import("persistent_merkle_tree").Node;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 180_000 });
    defer pool.deinit();
    var test_state = try @import("../test_utils/root.zig").TestCachedBeaconState.init(allocator, &pool, 256);
    defer test_state.deinit();
    const cached = test_state.cached_state;

    var signed_exit = types.phase0.SignedVoluntaryExit.default_value;
    signed_exit.message.epoch = std.math.maxInt(u64);
    const signature_set = try getVoluntaryExitSignatureSet(std.testing.io, cached.config, cached.epoch_cache, &signed_exit, null);

    var expected: [32]u8 = undefined;
    const domain = try cached.config.domain_cache.get(.capella, @import("constants").DOMAIN_VOLUNTARY_EXIT);
    try computeSigningRoot(types.phase0.VoluntaryExit, &signed_exit.message, domain, &expected);
    try std.testing.expectEqualSlices(u8, &expected, &signature_set.signing_root);
}
