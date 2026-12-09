const std = @import("std");
const ct = @import("consensus_types");
const envelope = @import("envelope.zig");

const testing = std.testing;
const Signed = ct.gloas.SignedExecutionPayloadEnvelope;

/// A signed envelope of `slot` and `root` whose payload carries one transaction of
/// `transaction` bytes that do not compress, the same for a `seed`.
pub fn serialized(allocator: std.mem.Allocator, slot: u64, root: [32]u8, transaction: usize, seed: u64) ![]u8 {
    var value = Signed.default_value;
    defer Signed.deinit(allocator, &value);
    value.message.payload.slot_number = slot;
    value.message.beacon_block_root = root;
    value.message.builder_index = 7;
    @memset(&value.signature, 0xcc);
    if (transaction > 0) {
        var bytes: std.ArrayList(u8) = .empty;
        errdefer bytes.deinit(allocator);
        try bytes.resize(allocator, transaction);
        var random = std.Random.DefaultPrng.init(seed);
        random.random().bytes(bytes.items);
        try value.message.payload.transactions.append(allocator, bytes);
    }
    const out = try allocator.alloc(u8, Signed.serializedSize(&value));
    std.debug.assert(Signed.serializeIntoBytes(&value, out) == out.len);
    return out;
}

test "the context of a serialized envelope is its payload's slot and its beacon block root" {
    const root: [32]u8 = @splat(0xab);
    for ([_]usize{ 0, 1, 40_000 }) |transaction| {
        const bytes = try serialized(testing.allocator, 0x0102030405060708, root, transaction, 1);
        defer testing.allocator.free(bytes);
        const named = envelope.context(bytes).?;
        try testing.expectEqual(@as(u64, 0x0102030405060708), named.slot);
        try testing.expectEqualSlices(u8, &root, &named.beacon_block_root);

        for (0..@min(bytes.len, 2_048)) |cut| {
            if (envelope.context(bytes[0..cut])) |cut_short| try testing.expectEqual(named.slot, cut_short.slot);
        }
        try testing.expect(envelope.context(bytes[0 .. Signed.fixed_end + 80]) == null);
        var bent = try testing.allocator.dupe(u8, bytes);
        defer testing.allocator.free(bent);
        for ([_]usize{ 0, Signed.fixed_end, Signed.fixed_end + 4 }) |at| {
            @memcpy(bent, bytes);
            std.mem.writeInt(u32, bent[at..][0..4], std.math.maxInt(u32), .little);
            try testing.expect(envelope.context(bent) == null);
            std.mem.writeInt(u32, bent[at..][0..4], 0, .little);
            try testing.expect(envelope.context(bent) == null);
        }
    }
    try testing.expect(envelope.context(&.{}) == null);
    var random = std.Random.DefaultPrng.init(7);
    var junk: [512]u8 = undefined;
    for (0..2_000) |_| {
        random.random().bytes(&junk);
        _ = envelope.context(junk[0..random.random().intRangeAtMost(usize, 0, junk.len)]);
    }
}
