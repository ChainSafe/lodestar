const std = @import("std");
const seacast = @import("seacast");
const chain_mirror = @import("chain_mirror.zig");
const mirror_test = @import("chain_mirror_test.zig");
const DevnetFirstSeenDomain = @import("devnet_domain.zig").DevnetFirstSeenDomain;

const testing = std.testing;
const payload = seacast.eth.payload;
const ValidationResult = seacast.ValidationResult;

fn context(slot: u64, root: u8) [payload.context_bytes]u8 {
    const named: payload.Context = .{ .slot = slot, .beacon_block_root = @splat(root) };
    return named.toBytes();
}

fn groupOf(byte: u8) seacast.GroupId {
    return payload.topicGroup(payload.payload_type, @splat(byte));
}

test "the first groups seen for a live slot are authentic and no others" {
    var config = mirror_test.config;
    config.mode = .devnet_first_seen;
    var mirror = try chain_mirror.ChainMirror.init(testing.allocator, config);
    defer mirror.deinit(testing.allocator);
    var domain: DevnetFirstSeenDomain = .{ .chain = &mirror };
    const header: [32]u8 = @splat(0);

    try testing.expectEqual(ValidationResult.ignore, domain.authenticate(&groupOf(1), &header, &context(10, 1)));
    try testing.expect(!domain.authenticable(&groupOf(1)));
    mirror.setNow(mirror_test.inSlot(10, 0));
    // A group not seen may be asked for while the wall slot has room for it.
    try testing.expect(domain.authenticable(&groupOf(1)) and mirror.admits());
    try testing.expectEqual(ValidationResult.accept, domain.authenticate(&groupOf(1), &header, &context(10, 1)));
    try testing.expectEqual(ValidationResult.accept, domain.authenticate(&groupOf(1), &header, &context(10, 7)));
    try testing.expectEqual(ValidationResult.accept, domain.authenticate(&groupOf(2), &header, &context(10, 1)));
    try testing.expectEqual(ValidationResult.ignore, domain.authenticate(&groupOf(3), &header, &context(10, 1)));
    try testing.expect(domain.authenticable(&groupOf(1)) and domain.authenticable(&groupOf(2)) and !domain.authenticable(&groupOf(3)));
    try testing.expect(!mirror.admits());
    try testing.expectEqual(ValidationResult.accept, domain.authenticate(&groupOf(3), &header, &context(11, 1)));
    try testing.expectEqual(mirror.deadline(10).?, domain.deadline(&groupOf(1), &context(10, 1)).at);

    for ([_]u64{ 8, 12, std.math.maxInt(u64) }) |slot| {
        try testing.expectEqual(ValidationResult.ignore, domain.authenticate(&groupOf(4), &header, &context(slot, 1)));
        try testing.expect(domain.deadline(&groupOf(4), &context(slot, 1)) == .outside);
    }
    try testing.expect(!domain.authenticable(&groupOf(4)));

    mirror.installBlock(@splat(9), 10, null);
    try testing.expectEqual(ValidationResult.reject, domain.authenticate(&groupOf(5), &header, &context(9, 9)));
    try testing.expectEqual(ValidationResult.reject, domain.authenticate(&groupOf(1), &header, &context(11, 9)));
    try testing.expectEqual(ValidationResult.accept, domain.authenticate(&groupOf(5), &header, &context(9, 8)));

    try testing.expectEqual(ValidationResult.reject, domain.authenticate(&groupOf(6), &header, context(9, 8)[0..39]));
    try testing.expectEqual(ValidationResult.reject, domain.authenticate(&groupOf(6), &header, &.{}));
    try testing.expect(domain.deadline(&groupOf(6), &.{}) == .outside);
    var other = groupOf(1);
    other.index = 1;
    try testing.expectEqual(ValidationResult.reject, domain.authenticate(&other, &header, &context(10, 1)));
    try testing.expect(!domain.authenticable(&other));
    other = groupOf(1);
    other.type_id = 1;
    try testing.expectEqual(ValidationResult.reject, domain.authenticate(&other, &header, &context(10, 1)));
    try testing.expect(!domain.authenticable(&other));
}
