const std = @import("std");
const Node = @import("persistent_merkle_tree").Node;
const ct = @import("consensus_types");
const c = @import("constants");
const preset = @import("preset").preset;
const test_utils = @import("../test_utils/root.zig");
const HezeTestState = test_utils.HezeTestState;
const ValidatorSpec = test_utils.HezeValidatorSpec;
const interopPubkey = @import("../test_utils/heze_state.zig").interopPubkey;
const getSweepThreshold = @import("../utils/validator.zig").getSweepThreshold;
const processSetSweepThresholdRequest = @import("process_set_sweep_threshold_request.zig").processSetSweepThresholdRequest;
const applyParentExecutionPayload = @import("process_parent_execution_payload.zig").applyParentExecutionPayload;
const PqRegistrationPositionsCache = @import("../cache/pq_registration_cache.zig").PqRegistrationPositionsCache;

const eth = preset.EFFECTIVE_BALANCE_INCREMENT;
const address: [20]u8 = @splat(0x11);

const Case = struct {
    name: []const u8,
    spec: ValidatorSpec = .{ .balance = 64 * eth },
    source_address: [20]u8 = address,
    known_pubkey: bool = true,
    threshold: u64,
    expected: u64,
};

test "processSetSweepThresholdRequest sets a valid threshold and ignores invalid requests" {
    const allocator = std.testing.allocator;
    const cases = [_]Case{
        .{ .name = "valid", .threshold = 1000 * eth, .expected = 1000 * eth },
        .{ .name = "valid at minimum", .spec = .{ .balance = 32 * eth }, .threshold = 32 * eth, .expected = 32 * eth },
        .{ .name = "valid at default", .spec = .{ .threshold_increments = 100, .balance = 64 * eth }, .threshold = 2048 * eth, .expected = 2048 * eth },
        .{ .name = "valid above default", .threshold = 2049 * eth, .expected = 2049 * eth },
        .{ .name = "valid at maximum", .threshold = 8192 * eth, .expected = 8192 * eth },
        .{ .name = "equal to balance", .threshold = 64 * eth, .expected = 64 * eth },
        .{ .name = "unknown pubkey", .known_pubkey = false, .threshold = 1000 * eth, .expected = 2048 * eth },
        .{ .name = "eth1 credentials", .spec = .{ .prefix = c.ETH1_ADDRESS_WITHDRAWAL_PREFIX, .balance = 32 * eth }, .threshold = 1000 * eth, .expected = 32 * eth },
        .{ .name = "wrong source address", .source_address = @splat(0x22), .threshold = 1000 * eth, .expected = 2048 * eth },
        .{ .name = "exiting", .spec = .{ .balance = 64 * eth, .exit_epoch = 10 }, .threshold = 1000 * eth, .expected = 2048 * eth },
        .{ .name = "below balance", .threshold = 63 * eth, .expected = 2048 * eth },
        .{ .name = "not a multiple of the increment", .threshold = 1000 * eth + 1, .expected = 2048 * eth },
        .{ .name = "below minimum", .spec = .{ .balance = 16 * eth }, .threshold = 31 * eth, .expected = 2048 * eth },
        .{ .name = "above maximum", .threshold = 8193 * eth, .expected = 2048 * eth },
    };

    for (cases) |case| {
        var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 350_000 });
        defer pool.deinit();
        var fixture: HezeTestState = undefined;
        try fixture.init(allocator, &pool, 0, &.{case.spec});
        defer fixture.deinit();

        const request: ct.heze.SetSweepThresholdRequest.Type = .{
            .source_address = case.source_address,
            .validator_pubkey = if (case.known_pubkey) try interopPubkey(0) else @splat(0x99),
            .threshold = case.threshold,
        };
        try processSetSweepThresholdRequest(.heze, std.testing.io, fixture.epoch_cache, fixture.state(), &request);

        const creds = try fixture.credentials(0);
        std.testing.expectEqual(case.expected, getSweepThreshold(&creds)) catch |err| {
            std.debug.print("case: {s}\n", .{case.name});
            return err;
        };
        try std.testing.expectEqualSlices(u8, &address, creds[12..32]);
    }
}

test "applyParentExecutionPayload processes sweep threshold requests after PQ registrations" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 350_000 });
    defer pool.deinit();
    var fixture: HezeTestState = undefined;
    try fixture.init(allocator, &pool, 2 * preset.SLOTS_PER_EPOCH + 1, &.{ .{ .balance = 64 * eth }, .{ .prefix = c.ETH1_ADDRESS_WITHDRAWAL_PREFIX } });
    defer fixture.deinit();
    const state = fixture.state();
    var header = try state.latestBlockHeader();
    try header.set("slot", 2 * preset.SLOTS_PER_EPOCH);

    var requests = ct.heze.ExecutionRequests.default_value;
    defer ct.heze.ExecutionRequests.value.deinit(allocator, &requests);
    // Switching validator 1 to compounding first lets its request in the same payload apply
    try requests.consolidations.append(allocator, .{
        .source_address = address,
        .source_pubkey = try interopPubkey(1),
        .target_pubkey = try interopPubkey(1),
    });
    try requests.sweep_thresholds.appendSlice(allocator, &.{
        .{ .source_address = address, .validator_pubkey = try interopPubkey(0), .threshold = 100 * eth },
        .{ .source_address = address, .validator_pubkey = try interopPubkey(1), .threshold = 40 * eth },
        // A later request in the same payload overwrites an earlier one
        .{ .source_address = address, .validator_pubkey = try interopPubkey(0), .threshold = 200 * eth },
    });
    var pq_registration_positions: PqRegistrationPositionsCache = .{ .allocator = allocator };
    defer pq_registration_positions.deinit();
    try applyParentExecutionPayload(.heze, allocator, std.testing.io, &fixture.config, fixture.epoch_cache, state, &pq_registration_positions, &requests, null);

    try std.testing.expectEqual(200 * eth, getSweepThreshold(&try fixture.credentials(0)));
    try std.testing.expectEqual(40 * eth, getSweepThreshold(&try fixture.credentials(1)));
}
