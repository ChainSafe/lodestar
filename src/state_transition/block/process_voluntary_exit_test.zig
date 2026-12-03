//! Tests for `process_voluntary_exit.zig`.

const types = @import("consensus_types");
const SignedVoluntaryExit = types.phase0.SignedVoluntaryExit.Type;
const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const processVoluntaryExit = @import("process_voluntary_exit.zig").processVoluntaryExit;
const TestCachedBeaconState = @import("../test_utils/root.zig").TestCachedBeaconState;
const Node = @import("persistent_merkle_tree").Node;
const getVoluntaryExitValidity = @import("process_voluntary_exit.zig").getVoluntaryExitValidity;

fn makeSignedVoluntaryExit(epoch: u64, validator_index: u64) SignedVoluntaryExit {
    return .{
        .message = .{
            .epoch = epoch,
            .validator_index = validator_index,
        },
        .signature = @as([96]u8, @splat(0)),
    };
}

test "getVoluntaryExitValidity covers valid and invalid exit conditions" {
    const allocator = std.testing.allocator;
    const pool_size = 180_000;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = pool_size });
    defer pool.deinit();

    var test_state = try TestCachedBeaconState.init(allocator, &pool, 256);
    defer test_state.deinit();

    const current_epoch = test_state.cached_state.epoch_cache.epoch;
    var state = test_state.cached_state.state.castToFork(.electra);
    var validators = try state.validators();

    // Validator 1: not active in current epoch
    var v1 = try validators.get(1);
    try v1.set("exit_epoch", 0);
    // Validator 2: already initiated exit
    var v2 = try validators.get(2);
    try v2.set("exit_epoch", current_epoch + 100);
    // Validator 3: not active long enough
    var v3 = try validators.get(3);
    try v3.set("activation_epoch", current_epoch);

    const cases = .{
        .{ current_epoch, @as(u64, 0), .valid },
        .{ current_epoch, @as(u64, 9999), .inactive },
        .{ current_epoch, @as(u64, 1), .inactive },
        .{ current_epoch, @as(u64, 2), .already_exited },
        .{ current_epoch + 1, @as(u64, 0), .early_epoch },
        .{ current_epoch, @as(u64, 3), .short_time_active },
    };

    inline for (cases) |tc| {
        const signed_exit = makeSignedVoluntaryExit(tc[0], tc[1]);
        const result = try getVoluntaryExitValidity(
            .electra,
            std.testing.io,
            test_state.config,
            test_state.cached_state.epoch_cache,
            state,
            &signed_exit,
            false,
            null,
        );
        try std.testing.expectEqual(tc[2], result);
    }

    const early_exit = makeSignedVoluntaryExit(current_epoch + 1, 0);
    var diag: Diagnostics = .{};
    try std.testing.expectError(error.InvalidVoluntaryExit, processVoluntaryExit(
        .electra,
        std.testing.io,
        test_state.config,
        test_state.cached_state.epoch_cache,
        state,
        &early_exit,
        false,
        &diag,
    ));
    var expected: [128]u8 = undefined;
    var actual: [128]u8 = undefined;
    try std.testing.expectEqualStrings(
        try std.fmt.bufPrint(&expected, "InvalidVoluntaryExit reason=early_epoch validator_index=0 exit_epoch={d} current_epoch={d}", .{ current_epoch + 1, current_epoch }),
        try std.fmt.bufPrint(&actual, "{f}", .{&diag.detail.?}),
    );
}
