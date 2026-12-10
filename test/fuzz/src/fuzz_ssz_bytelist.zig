// Fuzz target for SSZ ByteListType deserialization.
//
// Input format: [selector_byte] [ssz_data...]
//   selector 0x00 → ByteList(32)
//   selector 0x01 → ByteList(256)
//   selector 0x02 → ByteList(1024)
//
// Tests: variable-length byte sequence validation, length limits.

const std = @import("std");
const assert = std.debug.assert;
const ssz = @import("ssz");
pub const panic = @import("panic.zig").panic;

const selector_count: u32 = 3;
const fuzz_buffer_size: u32 = 64 * 1024 * 1024;

// Allocated at init: Zig's C backend writes out every byte of a static buffer.
var fuzz_buf: []u8 = &.{};

pub export fn zig_fuzz_init() callconv(.c) void {
    fuzz_buf = std.heap.page_allocator.alloc(u8, fuzz_buffer_size) catch @panic("OOM");
}

pub export fn zig_fuzz_test(
    buf: [*]const u8,
    len: usize,
) callconv(.c) void {
    // Precondition: need at least selector + 1 byte of data.
    if (len < 2) return;

    var fixed_buffer_allocator =
        std.heap.FixedBufferAllocator.init(fuzz_buf);
    const allocator = fixed_buffer_allocator.allocator();

    const selector = buf[0];
    const data = buf[1..len];

    switch (selector % selector_count) {
        0 => fuzzByteList(
            ssz.ByteListType(32),
            allocator,
            data,
        ),
        1 => fuzzByteList(
            ssz.ByteListType(256),
            allocator,
            data,
        ),
        2 => fuzzByteList(
            ssz.ByteListType(1024),
            allocator,
            data,
        ),
        else => unreachable,
    }
}

fn fuzzByteList(
    comptime ByteListT: type,
    allocator: std.mem.Allocator,
    data: []const u8,
) void {
    var value: ByteListT.Type = ByteListT.Type.empty;
    ByteListT.bytes.toValue(
        allocator,
        data,
        &value,
    ) catch return;

    // Postcondition: deserialized length within limit.
    assert(value.items.len <= ByteListT.limit);
    // Postcondition: round-trip size must match input.
    const serialized_size = ByteListT.value.serializedSize(&value);
    assert(serialized_size == data.len);

    // Round-trip invariant.
    const output = allocator.alloc(
        u8,
        serialized_size,
    ) catch return;
    const written = ByteListT.value.toBytes(
        &value,
        output,
    );
    assert(written == serialized_size);
    assert(std.mem.eql(u8, output, data));
}
