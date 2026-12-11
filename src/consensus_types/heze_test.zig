const std = @import("std");
const heze = @import("heze.zig");
const gloas = @import("gloas.zig");

test "Heze preserves generalized indices across removed and added fields" {
    inline for (.{ "eth1_data", "eth1_data_votes", "eth1_deposit_index", "deposit_requests_start_index" }) |field| {
        try std.testing.expect(comptime !heze.BeaconState.hasField(field));
    }
    inline for (.{ "validator_pq_registrations", "builder_pq_registrations" }) |field| {
        try std.testing.expect(comptime heze.BeaconState.hasField(field));
        try std.testing.expect(comptime heze.ExecutionRequests.hasField(field));
    }
    try std.testing.expect(comptime heze.ExecutionRequests.hasField("sweep_thresholds"));
    inline for (heze.BeaconState.fields) |field| {
        if (comptime gloas.BeaconState.hasField(field.name)) {
            try std.testing.expectEqual(comptime gloas.BeaconState.getFieldGindex(field.name), comptime heze.BeaconState.getFieldGindex(field.name));
        }
    }
    inline for (heze.ExecutionRequests.fields) |field| {
        if (comptime gloas.ExecutionRequests.hasField(field.name)) {
            try std.testing.expectEqual(comptime gloas.ExecutionRequests.getFieldGindex(field.name), comptime heze.ExecutionRequests.getFieldGindex(field.name));
        }
    }
    try std.testing.expect(comptime !heze.BeaconBlockBody.hasField("eth1_data"));
    try std.testing.expect(comptime !heze.BeaconBlockBody.hasField("deposits"));
    inline for (heze.BeaconBlockBody.fields) |field| {
        try std.testing.expectEqual(comptime gloas.BeaconBlockBody.getFieldGindex(field.name), comptime heze.BeaconBlockBody.getFieldGindex(field.name));
    }
}
