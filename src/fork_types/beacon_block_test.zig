//! Tests for `beacon_block.zig`.

const std = @import("std");
const ForkSeq = @import("config").ForkSeq;
const ForkTypes = @import("fork_types.zig").ForkTypes;
const BeaconBlockBody = @import("beacon_block.zig").BeaconBlockBody;

test "hashTreeRootWithPayloadHeader matches hashTreeRoot" {
    const allocator = std.testing.allocator;
    inline for (.{ ForkSeq.bellatrix, ForkSeq.capella, ForkSeq.deneb, ForkSeq.electra, ForkSeq.fulu }) |f| {
        const Types = ForkTypes(f);
        var body: BeaconBlockBody(.full, f) = .{ .inner = Types.BeaconBlockBody.default_value };
        defer Types.BeaconBlockBody.value.deinit(allocator, &body.inner);

        body.inner.graffiti = @splat(9);
        body.inner.randao_reveal = @splat(10);
        const payload = &body.inner.execution_payload;
        payload.block_number = 42;
        try payload.extra_data.appendSlice(allocator, "extra");
        for ([_]usize{ 1, 33, 700 }) |len| {
            var tx: std.ArrayList(u8) = .empty;
            errdefer tx.deinit(allocator);
            try tx.appendNTimes(allocator, @intCast(len % 251), len);
            try payload.transactions.append(allocator, tx);
        }
        if (comptime f.gte(.capella)) {
            try payload.withdrawals.append(allocator, .{ .index = 1, .validator_index = 2, .address = @splat(3), .amount = 4 });
            try payload.withdrawals.append(allocator, .{ .index = 5, .validator_index = 6, .address = @splat(7), .amount = 8 });
        }

        var header = Types.ExecutionPayloadHeader.default_value;
        try body.executionPayload().createExecutionPayloadHeader(allocator, &header);
        defer Types.ExecutionPayloadHeader.value.deinit(allocator, &header);

        var expected: [32]u8 = undefined;
        var actual: [32]u8 = undefined;
        try body.hashTreeRoot(&expected);
        try body.hashTreeRootWithPayloadHeader(&header, &actual);
        try std.testing.expectEqualSlices(u8, &expected, &actual);
    }
}
