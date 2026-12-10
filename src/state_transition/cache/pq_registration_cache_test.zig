const std = @import("std");
const pq_registration_cache = @import("pq_registration_cache.zig");
const PqPubkeyRegistrants = pq_registration_cache.PqPubkeyRegistrants;
const PqRegistrationPositions = pq_registration_cache.PqRegistrationPositions;
const PqPubkey = pq_registration_cache.PqPubkey;

fn registrantsOf(registrants: *PqPubkeyRegistrants, pq_pubkey: PqPubkey) ![]u64 {
    var out: std.ArrayListUnmanaged(u64) = .empty;
    errdefer out.deinit(std.testing.allocator);
    try registrants.getRegistrants(std.testing.allocator, std.testing.io, pq_pubkey, &out);
    return out.toOwnedSlice(std.testing.allocator);
}

test "PqPubkeyRegistrants keeps every validator that registered a PQ public key once" {
    var registrants = PqPubkeyRegistrants.init(std.testing.allocator, std.testing.io);
    defer registrants.deinit();
    const key_a: PqPubkey = @splat(0xaa);
    const key_b: PqPubkey = @splat(0xbb);

    try registrants.add(std.testing.io, key_a, 3);
    try registrants.add(std.testing.io, key_a, 7);
    try registrants.add(std.testing.io, key_a, 3);
    try registrants.add(std.testing.io, key_b, 3);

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

    try registrants.add(std.testing.io, key, 1);
    const generation = registrants.currentGeneration(std.testing.io);
    try registrants.clear(std.testing.io);

    try std.testing.expect(registrants.currentGeneration(std.testing.io) != generation);
    const of_key = try registrantsOf(&registrants, key);
    defer std.testing.allocator.free(of_key);
    try std.testing.expectEqual(@as(usize, 0), of_key.len);
}

test "PqRegistrationPositions grows on set and keeps copies independent" {
    const allocator = std.testing.allocator;
    var positions: PqRegistrationPositions = .{};
    defer positions.deinit(allocator);

    try std.testing.expectEqual(@as(?usize, null), positions.get(5));
    try positions.set(allocator, 5, 0);
    try positions.set(allocator, 2, 1);
    try positions.set(allocator, 1_000, null);
    try std.testing.expectEqual(@as(usize, 6), positions.positions.items.len);
    try std.testing.expectEqual(@as(?usize, 0), positions.get(5));
    try std.testing.expectEqual(@as(?usize, 1), positions.get(2));
    try std.testing.expectEqual(@as(?usize, null), positions.get(3));

    positions.seeded_generation = 4;
    var copy = try positions.clone(allocator);
    defer copy.deinit(allocator);
    try copy.set(allocator, 5, null);
    try std.testing.expectEqual(@as(?usize, null), copy.get(5));
    try std.testing.expectEqual(@as(?usize, 0), positions.get(5));
    try std.testing.expectEqual(@as(?u64, 4), copy.seeded_generation);
}
