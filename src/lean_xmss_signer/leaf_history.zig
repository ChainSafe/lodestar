//! The `state` file tells the signer which leaves to skip after a restart.
//! It includes the public key so `read` can reject another key's history.

const std = @import("std");
const Io = std.Io;
const xmss = @import("lean_xmss");
const LeafUsage = @import("LeafUsage.zig");
const Sha256 = std.crypto.hash.sha2.Sha256;

// The header contains the format tag, public key and u64 range count.
// Each range is a pair of inclusive u32 endpoints. Integers are little-endian.
// The trailing SHA-256 checksum covers all preceding bytes.
const magic = "LXMSS\x00\x00\x02";
const header_size = 8 + 40 + 8;
const checksum_size = 32;
const range_size = 8;
const min_size = header_size + checksum_size;

/// Directory names and version 2 records identify a key by root || P.
/// Changing this order would start a second reservation history for the key.
pub fn keyId(key: *const xmss.PublicKey) [40]u8 {
    return key.root ++ key.parameter;
}

pub fn read(allocator: std.mem.Allocator, io: Io, file: Io.File, key: *const xmss.PublicKey) !LeafUsage {
    const len = try file.length(io);
    if (len < min_size or len > min_size + range_size * LeafUsage.max_stored_ranges) return error.InvalidSignerState;

    var header: [header_size]u8 = undefined;
    if (try file.readPositionalAll(io, &header, 0) != header.len) return error.InvalidSignerState;
    if (!std.mem.eql(u8, header[8..48], &keyId(key))) return error.InvalidSignerState;
    const count = std.mem.readInt(u64, header[48..56], .little);
    if (!std.mem.eql(u8, header[0..8], magic) or count > LeafUsage.max_stored_ranges or
        len != min_size + count * range_size) return error.InvalidSignerState;

    var usage = try LeafUsage.init(allocator, @intCast(count));
    errdefer usage.deinit(allocator);
    var hash = Sha256.init(.{});
    hash.update(&header);
    var buffer: [512][range_size]u8 = undefined;
    var offset: u64 = header_size;
    while (offset < len - checksum_size) {
        const n = @min(buffer.len, (len - checksum_size - offset) / range_size);
        const pairs = buffer[0..n];
        const bytes = std.mem.sliceAsBytes(pairs);
        if (try file.readPositionalAll(io, bytes, offset) != bytes.len) return error.InvalidSignerState;
        hash.update(bytes);
        for (pairs) |*pair| {
            try usage.appendStored(.{
                .first = std.mem.readInt(u32, pair[0..4], .little),
                .last = std.mem.readInt(u32, pair[4..8], .little),
            });
        }
        offset += bytes.len;
    }
    var checksum: [checksum_size]u8 = undefined;
    if (try file.readPositionalAll(io, &checksum, len - checksum_size) != checksum.len or
        !std.mem.eql(u8, &checksum, &hash.finalResult())) return error.InvalidSignerState;
    return usage;
}

/// Supply an empty file and the sorted, merged ranges from `LeafUsage`.
pub fn write(io: Io, file: Io.File, key: *const xmss.PublicKey, ranges: []const xmss.LeafRange) !void {
    std.debug.assert(ranges.len <= LeafUsage.max_stored_ranges);
    var buffer: [4096]u8 = undefined;
    buffer[0..8].* = magic.*;
    buffer[8..48].* = keyId(key);
    std.mem.writeInt(u64, buffer[48..56], ranges.len, .little);
    var hash = Sha256.init(.{});
    var used: usize = header_size;
    var offset: u64 = 0;
    for (ranges) |range| {
        if (used == buffer.len) {
            hash.update(&buffer);
            try file.writePositionalAll(io, &buffer, offset);
            offset += buffer.len;
            used = 0;
        }
        std.mem.writeInt(u32, buffer[used..][0..4], range.first, .little);
        std.mem.writeInt(u32, buffer[used + 4 ..][0..4], range.last, .little);
        used += range_size;
    }
    hash.update(buffer[0..used]);
    if (used + checksum_size > buffer.len) {
        try file.writePositionalAll(io, buffer[0..used], offset);
        offset += used;
        used = 0;
    }
    hash.final(buffer[used..][0..checksum_size]);
    try file.writePositionalAll(io, buffer[0 .. used + checksum_size], offset);
}

test {
    _ = @import("leaf_history_test.zig");
}
