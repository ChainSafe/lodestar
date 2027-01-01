const std = @import("std");
const t = @import("local_state.zig");
const capabilities = @import("capabilities.zig");

test "local state validates metadata before fork digest and Fulu requirements" {
    var local: t.LocalState = .{
        .fork = .{ .fork = .fulu, .digest = .{ 1, 2, 3, 4 } },
        .metadata = .{ .syncnets = 0x10, .custody_group_count = 0 },
    };
    try std.testing.expectError(error.InvalidSyncnets, local.validate());
    local.metadata.syncnets = 0;
    try std.testing.expectError(error.InvalidCustodyCount, local.validate());
    local.metadata.custody_group_count = null;
    try std.testing.expectError(error.InvalidForkDigest, local.validate());
    local.status.fork_digest = local.fork.digest;
    try std.testing.expectError(error.MissingAvailability, local.validate());
    local.status.earliest_available_slot = 0;
    try std.testing.expectError(error.InvalidCustodyCount, local.validate());
    local.metadata.custody_group_count = 1;
    try local.validate();
}

test "peer control serving prerequisites follow receive protocols before Fulu" {
    var receive: capabilities.Set = .{};
    receive.insert(.{ .reqresp = .status_v1 });
    receive.insert(.{ .reqresp = .metadata_v2 });
    var local: t.LocalState = .{};
    try local.validateServing(receive);
    receive.insert(.{ .reqresp = .metadata_v3 });
    try std.testing.expectError(error.MissingCustodyAdvertisement, local.validateServing(receive));
    local.metadata.custody_group_count = 1;
    try local.validateServing(receive);
    receive.insert(.{ .reqresp = .status_v2 });
    try std.testing.expectError(error.MissingAvailability, local.validateServing(receive));
    local.status.earliest_available_slot = 0;
    try local.validateServing(receive);
    local.metadata.custody_group_count = 0;
    try std.testing.expectError(error.InvalidCustodyCount, local.validateServing(receive));
}

test "serving prerequisites take precedence over local state validation" {
    var receive: capabilities.Set = .{};
    receive.insert(.{ .reqresp = .status_v2 });
    receive.insert(.{ .reqresp = .metadata_v3 });
    var local: t.LocalState = .{ .fork = .{ .custody_groups = 0 } };
    try std.testing.expectError(error.MissingCustodyAdvertisement, local.validateServing(receive));
    local.metadata.custody_group_count = 1;
    try std.testing.expectError(error.MissingAvailability, local.validateServing(receive));
    local.status.earliest_available_slot = 0;
    try std.testing.expectError(error.InvalidForkContext, local.validateServing(receive));
}
