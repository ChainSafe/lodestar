// Fuzz target for signed beacon block deserialization across forks.
//
// Input format: [selector_byte] [ssz_data...]
//   The selector picks an entry of `block_types`, in fork order.
//
// Invariants for every accepted input:
//   - serialize(deserialize(data)) == data
//   - the root computed from the value equals the root computed from the bytes

const std = @import("std");
const assert = std.debug.assert;
const ct = @import("consensus_types");
pub const panic = @import("panic.zig").panic;

const fuzz_buffer_size: u32 = 64 * 1024 * 1024;

// Allocated at init: Zig's C backend writes out every byte of a static buffer.
var fuzz_buf: []u8 = &.{};

const block_types = .{
    ct.phase0.SignedBeaconBlock,
    ct.altair.SignedBeaconBlock,
    ct.bellatrix.SignedBeaconBlock,
    ct.bellatrix.SignedBlindedBeaconBlock,
    ct.capella.SignedBeaconBlock,
    ct.capella.SignedBlindedBeaconBlock,
    ct.deneb.SignedBeaconBlock,
    ct.deneb.SignedBlindedBeaconBlock,
    ct.electra.SignedBeaconBlock,
    ct.electra.SignedBlindedBeaconBlock,
    ct.fulu.SignedBeaconBlock,
    ct.gloas.SignedBeaconBlock,
    ct.heze.SignedBeaconBlock,
    ct.izar.SignedBeaconBlock,
};

pub export fn zig_fuzz_init() callconv(.c) void {
    fuzz_buf = std.heap.page_allocator.alloc(u8, fuzz_buffer_size) catch @panic("OOM");
}

pub export fn zig_fuzz_test(buf: [*]const u8, len: usize) callconv(.c) void {
    if (len < 2) return;

    var fba = std.heap.FixedBufferAllocator.init(fuzz_buf);
    const allocator = fba.allocator();

    const selector = buf[0] % block_types.len;
    const data = buf[1..len];
    inline for (block_types, 0..) |BlockType, i| {
        if (selector == i) fuzzBlock(BlockType, allocator, data);
    }
}

fn fuzzBlock(
    comptime BlockType: type,
    allocator: std.mem.Allocator,
    data: []const u8,
) void {
    if (data.len < BlockType.min_size) return;
    if (data.len > BlockType.max_size) return;

    var value: BlockType.Type = BlockType.default_value;
    BlockType.bytes.toValue(allocator, data, &value) catch return;

    const serialized_size = BlockType.value.serializedSize(&value);
    assert(serialized_size == data.len);
    const output = allocator.alloc(u8, serialized_size) catch return;
    const written = BlockType.value.toBytes(&value, output);
    assert(written == serialized_size);
    assert(std.mem.eql(u8, output, data));

    var value_root: [32]u8 = undefined;
    BlockType.value.hashTreeRoot(&value, &value_root) catch return;
    var bytes_root: [32]u8 = undefined;
    BlockType.bytes.hashTreeRoot(data, &bytes_root) catch return;
    assert(std.mem.eql(u8, &value_root, &bytes_root));
}
