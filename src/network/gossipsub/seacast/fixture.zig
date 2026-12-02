//! Test fixtures: a body cut into a group by the node's own codec, and its
//! chunks' frames written here by the layout of seacast-lite.md 1, apart from
//! `payload.Codec.writeFrame`, so that a test reads what another writer makes.

const std = @import("std");
const seacast = @import("seacast");
const snappy = @import("snappy");
const wire = @import("wire.zig");

const Allocator = std.mem.Allocator;
const payload = seacast.eth.payload;
const segment = seacast.codec.segment;
const merkle = seacast.codec.merkle;

pub const frame_max: usize = payload.max_frame_bytes;
pub const Frame = [frame_max]u8;
pub const Data = [wire.chunk_data_max]u8;

/// Bytes that do not compress, the same for a seed.
pub fn fill(seed: u64, out: []u8) void {
    var random = std.Random.DefaultPrng.init(seed);
    random.random().bytes(out);
}

pub const Encoded = struct {
    group: segment.Group,
    slot: u64,
    root: [32]u8,

    /// Room for a body of up to 512 KiB.
    pub const limits: segment.Limits = .{ .data_bytes = 1 << 20, .parity_bytes = 1 << 20 };

    pub fn init(allocator: Allocator, body: []const u8, slot: u64, root: [32]u8) !Encoded {
        return initWith(allocator, body, slot, root, limits);
    }

    pub fn initWith(allocator: Allocator, body: []const u8, slot: u64, root: [32]u8, room: segment.Limits) !Encoded {
        var group = try segment.Group.init(allocator, room);
        errdefer group.deinit(allocator);
        try group.beginEncode(body);
        if (group.run() != .complete) return error.Unsegmentable;
        return .{ .group = group, .slot = slot, .root = root };
    }

    pub fn deinit(self: *Encoded, allocator: Allocator) void {
        self.group.deinit(allocator);
    }

    pub fn n(self: *const Encoded) u32 {
        return @intCast(self.group.n);
    }

    pub fn k(self: *const Encoded) u32 {
        return @intCast(self.group.k);
    }

    pub fn groupId(self: *const Encoded) [32]u8 {
        return segment.groupId(&self.group.descriptor);
    }

    pub fn key(self: *const Encoded) [32]u8 {
        return payload.groupKey(&self.groupId(), self.slot);
    }

    pub fn id(self: *const Encoded) seacast.GroupId {
        return payload.topicGroup(payload.payload_type, self.key());
    }

    /// The frame of chunk `index`, naming the block `root`.
    pub fn frameNaming(self: *const Encoded, index: u32, root: [32]u8, out: *Frame) []u8 {
        var proof_buffer: merkle.Proof = undefined;
        const proof = self.group.proof(index, &proof_buffer);
        const data = self.group.chunk(index);
        const data_at = payload.chunk_fixed + 32 * proof.len;
        std.mem.writeInt(u64, out[0..8], self.slot, .little);
        out[8..40].* = root;
        out[40..72].* = self.key();
        out[72..123].* = self.group.descriptor.serialize();
        std.mem.writeInt(u32, out[123..127], index, .little);
        std.mem.writeInt(u32, out[127..131], payload.chunk_fixed, .little);
        std.mem.writeInt(u32, out[131..135], @intCast(data_at), .little);
        for (proof, 0..) |*digest, at| out[payload.chunk_fixed + 32 * at ..][0..32].* = digest.*;
        @memcpy(out[data_at..][0..data.len], data);
        return out[0 .. data_at + data.len];
    }

    pub fn frame(self: *const Encoded, index: u32, out: *Frame) []u8 {
        return self.frameNaming(index, self.root, out);
    }

    /// The data of the segment message of chunk `index`.
    pub fn message(self: *const Encoded, index: u32, out: *Data) []const u8 {
        var bytes: Frame = undefined;
        return compress(self.frame(index, &bytes), out);
    }

    pub fn messageNaming(self: *const Encoded, index: u32, root: [32]u8, out: *Data) []const u8 {
        var bytes: Frame = undefined;
        return compress(self.frameNaming(index, root, &bytes), out);
    }
};

pub fn compress(bytes: []const u8, out: *Data) []const u8 {
    const len = snappy.raw.compress(bytes, out) catch unreachable;
    return out[0..len];
}
