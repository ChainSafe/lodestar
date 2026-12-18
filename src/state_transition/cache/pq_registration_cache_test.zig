const std = @import("std");
const pq_registration_cache = @import("pq_registration_cache.zig");
const PqPubkeyRegistrants = pq_registration_cache.PqPubkeyRegistrants;
const PqRegistrationPositions = pq_registration_cache.PqRegistrationPositions;
const PqPubkey = @import("consensus_types").primitive.PQPubkey.Type;

fn registrantsOf(registrants: *PqPubkeyRegistrants, pq_pubkey: PqPubkey) ![]u64 {
    var out: std.ArrayListUnmanaged(u64) = .empty;
    errdefer out.deinit(std.testing.allocator);
    try registrants.getRegistrantsUnlocked(std.testing.allocator, pq_pubkey, &out);
    return out.toOwnedSlice(std.testing.allocator);
}

test "PqPubkeyRegistrants keeps every validator that registered a PQ public key once" {
    var registrants = PqPubkeyRegistrants.init(std.testing.allocator, std.testing.io);
    defer registrants.deinit();
    const key_a: PqPubkey = @splat(0xaa);
    const key_b: PqPubkey = @splat(0xbb);

    try registrants.addUnlocked(key_a, 3);
    try registrants.addUnlocked(key_a, 7);
    try registrants.addUnlocked(key_a, 3);
    try registrants.addUnlocked(key_b, 3);

    const of_a = try registrantsOf(&registrants, key_a);
    defer std.testing.allocator.free(of_a);
    std.mem.sort(u64, of_a, {}, std.sort.asc(u64));
    try std.testing.expectEqualSlices(u64, &.{ 3, 7 }, of_a);

    const of_b = try registrantsOf(&registrants, key_b);
    defer std.testing.allocator.free(of_b);
    try std.testing.expectEqualSlices(u64, &.{3}, of_b);

    const of_none = try registrantsOf(&registrants, @splat(0xcc));
    defer std.testing.allocator.free(of_none);
    try std.testing.expectEqual(@as(usize, 0), of_none.len);
}

test "PqPubkeyRegistrants clear drops registrants and starts a new generation" {
    var registrants = PqPubkeyRegistrants.init(std.testing.allocator, std.testing.io);
    defer registrants.deinit();
    const key: PqPubkey = @splat(0xaa);

    try registrants.addUnlocked(key, 1);
    const generation = registrants.generation;
    try registrants.clear(std.testing.io);

    try std.testing.expect(registrants.generation != generation);
    try std.testing.expectEqual(@as(usize, 0), registrants.countUnlocked());
    const of_key = try registrantsOf(&registrants, key);
    defer std.testing.allocator.free(of_key);
    try std.testing.expectEqual(@as(usize, 0), of_key.len);
}

test "PqRegistrationPositions clone extends to the validator count and keeps copies independent" {
    const allocator = std.testing.allocator;
    var positions = try PqRegistrationPositions.init(allocator, 6, 2);
    defer positions.deinit(allocator);

    try std.testing.expectEqual(@as(?usize, null), positions.get(5));
    try positions.set(5, 0);
    try positions.set(2, 1);
    try std.testing.expectEqual(@as(?usize, 0), positions.get(5));
    try std.testing.expectEqual(@as(?usize, 1), positions.get(2));
    try std.testing.expectEqual(@as(?usize, null), positions.get(3));
    try std.testing.expectEqual(@as(?usize, null), positions.get(6));
    try std.testing.expectError(error.PqRegistrationPositionOverflow, positions.set(6, 2));
    try std.testing.expectError(error.PqRegistrationPositionOverflow, positions.set(6, null));

    positions.registrants_generation = 4;
    var copy = try positions.clone(allocator, 8);
    defer copy.deinit(allocator);
    try std.testing.expectEqual(@as(usize, 8), copy.positions.len);
    try std.testing.expectEqual(@as(?usize, 0), copy.get(5));
    try std.testing.expectEqual(@as(?usize, 1), copy.get(2));
    try std.testing.expectEqual(@as(?usize, null), copy.get(6));
    try std.testing.expectEqual(@as(?usize, null), copy.get(7));
    try std.testing.expectEqual(@as(?u64, 4), copy.registrants_generation);
    try std.testing.expectEqual(@as(usize, 2), copy.registrations_len);

    try copy.set(5, null);
    try copy.set(7, 2);
    try std.testing.expectEqual(@as(?usize, null), copy.get(5));
    try std.testing.expectEqual(@as(?usize, 2), copy.get(7));
    try std.testing.expectEqual(@as(usize, 6), positions.positions.len);
    try std.testing.expectEqual(@as(?usize, 0), positions.get(5));
}

test "PqRegistrationPositions init is empty and clone at the same validator count copies exactly" {
    const allocator = std.testing.allocator;
    var positions = try PqRegistrationPositions.init(allocator, 3, 1);
    defer positions.deinit(allocator);
    try std.testing.expectEqual(@as(usize, 3), positions.positions.len);
    try std.testing.expectEqual(@as(?u64, null), positions.registrants_generation);
    try std.testing.expectEqual(@as(usize, 1), positions.registrations_len);
    for (0..3) |i| try std.testing.expectEqual(@as(?usize, null), positions.get(i));

    try positions.set(1, 0);
    var copy = try positions.clone(allocator, 3);
    defer copy.deinit(allocator);
    try std.testing.expectEqual(@as(usize, 3), copy.positions.len);
    try std.testing.expectEqualSlices(u32, positions.positions, copy.positions);
    try std.testing.expect(copy.positions.ptr != positions.positions.ptr);
}

test "PqRegistrationPositions set rejects a position that does not fit in u32" {
    const allocator = std.testing.allocator;
    var positions = try PqRegistrationPositions.init(allocator, 2, 0);
    defer positions.deinit(allocator);
    try positions.set(0, 7);
    try std.testing.expectError(error.PqRegistrationPositionOverflow, positions.set(0, std.math.maxInt(u32)));
    try std.testing.expectEqual(@as(?usize, 7), positions.get(0));
    try positions.set(1, std.math.maxInt(u32) - 1);
    try std.testing.expectEqual(@as(?usize, std.math.maxInt(u32) - 1), positions.get(1));
    try std.testing.expectEqual(@as(?usize, null), positions.get(std.math.maxInt(u64)));
}
