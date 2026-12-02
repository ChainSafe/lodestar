//! A segmented group (seacast-lite.md 1): a body, compressed, cut into `K`
//! data chunks, with `K` parity chunks where a code holds it, under a Merkle
//! root its descriptor commits.
//!
//! `Group` is one group at a time, kept where its chunks are written: the
//! data chunks end to end in one area, the parity chunks in another, every
//! one in a slot of `segment_size` bytes. A publisher fills the data from a
//! body (`beginEncode`); a receiver puts the chunks it holds
//! (`beginDecode`, `put`). `step` then computes what is missing, hashes it
//! and builds the tree: the publisher's root, or the receiver's verdict
//! (level 2, seacast-lite.md 3).
//!
//! Cost. Nothing here allocates after `init`; of what it calls, only the
//! compressor does (`snappy.zig`). A `step` is one of: the choice of the
//! chunks decoded from and their combination (at most 128 x 128
//! coefficients), at most 2 MiB of byte products of the code, one leaf's
//! hash (at most 32 KiB), or the tree (at most 2047 hashes of 65 bytes).
//! The widest coded group takes some 400 steps, and tens of milliseconds
//! in all: level 2 is for the host to spread over its turns or to run off
//! the thread its network is on. `beginEncode` and `bodyInto` compress and
//! decompress the whole body in one call, and are for such a thread too.

const std = @import("std");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;
const Sha256 = std.crypto.hash.sha2.Sha256;

const max_bitmap_bits = @import("../bitmap.zig").max_bitmap_bits;
const Bytes32 = @import("../types.zig").Bytes32;
const merkle = @import("merkle.zig");
const profile = @import("profile.zig");
const reed_solomon = @import("reed_solomon.zig");
const snappy = @import("snappy.zig");

pub const unit = profile.unit;
pub const max_chunks = profile.max_chunks;

/// The most chunks of a plain group: the indices a bitmap names.
pub const max_plain_chunks: u32 = profile.interop.max_plain_chunks;

pub const max_segment_size = profile.max_segment_size;

/// The longest body `beginEncode` takes, and the longest `bodyLen` and
/// `bodyInto` give.
pub const max_plain_body: usize = profile.max_body;

/// The longest body a coded group carries.
pub const max_coded_body: usize = (max_chunks / 2) * unit;

pub const descriptor_bytes: usize = 51;

pub const version_plain = profile.version_plain;
pub const version_coded = profile.version_coded;
pub const encoding_raw = profile.encoding_raw;
pub const encoding_snappy = profile.encoding_snappy;

comptime {
    assert(max_plain_chunks == max_bitmap_bits);
    assert(max_plain_chunks <= merkle.max_leaves);
    assert(max_coded_body <= max_plain_body);
    assert(max_chunks <= reed_solomon.max_points);
    assert((max_chunks / 2) * (max_chunks / 2) <= reed_solomon.max_coefficients);
}

/// `SegmentDescriptor`: the header of a group, which the domain commits.
/// One read from a frame is a peer's until `isValid` has passed.
pub const Descriptor = struct {
    version: u8 = 0,
    hash_id: u8 = 0,
    encoding: u8 = 0,
    /// `N`: the chunks of the group, data and parity.
    count: u32 = 0,
    /// Bytes a chunk; the last data chunk may be shorter.
    segment_size: u32 = 0,
    /// The length of the segmented byte string.
    total_length: u64 = 0,
    root: Bytes32 = @splat(0),

    pub fn serialize(self: *const Descriptor) [descriptor_bytes]u8 {
        var out: [descriptor_bytes]u8 = undefined;
        out[0] = self.version;
        out[1] = self.hash_id;
        out[2] = self.encoding;
        std.mem.writeInt(u32, out[3..7], self.count, .little);
        std.mem.writeInt(u32, out[7..11], self.segment_size, .little);
        std.mem.writeInt(u64, out[11..19], self.total_length, .little);
        out[19..51].* = self.root;
        return out;
    }

    pub fn deserialize(bytes: *const [descriptor_bytes]u8) Descriptor {
        return .{
            .version = bytes[0],
            .hash_id = bytes[1],
            .encoding = bytes[2],
            .count = std.mem.readInt(u32, bytes[3..7], .little),
            .segment_size = std.mem.readInt(u32, bytes[7..11], .little),
            .total_length = std.mem.readInt(u64, bytes[11..19], .little),
            .root = bytes[19..51].*,
        };
    }

    /// `K`: the data chunks, saturated. Zero where no segment has a size.
    pub fn k(self: *const Descriptor) u32 {
        if (self.segment_size == 0) return 0;
        const chunks = std.math.divCeil(u64, self.total_length, self.segment_size) catch unreachable;
        return std.math.cast(u32, chunks) orelse std.math.maxInt(u32);
    }

    /// The bytes of chunk `index` (`segment_length`): of a valid descriptor
    /// at most `max_segment_size`.
    pub fn segmentLength(self: *const Descriptor, index: u32) u64 {
        const data_chunks = self.k();
        if (data_chunks > 0 and index == data_chunks - 1) {
            return self.total_length -| @as(u64, data_chunks - 1) * self.segment_size;
        }
        return self.segment_size;
    }

    /// The digests in the proof of any chunk of the group.
    pub fn proofLen(self: *const Descriptor) usize {
        return merkle.proofLen(self.count);
    }

    /// `valid_descriptor`, checked before anything is kept for the group,
    /// under the profile the node runs (`profile.interop`).
    pub fn isValid(self: *const Descriptor) bool {
        return self.conforms(&profile.interop);
    }

    /// `valid_descriptor` under `rules`. Only `isValid` says what a `Group`
    /// holds.
    pub fn conforms(self: *const Descriptor, rules: *const profile.Rules) bool {
        if (self.hash_id != 0) return false;
        if (self.segment_size == 0 or self.segment_size > max_segment_size) return false;
        if (self.total_length == 0) return false;
        if (self.encoding > encoding_snappy) return false;
        const data_chunks = self.k();
        assert(data_chunks > 0);
        switch (self.version) {
            version_coded => {
                if (rules.encoding_by_version and self.encoding != encoding_snappy) return false;
                return self.count <= max_chunks and self.count == 2 * @as(u64, data_chunks);
            },
            version_plain => {
                if (rules.encoding_by_version and self.encoding != encoding_raw) return false;
                return self.count == data_chunks and self.count <= rules.max_plain_chunks;
            },
            else => return false,
        }
    }
};

/// `group_id(d) = sha256(0x02 || serialize(d))`.
pub fn groupId(descriptor: *const Descriptor) Bytes32 {
    var hasher = Sha256.init(.{});
    hasher.update(&.{0x02});
    hasher.update(&descriptor.serialize());
    var digest: Bytes32 = undefined;
    hasher.final(&digest);
    return digest;
}

/// The bytes a `Group` is allocated with. The defaults hold every group a
/// valid descriptor describes; with less, a group past them is refused with
/// `error.OverCapacity`.
pub const Limits = struct {
    data_bytes: usize = max_plain_chunks * max_segment_size,
    parity_bytes: usize = (max_chunks / 2) * max_segment_size,
};

pub const Step = enum {
    /// Call again.
    more,
    /// Every chunk is there and the tree has the committed root.
    complete,
    /// Fewer chunks were put than the group decodes from. Not a verdict.
    too_few,
    /// The chunks are not the group its descriptor commits: level 2 fails,
    /// at every node.
    inconsistent,
};

pub const BeginError = error{
    /// Not `Descriptor.isValid`.
    InvalidDescriptor,
    /// The group does not fit the `Limits` the `Group` was made with.
    OverCapacity,
};

pub const EncodeError = error{
    Empty,
    /// The body is longer than `max_plain_body`.
    TooLong,
    /// The segmented bytes cut to no valid group.
    Unsegmentable,
    OverCapacity,
};

pub const PutError = error{ BadIndex, BadLength, Duplicate };

const Bits = std.StaticBitSet(merkle.max_leaves);
const max_data: usize = max_chunks / 2;

const Scratch = struct {
    plan: reed_solomon.Plan,
    combine: reed_solomon.Combine,
    srcs: [max_data][]const u8,
    dsts: [max_data][]u8,
    targets: [max_data]u32,
};

pub const Group = struct {
    data: []u8,
    parity: []u8,
    leaves: []Bytes32,
    tree: merkle.Tree,
    scratch: *Scratch,

    descriptor: Descriptor = .{},
    k: usize = 0,
    n: usize = 0,
    size: usize = 0,
    phase: Phase = .idle,
    encoding_group: bool = false,
    failure: Step = .inconsistent,
    /// The chunks the caller put.
    given: Bits = .initEmpty(),
    /// The chunks whose bytes are in their slots.
    filled: Bits = .initEmpty(),
    /// The chunks whose leaf digest is known.
    hashed: Bits = .initEmpty(),
    rows: usize = 0,
    cursor: usize = 0,

    const Phase = enum { idle, filling, data, parity, hash, tree, complete, failed };

    /// The steps the longest group takes, and more.
    pub const max_steps: usize = 8 + merkle.max_leaves + 2 * (max_segment_size / reed_solomon.strip_len + 1);

    pub fn init(allocator: Allocator, limits: Limits) Allocator.Error!Group {
        const data = try allocator.alloc(u8, limits.data_bytes);
        errdefer allocator.free(data);
        const parity = try allocator.alloc(u8, limits.parity_bytes);
        errdefer allocator.free(parity);
        const leaves = try allocator.alloc(Bytes32, merkle.max_leaves);
        errdefer allocator.free(leaves);
        var tree = try merkle.Tree.init(allocator);
        errdefer tree.deinit(allocator);
        const scratch = try allocator.create(Scratch);
        return .{ .data = data, .parity = parity, .leaves = leaves, .tree = tree, .scratch = scratch };
    }

    pub fn deinit(self: *Group, allocator: Allocator) void {
        allocator.destroy(self.scratch);
        self.tree.deinit(allocator);
        allocator.free(self.leaves);
        allocator.free(self.parity);
        allocator.free(self.data);
        self.* = undefined;
    }

    fn coded(self: *const Group) bool {
        return self.descriptor.version == version_coded;
    }

    fn open(self: *Group, descriptor: *const Descriptor) error{OverCapacity}!void {
        assert(descriptor.isValid());
        const k: usize = descriptor.k();
        const n: usize = descriptor.count;
        const size: usize = descriptor.segment_size;
        assert(k >= 1 and k <= n and n <= merkle.max_leaves);
        if (k * size > self.data.len or (n - k) * size > self.parity.len) return error.OverCapacity;
        self.descriptor = descriptor.*;
        self.k = k;
        self.n = n;
        self.size = size;
        self.given = .initEmpty();
        self.filled = .initEmpty();
        self.hashed = .initEmpty();
        self.rows = 0;
        self.cursor = 0;
    }

    fn slot(self: *const Group, index: usize) []u8 {
        assert(index < self.n);
        if (index < self.k) return self.data[index * self.size ..][0..self.size];
        return self.parity[(index - self.k) * self.size ..][0..self.size];
    }

    fn chunkLen(self: *const Group, index: usize) usize {
        assert(index < self.n);
        return @intCast(self.descriptor.segmentLength(@intCast(index)));
    }

    /// A receiver's group: the chunks it holds follow by `put`. The group
    /// that was there is forgotten.
    pub fn beginDecode(self: *Group, descriptor: *const Descriptor) BeginError!void {
        self.phase = .idle;
        if (!descriptor.isValid()) return error.InvalidDescriptor;
        try self.open(descriptor);
        self.encoding_group = false;
        self.phase = .filling;
    }

    /// Chunk `index` of the group begun, which passed level 1. `leaf_digest`
    /// is its leaf digest where level 1 left it: the committed one, not computed
    /// again. `error` leaves the group as it was.
    pub fn put(self: *Group, index: u32, bytes: []const u8, leaf_digest: ?*const Bytes32) PutError!void {
        assert(self.phase == .filling and !self.encoding_group);
        if (index >= self.n) return error.BadIndex;
        if (bytes.len != self.descriptor.segmentLength(index)) return error.BadLength;
        if (self.given.isSet(index)) return error.Duplicate;
        const into = self.slot(index);
        @memcpy(into[0..bytes.len], bytes);
        @memset(into[bytes.len..], 0);
        if (leaf_digest) |digest| {
            self.leaves[index] = digest.*;
            self.hashed.set(index);
        }
        self.given.set(index);
        self.filled.set(index);
    }

    /// A publisher's group from `body` (`build_group`): compressed, and
    /// coded where `2 K` chunks are no more than a code has. Only where a
    /// plain group's compression has more chunks than a group holds does
    /// the body go as it is.
    pub fn beginEncode(self: *Group, body: []const u8) EncodeError!void {
        self.phase = .idle;
        if (body.len == 0) return error.Empty;
        if (body.len > max_plain_body) return error.TooLong;
        if (snappy.maxCompressedLen(body.len) > self.data.len) return error.OverCapacity;
        const compressed = snappy.compress(body, self.data);
        assert(compressed > 0);
        const is_coded = 2 * chunksOf(body.len, unit) <= max_chunks;
        if (!is_coded and chunksOf(compressed, unit) > max_plain_chunks) {
            @memcpy(self.data[0..body.len], body);
            return self.shape(body.len, body.len, encoding_raw);
        }
        return self.shape(compressed, body.len, encoding_snappy);
    }

    /// `beginEncode` for a body of `body_len` bytes whose segmented bytes
    /// are at hand: its compression (`encoding_snappy`) by whichever
    /// compressor, or the body itself (`encoding_raw`).
    pub fn beginEncodeSegmented(self: *Group, segmented: []const u8, body_len: usize, encoding: u8) EncodeError!void {
        self.phase = .idle;
        assert(encoding <= encoding_snappy);
        if (body_len == 0 or segmented.len == 0) return error.Empty;
        if (body_len > max_plain_body) return error.TooLong;
        if (segmented.len > self.data.len) return error.OverCapacity;
        @memcpy(self.data[0..segmented.len], segmented);
        return self.shape(segmented.len, body_len, encoding);
    }

    fn chunksOf(len: usize, size: usize) usize {
        return std.math.divCeil(usize, len, size) catch unreachable;
    }

    fn shape(self: *Group, total: usize, body_len: usize, encoding: u8) EncodeError!void {
        assert(total > 0 and total <= self.data.len);
        const body_chunks = chunksOf(body_len, unit);
        const is_coded = 2 * body_chunks <= max_chunks;
        const k = if (is_coded) body_chunks else chunksOf(total, unit);
        const size = if (is_coded) chunksOf(total, k) else unit;
        if (k > max_plain_chunks or size > max_segment_size) return error.Unsegmentable;
        const descriptor: Descriptor = .{
            .version = if (is_coded) version_coded else version_plain,
            .encoding = encoding,
            .count = @intCast(if (is_coded) 2 * k else k),
            .segment_size = @intCast(size),
            .total_length = total,
        };
        if (!descriptor.isValid()) return error.Unsegmentable;
        try self.open(&descriptor);
        assert(self.k == k);
        @memset(self.data[total .. k * size], 0);
        for (0..k) |index| self.filled.set(index);
        self.encoding_group = true;
        self.phase = .filling;
    }

    /// One bounded piece of the work (see the module's note on cost).
    pub fn step(self: *Group) Step {
        switch (self.phase) {
            .idle => unreachable,
            .filling => return self.seal(),
            .data => {
                if (!self.combineStep()) return .more;
                const total: usize = @intCast(self.descriptor.total_length);
                // The pad of a short last data chunk is zero whichever
                // chunks were decoded from, so that the verdict is the same
                // at every node (seacast-lite.md 3, level 2).
                if (!std.mem.allEqual(u8, self.data[total .. self.k * self.size], 0)) return self.fail(.inconsistent);
                self.planParity();
                return .more;
            },
            .parity => {
                if (self.combineStep()) self.phase = .hash;
                return .more;
            },
            .hash => {
                var index = self.cursor;
                while (index < self.n and self.hashed.isSet(index)) index += 1;
                if (index == self.n) {
                    self.phase = .tree;
                    return .more;
                }
                assert(self.filled.isSet(index));
                self.leaves[index] = merkle.leafHash(self.slot(index)[0..self.chunkLen(index)]);
                self.hashed.set(index);
                self.cursor = index + 1;
                return .more;
            },
            .tree => {
                self.tree.build(self.leaves[0..self.n]);
                const root = self.tree.root();
                if (self.encoding_group) {
                    self.descriptor.root = root;
                } else if (!std.mem.eql(u8, &root, &self.descriptor.root)) {
                    return self.fail(.inconsistent);
                }
                self.phase = .complete;
                return .complete;
            },
            .complete => return .complete,
            .failed => return self.failure,
        }
    }

    /// `step` to its end.
    pub fn run(self: *Group) Step {
        for (0..max_steps) |_| {
            const result = self.step();
            if (result != .more) return result;
        }
        unreachable;
    }

    fn fail(self: *Group, failure: Step) Step {
        assert(failure == .too_few or failure == .inconsistent);
        self.phase = .failed;
        self.failure = failure;
        return failure;
    }

    /// Level 2 decodes from exactly `K` chunks and computes every other
    /// one, held or not: a chunk held beyond the `K` is checked by the root
    /// as one not held is, so the verdict does not depend on the holdings.
    fn seal(self: *Group) Step {
        assert(self.phase == .filling);
        if (self.filled.count() < self.k) return self.fail(.too_few);
        if (!self.coded()) {
            self.phase = .hash;
            return .more;
        }
        var kept: usize = 0;
        for (0..self.n) |index| {
            if (!self.filled.isSet(index)) continue;
            if (kept < self.k) {
                kept += 1;
            } else {
                self.filled.unset(index);
                self.hashed.unset(index);
            }
        }
        assert(kept == self.k);

        const scratch = self.scratch;
        var held: [max_data]u8 = undefined;
        var targets: [max_data]u8 = undefined;
        var rows: usize = 0;
        var cols: usize = 0;
        for (0..self.n) |index| {
            if (self.filled.isSet(index)) {
                held[cols] = @intCast(index);
                scratch.srcs[cols] = self.slot(index);
                cols += 1;
            } else if (index < self.k) {
                targets[rows] = @intCast(index);
                scratch.targets[rows] = @intCast(index);
                scratch.dsts[rows] = self.slot(index);
                rows += 1;
            }
        }
        assert(cols == self.k);
        if (rows == 0) {
            self.planParity();
            return .more;
        }
        scratch.plan.set(held[0..cols], targets[0..rows]);
        scratch.combine.reset();
        self.rows = rows;
        self.phase = .data;
        return .more;
    }

    fn planParity(self: *Group) void {
        assert(self.coded());
        const scratch = self.scratch;
        var held: [max_data]u8 = undefined;
        var targets: [max_data]u8 = undefined;
        var rows: usize = 0;
        for (0..self.k) |index| {
            held[index] = @intCast(index);
            scratch.srcs[index] = self.slot(index);
        }
        for (self.k..self.n) |index| {
            if (self.filled.isSet(index)) continue;
            targets[rows] = @intCast(index);
            scratch.targets[rows] = @intCast(index);
            scratch.dsts[rows] = self.slot(index);
            rows += 1;
        }
        if (rows == 0) {
            self.phase = .hash;
            return;
        }
        scratch.plan.set(held[0..self.k], targets[0..rows]);
        scratch.combine.reset();
        self.rows = rows;
        self.phase = .parity;
    }

    fn combineStep(self: *Group) bool {
        const scratch = self.scratch;
        const rows = self.rows;
        assert(rows >= 1 and rows <= max_data);
        const strips = @max(1, reed_solomon.max_coefficients / (rows * self.k));
        const done = scratch.combine.step(&scratch.plan, scratch.srcs[0..self.k], scratch.dsts[0..rows], self.size, strips);
        if (done) {
            for (scratch.targets[0..rows]) |index| self.filled.set(index);
        }
        return done;
    }

    pub fn isComplete(self: *const Group) bool {
        return self.phase == .complete;
    }

    /// The bytes of chunk `index` of a complete group.
    pub fn chunk(self: *const Group, index: u32) []const u8 {
        assert(self.phase == .complete);
        return self.slot(index)[0..self.chunkLen(index)];
    }

    pub fn leaf(self: *const Group, index: u32) Bytes32 {
        assert(self.phase == .complete);
        return self.tree.leaf(index);
    }

    pub fn proof(self: *const Group, index: u32, out: *merkle.Proof) []const Bytes32 {
        assert(self.phase == .complete);
        return self.tree.proof(index, out);
    }

    /// Whether `put` gave chunk `index`: the others were computed here.
    pub fn wasGiven(self: *const Group, index: u32) bool {
        assert(index < self.n);
        return self.given.isSet(index);
    }

    fn segmentedBytes(self: *const Group) []const u8 {
        assert(self.phase == .complete);
        return self.data[0..@intCast(self.descriptor.total_length)];
    }

    /// The length of the body of a complete group. Null: its bytes say
    /// none, or more than `max_plain_body`, whichever its encoding.
    pub fn bodyLen(self: *const Group) ?usize {
        const bytes = self.segmentedBytes();
        const len = if (self.descriptor.encoding == encoding_raw)
            bytes.len
        else
            snappy.decompressedLen(bytes) orelse return null;
        return if (len <= max_plain_body) len else null;
    }

    /// Writes the body of a complete group at the start of `out` and
    /// returns its length. Null: `bodyLen` is null or more than `out`
    /// holds, or the bytes do not decompress.
    pub fn bodyInto(self: *const Group, out: []u8) ?usize {
        const len = self.bodyLen() orelse return null;
        if (len > out.len) return null;
        const bytes = self.segmentedBytes();
        if (self.descriptor.encoding == encoding_raw) {
            @memcpy(out[0..len], bytes);
            return len;
        }
        return snappy.decompress(bytes, out[0..len]);
    }
};

test {
    _ = @import("segment_test.zig");
}
