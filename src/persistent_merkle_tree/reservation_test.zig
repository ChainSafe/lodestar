const std = @import("std");
const Reservation = @import("Reservation.zig");

test "Reservation - commits in place and reads zero until written" {
    const page_size = std.heap.pageSize();
    var reservation = try Reservation.init(8 * page_size + 1);
    defer reservation.deinit();
    try std.testing.expectEqual(9 * page_size, reservation.memory.len);
    const address = reservation.memory.ptr;

    // an unaligned range commits every page it overlaps
    try reservation.commit(page_size + 1, 3 * page_size - 1);
    const first = reservation.memory[page_size .. 3 * page_size];
    try std.testing.expect(std.mem.allEqual(u8, first, 0));
    @memset(first, 0xaa);

    // committing again, or next to it, keeps what was written
    try reservation.commit(2 * page_size, 5 * page_size);
    try std.testing.expect(std.mem.allEqual(u8, first, 0xaa));
    try std.testing.expect(std.mem.allEqual(u8, reservation.memory[3 * page_size .. 5 * page_size], 0));
    try std.testing.expectEqual(address, reservation.memory.ptr);

    try reservation.commit(page_size, page_size);
}
