//! The execution payload as a SEACAST object type on the gossipsub binding
//! (seacast-lite.md 1 to 3, seacast-bindings.md 1.2). A chunk's frame is the
//! SSZ of `Chunk`, the decompressed data of its gossipsub message:
//!
//! ```text
//!   0  slot                 uint64
//!   8  beacon_block_root    Bytes32
//!  40  group                Bytes32, the group key
//!  72  descriptor           SegmentDescriptor
//! 123  index                uint32
//! 127  offset of proof      uint32, = 135
//! 131  offset of data       uint32
//! 135  proof                List[Bytes32, 14]
//!      data                 ByteList[MAX_SEGMENT_SIZE]
//! ```
//!
//! The context the domain reads is `slot | beacon_block_root`. The group key
//! binds the descriptor and the slot, not the block root: two blocks of a
//! slot whose bids commit one descriptor share a group.
//!
//! The three parts of the catalog are `Codec`, `Domain` and `Policy`, over a
//! `Chain` of the host's that knows the installed blocks. Snappy on the
//! gossipsub message itself is the binding's: a frame here is decompressed.
//!
//! Blocks. A copy is decided by the block it names (seacast-lite.md 4.2):
//! `Codec.check` answers `defer` on the root of one not installed. When a
//! block is installed the host calls `Node.onAuthorityInstalled` with its
//! root, and `Node.onGroupsAuthenticated` with the group its bid commits;
//! when the last block that commits a group leaves the chain,
//! `Node.endGroup`.
//!
//! Identity (rule R6). `Codec.read` is the one way a received frame becomes
//! a chunk: it takes the group, the index and the id from the frame's bytes
//! and the topic, and leaves in `memo` the leaf digest of the frame's data.
//! `Codec.writeFrame` is the one way a frame made here becomes one: it gives
//! the chunk of the buffer it wrote, with the leaf digest of what it wrote.
//! `memo` is zero or that digest: the host sets it no other way, pairs no
//! chunk with another buffer than the one it was made over, and writes to no
//! buffer a chunk names.

const std = @import("std");
const assert = std.debug.assert;
const Sha256 = std.crypto.hash.sha2.Sha256;

const merkle = @import("../codec/merkle.zig");
const segment = @import("../codec/segment.zig");
const Descriptor = segment.Descriptor;
const host = @import("../host.zig");
const message = @import("../message.zig");
const Join = message.Join;
const types = @import("../types.zig");
const Bytes32 = types.Bytes32;
const ChunkId = types.ChunkId;
const ForkDigest = types.ForkDigest;
const GroupId = types.GroupId;
const NodeId = types.NodeId;
const PeerId = types.PeerId;
const Shape = types.Shape;
const Timestamp = types.Timestamp;
const TypeId = types.TypeId;
const TypeParams = types.TypeParams;
const ValidationResult = types.ValidationResult;

/// The payload's object type (seacast-bindings.md 1.2).
pub const payload_type: TypeId = 0;

/// `slot | beacon_block_root`.
pub const context_bytes: usize = 8 + 32;

/// The fixed part of `Chunk`: its fields up to the two offsets.
pub const chunk_fixed: usize = context_bytes + 32 + segment.descriptor_bytes + 4 + 4 + 4;

/// The bound on a frame.
pub const max_frame_bytes: usize = chunk_fixed + 32 * merkle.max_proof_depth + segment.max_segment_size;

pub const content_id_bytes: usize = 20;
pub const message_id_bytes: usize = 32 + 4 + content_id_bytes;
pub const MessageId = [message_id_bytes]u8;

/// `MESSAGE_DOMAIN_VALID_SNAPPY` of the Altair networking rules.
const message_domain_valid_snappy = [4]u8{ 1, 0, 0, 0 };

const group_at = context_bytes;
const descriptor_at = group_at + 32;
const index_at = descriptor_at + segment.descriptor_bytes;
const proof_offset_at = index_at + 4;
const data_offset_at = proof_offset_at + 4;

comptime {
    assert(chunk_fixed == 135);
    assert(data_offset_at + 4 == chunk_fixed);
    assert(max_frame_bytes == 33_351);
}

/// `group_key(gid, slot) = sha256(0x03 || gid || uint64_le(slot))`: a
/// descriptor's group id, committed at a slot.
pub fn groupKey(group_id: *const Bytes32, slot: u64) Bytes32 {
    var slot_bytes: [8]u8 = undefined;
    std.mem.writeInt(u64, &slot_bytes, slot, .little);
    var hasher = Sha256.init(.{});
    hasher.update(&.{0x03});
    hasher.update(group_id);
    hasher.update(&slot_bytes);
    var key: Bytes32 = undefined;
    hasher.final(&key);
    return key;
}

/// The node's id of the group with `key` on the topic of `object_type`.
pub fn topicGroup(object_type: TypeId, key: Bytes32) GroupId {
    return .init(object_type, key, 0);
}

/// A chunk's gossipsub message id (`message_id`): group key, index,
/// content id.
pub fn messageId(id: *const ChunkId) MessageId {
    var out: MessageId = undefined;
    out[0..32].* = id[1..33].*;
    out[32..].* = id[35..].*;
    return out;
}

/// The node's id of the chunk of `object_type` whose message id is
/// `message_id`, a peer's. Null: not of a chunk's length.
pub fn chunkIdOf(object_type: TypeId, message_id: []const u8) ?ChunkId {
    if (message_id.len != message_id_bytes) return null;
    var out: ChunkId = @splat(0);
    out[0] = object_type;
    out[1..33].* = message_id[0..32].*;
    out[35..].* = message_id[32..message_id_bytes].*;
    return out;
}

pub const Context = struct {
    slot: u64,
    beacon_block_root: Bytes32,

    pub fn fromBytes(bytes: []const u8) ?Context {
        if (bytes.len != context_bytes) return null;
        return .{
            .slot = std.mem.readInt(u64, bytes[0..8], .little),
            .beacon_block_root = bytes[8..context_bytes].*,
        };
    }

    pub fn toBytes(self: *const Context) [context_bytes]u8 {
        var out: [context_bytes]u8 = undefined;
        std.mem.writeInt(u64, out[0..8], self.slot, .little);
        out[8..].* = self.beacon_block_root;
        return out;
    }
};

/// A frame, split. Every field is a peer's.
pub const Frame = struct {
    context: Context,
    key: Bytes32,
    descriptor: Descriptor,
    index: u32,
    proof: []const Bytes32,
    data: []const u8,
};

/// Splits `frame`, the SSZ of a `Chunk`. Null where it is not one: too
/// short, an offset out of place, a proof that is not whole digests or over
/// its limit, data over its limit.
pub fn split(frame: []const u8) ?Frame {
    if (frame.len < chunk_fixed or frame.len > max_frame_bytes) return null;
    const proof_at = std.mem.readInt(u32, frame[proof_offset_at..][0..4], .little);
    const data_at = std.mem.readInt(u32, frame[data_offset_at..][0..4], .little);
    if (proof_at != chunk_fixed) return null;
    if (data_at < chunk_fixed or data_at > frame.len) return null;
    const proof_bytes = frame[chunk_fixed..data_at];
    if (proof_bytes.len % 32 != 0 or proof_bytes.len / 32 > merkle.max_proof_depth) return null;
    const data = frame[data_at..];
    if (data.len > segment.max_segment_size) return null;
    return .{
        .context = Context.fromBytes(frame[0..context_bytes]).?,
        .key = frame[group_at..descriptor_at].*,
        .descriptor = .deserialize(frame[descriptor_at..index_at]),
        .index = std.mem.readInt(u32, frame[index_at..][0..4], .little),
        .proof = std.mem.bytesAsSlice(Bytes32, proof_bytes),
        .data = data,
    };
}

/// The bytes of the frame of chunk `index` of a complete `group`.
pub fn frameLen(group: *const segment.Group, index: u32) usize {
    return chunk_fixed + 32 * group.descriptor.proofLen() + group.chunk(index).len;
}

/// What an installed block commits.
pub const Commitment = union(enum) {
    /// The block is not installed: not validated and applied locally.
    unknown,
    /// The block is installed and its bid commits no group.
    none,
    /// The block's own slot, and the group id its bid commits.
    committed: struct { slot: u64, group_id: Bytes32 },
};

/// What the payload asks of the chain (`PayloadHost`). Every method is
/// synchronous, bounded, and calls nothing of the node. A root, a key and a
/// slot it is asked of may be a peer's: any value at all.
///
/// - `commitment(*const Chain, beacon_block_root: *const Bytes32) Commitment`
/// - `commits(*const Chain, key: *const Bytes32) bool`: whether an installed
///   block commits the group of this key.
/// - `deadline(*const Chain, slot: u64) ?Timestamp`: when the slot leaves
///   the live window. Null: it is outside it, and nothing of a group of
///   the slot is kept, whether or not its block is installed.
/// - `nodeId(*const Chain, PeerId) NodeId`
pub fn assertChain(comptime Chain: type) void {
    inline for (.{ .{ "commitment", 2 }, .{ "commits", 2 }, .{ "deadline", 2 }, .{ "nodeId", 2 } }) |method| {
        if (!@hasDecl(Chain, method[0])) @compileError("chain " ++ @typeName(Chain) ++ " lacks " ++ method[0] ++ "()");
        const info = @typeInfo(@TypeOf(@field(Chain, method[0])));
        if (info != .@"fn" or info.@"fn".params.len != method[1]) {
            @compileError("chain " ++ @typeName(Chain) ++ "." ++ method[0] ++ " is not a function of its parameters");
        }
    }
}

pub const DecodeError = error{
    /// No chunk, or one whose frame does not split or is not of the group
    /// of the first: none that passed level 1 is.
    NotAGroup,
} || segment.BeginError || segment.PutError;

/// The payload's codec on one topic (`PayloadCodec`). `Buffer` is a slice
/// of bytes, or a type with `bytes(*const Buffer) []const u8` beside the
/// `len` the node asks for: the whole frame.
pub fn Codec(comptime Buffer: type, comptime Chain: type) type {
    comptime host.assertBuffer(Buffer);
    comptime assertChain(Chain);

    return struct {
        chain: *const Chain,
        object_type: TypeId = payload_type,
        /// The content id's hash over what precedes the frame: the domain,
        /// the topic's length, the topic.
        id_prefix: Sha256,
        /// `checkProof` answers `pending`, and the host runs `verify` off
        /// the chunk path (`popUnverified`, `onValidated`).
        proofs_deferred: bool = false,

        const Self = @This();
        pub const Chunk = message.ChunkMsg(Buffer);

        /// `topic`: the gossipsub topic's name, which a chunk's content id
        /// binds.
        pub fn init(chain: *const Chain, topic: []const u8) Self {
            var id_prefix = Sha256.init(.{});
            var topic_len: [8]u8 = undefined;
            std.mem.writeInt(u64, &topic_len, topic.len, .little);
            id_prefix.update(&message_domain_valid_snappy);
            id_prefix.update(&topic_len);
            id_prefix.update(topic);
            return .{ .chain = chain, .id_prefix = id_prefix };
        }

        pub fn bytesOf(frame: *const Buffer) []const u8 {
            return switch (@typeInfo(Buffer)) {
                .pointer => frame.*,
                else => frame.bytes(),
            };
        }

        /// The Altair message id of `frame` on the topic: the first 20
        /// bytes of `sha256(domain || uint64_le(len(topic)) || topic ||
        /// frame)`.
        pub fn contentId(self: *const Self, frame: []const u8) [content_id_bytes]u8 {
            var hasher = self.id_prefix;
            hasher.update(frame);
            var digest: Bytes32 = undefined;
            hasher.final(&digest);
            return digest[0..content_id_bytes].*;
        }

        /// The node's id of the chunk at `index` of the group of `key`
        /// whose frame is `frame`.
        pub fn chunkId(self: *const Self, key: *const Bytes32, index: u32, frame: []const u8) ChunkId {
            var out: ChunkId = @splat(0);
            out[0] = self.object_type;
            out[1..33].* = key.*;
            std.mem.writeInt(u32, out[35..39], index, .little);
            out[39..].* = self.contentId(frame);
            return out;
        }

        /// A received frame as a chunk (rule R6): its group, index and id
        /// are computed from its bytes, and `memo` is its data's leaf
        /// digest, the proof not checked. Null: it is no `Chunk`. The
        /// message then has the inherited id (`contentId`) and is rejected
        /// with no state made (seacast-lite.md 2). `wire_len`: the length
        /// the message is written at once prepared, or zero.
        pub fn read(self: *const Self, frame: Buffer, wire_len: u32) ?Chunk {
            const bytes = bytesOf(&frame);
            const parts = split(bytes) orelse return null;
            return .{
                .group = topicGroup(self.object_type, parts.key),
                .index = parts.index,
                .frame = frame,
                .cached_id = self.chunkId(&parts.key, parts.index, bytes),
                .memo = merkle.leafHash(parts.data),
                .wire_len = wire_len,
            };
        }

        /// `validate_chunk` up to the proof (seacast-lite.md 3), on what
        /// the frame itself says: the chunk's group and index are the
        /// frame's, the descriptor is valid, the group key is the
        /// descriptor's at the slot, and the proof and the data have the
        /// lengths the descriptor gives.
        fn checkFrame(self: *const Self, chunk: *const Chunk) ?Frame {
            const parts = split(bytesOf(&chunk.frame)) orelse return null;
            const descriptor = &parts.descriptor;
            if (!chunk.group.eql(&topicGroup(self.object_type, parts.key))) return null;
            if (chunk.index != parts.index) return null;
            if (!descriptor.isValid()) return null;
            if (parts.index >= descriptor.count) return null;
            if (parts.proof.len != descriptor.proofLen()) return null;
            if (parts.data.len != descriptor.segmentLength(parts.index)) return null;
            const key = groupKey(&segment.groupId(descriptor), parts.context.slot);
            if (!std.mem.eql(u8, &key, &parts.key)) return null;
            return parts;
        }

        pub fn shape(self: *const Self, chunk: *const Chunk) ?Shape {
            _ = self;
            const parts = split(bytesOf(&chunk.frame)) orelse return null;
            if (!parts.descriptor.isValid()) return null;
            return .{ .n = parts.descriptor.count, .k = parts.descriptor.k() };
        }

        /// Level 1 but the proof, of this copy (seacast-lite.md 4.2): the
        /// block it names is installed, the block's slot is the frame's and
        /// its bid commits the group. A copy that names a block not
        /// installed waits for that block, its authority
        /// (`Node.onAuthorityInstalled`), whatever another block has told
        /// of its group.
        pub fn check(self: *const Self, chunk: *const Chunk) host.Check {
            const parts = self.checkFrame(chunk) orelse return .reject;
            switch (self.chain.commitment(&parts.context.beacon_block_root)) {
                .unknown => return .{ .@"defer" = parts.context.beacon_block_root },
                .none => return .reject,
                .committed => |block| {
                    const committed = block.slot == parts.context.slot and
                        std.mem.eql(u8, &groupKey(&block.group_id, block.slot), &parts.key);
                    return if (committed) .accept else .reject;
                },
            }
        }

        pub fn checkProof(self: *Self, chunk: *const Chunk) ValidationResult {
            if (self.proofs_deferred) return .pending;
            return self.verify(chunk);
        }

        /// The rest of level 1, wherever the host runs it: the frame is of
        /// the chunk's group, as `check` has it, and its proof leads from
        /// its data's leaf to the descriptor's root. The leaf is `memo`
        /// where `read` left it, and the data is not hashed again.
        pub fn verify(self: *const Self, chunk: *const Chunk) ValidationResult {
            const parts = self.checkFrame(chunk) orelse return .reject;
            const descriptor = &parts.descriptor;
            const zero: Bytes32 = @splat(0);
            const leaf = if (std.mem.eql(u8, &chunk.memo, &zero)) merkle.leafHash(parts.data) else chunk.memo;
            const proven = merkle.verifyLeafPath(&descriptor.root, &leaf, parts.index, descriptor.count, parts.proof);
            return if (proven) .accept else .reject;
        }

        /// The group id of the frame's descriptor: what the block's bid
        /// commits, not the group key.
        pub fn headerId(self: *const Self, chunk: *const Chunk) Bytes32 {
            _ = self;
            const parts = split(bytesOf(&chunk.frame)) orelse return @splat(0);
            return segment.groupId(&parts.descriptor);
        }

        pub fn maxFrameLen(self: *const Self, object_type: TypeId) ?usize {
            _ = self;
            _ = object_type;
            return max_frame_bytes;
        }

        pub fn context(self: *const Self, chunk: *const Chunk) []const u8 {
            _ = self;
            const bytes = bytesOf(&chunk.frame);
            if (bytes.len < context_bytes) return &.{};
            return bytes[0..context_bytes];
        }

        pub fn wireSize(self: *const Self, chunk: *const Chunk, first_of_group: bool) usize {
            _ = self;
            _ = first_of_group;
            return if (chunk.wire_len > 0) chunk.wire_len else bytesOf(&chunk.frame).len;
        }

        /// Level 2's input: begins `group` with the descriptor of the
        /// first of `chunks`, those a `DecodeJob` lends, and puts them
        /// all, copying the data of each. `group.step` then gives the
        /// verdict.
        pub fn beginDecode(self: *const Self, group: *segment.Group, chunks: []const Chunk) DecodeError!void {
            _ = self;
            if (chunks.len == 0) return error.NotAGroup;
            const first = split(bytesOf(&chunks[0].frame)) orelse return error.NotAGroup;
            const descriptor = first.descriptor.serialize();
            try group.beginDecode(&first.descriptor);
            const zero: Bytes32 = @splat(0);
            for (chunks) |*chunk| {
                const parts = split(bytesOf(&chunk.frame)) orelse return error.NotAGroup;
                if (!std.mem.eql(u8, &parts.descriptor.serialize(), &descriptor)) return error.NotAGroup;
                const known = !std.mem.eql(u8, &chunk.memo, &zero);
                try group.put(parts.index, parts.data, if (known) &chunk.memo else null);
            }
        }

        /// Writes the frame of chunk `index` of a complete `group` into
        /// `out`, of `frameLen` bytes, and gives its chunk: a publisher's,
        /// or one level 2 computed. `named` is the block the frame names:
        /// the one whose bid commits the group. `frame` is the buffer whose
        /// bytes `out` is: the chunk's id and leaf digest are of the bytes
        /// written here and go with no other buffer.
        pub fn writeFrame(
            self: *const Self,
            named: *const Context,
            group: *const segment.Group,
            index: u32,
            frame: Buffer,
            out: []u8,
        ) Chunk {
            assert(group.isComplete() and index < group.n);
            const held = bytesOf(&frame);
            assert(held.ptr == out.ptr and held.len == out.len);
            const descriptor = &group.descriptor;
            const key = groupKey(&segment.groupId(descriptor), named.slot);
            var proof_buffer: merkle.Proof = undefined;
            const proof = group.proof(index, &proof_buffer);
            const data = group.chunk(index);
            const data_at = chunk_fixed + 32 * proof.len;
            assert(out.len == data_at + data.len and out.len == frameLen(group, index));

            out[0..context_bytes].* = named.toBytes();
            out[group_at..descriptor_at].* = key;
            out[descriptor_at..index_at].* = descriptor.serialize();
            std.mem.writeInt(u32, out[index_at..][0..4], index, .little);
            std.mem.writeInt(u32, out[proof_offset_at..][0..4], chunk_fixed, .little);
            std.mem.writeInt(u32, out[data_offset_at..][0..4], @intCast(data_at), .little);
            for (proof, 0..) |*digest, i| out[chunk_fixed + 32 * i ..][0..32].* = digest.*;
            @memcpy(out[data_at..], data);
            return .{
                .group = topicGroup(self.object_type, key),
                .index = index,
                .frame = frame,
                .cached_id = self.chunkId(&key, index, out),
                .memo = group.leaf(index),
            };
        }
    };
}

/// The payload's domain: a group is authentic where an installed block's
/// bid commits its descriptor at the block's slot.
pub fn Domain(comptime Chain: type) type {
    comptime assertChain(Chain);

    return struct {
        chain: *const Chain,
        object_type: TypeId = payload_type,

        const Self = @This();

        /// The group key is computed again from what the block commits and
        /// the block's own slot: nothing of the chunk but the root it names
        /// and the slot it claims is read, and `header_id` not at all.
        pub fn authenticate(self: *Self, group: *const GroupId, header_id: *const Bytes32, group_context: []const u8) ValidationResult {
            _ = header_id;
            const named = Context.fromBytes(group_context) orelse return .reject;
            switch (self.chain.commitment(&named.beacon_block_root)) {
                .unknown => return if (self.chain.deadline(named.slot) == null) .ignore else .@"defer",
                .none => return .reject,
                .committed => |block| {
                    if (block.slot != named.slot) return .reject;
                    const committed = topicGroup(self.object_type, groupKey(&block.group_id, block.slot));
                    return if (committed.eql(group)) .accept else .reject;
                },
            }
        }

        pub fn authenticable(self: *const Self, group: *const GroupId) bool {
            if (group.type_id != self.object_type or group.index != 0) return false;
            return self.chain.commits(&group.key);
        }

        /// By the slot alone: one the chain gives no deadline is outside
        /// the live window, whether or not its block is installed.
        pub fn deadline(self: *const Self, group: *const GroupId, group_context: []const u8) host.Deadline {
            _ = group;
            const named = Context.fromBytes(group_context) orelse return .outside;
            const end = self.chain.deadline(named.slot) orelse return .outside;
            return .{ .at = end };
        }
    };
}

/// The payload's parameters on this binding: one colour, one relation both
/// ways, kept by the host as its topic's mesh. The rest are the defaults.
pub fn payloadParams() TypeParams {
    return .{ .m = 1, .symmetric = true, .host_relations = true };
}

/// The JOIN a subscription to the topic of `object_type` stands for, ours
/// and a peer's (seacast-bindings.md 0): every chunk, with duty.
pub fn topicJoin(object_type: TypeId, fork_digest: ForkDigest) Join {
    return .{
        .object_type = object_type,
        .fork_digest = fork_digest,
        .interest = .all,
        .custody_count = 0,
        .duty = .forward,
        .colours = 1,
    };
}

/// The payload's policy: one type, joined on every link.
pub fn Policy(comptime Chain: type) type {
    comptime assertChain(Chain);

    return struct {
        chain: *const Chain,
        joined: [1]TypeId = .{payload_type},
        type_params: TypeParams = payloadParams(),
        join: Join,

        const Self = @This();

        pub fn init(chain: *const Chain, fork_digest: ForkDigest) Self {
            return .{ .chain = chain, .join = topicJoin(payload_type, fork_digest) };
        }

        pub fn joinedTypes(self: *const Self) []const TypeId {
            return &self.joined;
        }

        pub fn params(self: *const Self, t: TypeId) *const TypeParams {
            assert(t == self.joined[0]);
            return &self.type_params;
        }

        pub fn ourJoin(self: *const Self, t: TypeId) Join {
            assert(t == self.joined[0] and self.join.object_type == t);
            return self.join;
        }

        /// A hash of the chunk and the peer's node, the same at every node
        /// (`tiebreak(f, p)`, seacast-lite.md 5.3).
        pub fn tiebreak(self: *const Self, chunk_id: *const ChunkId, peer: PeerId) u64 {
            var hasher = Sha256.init(.{});
            hasher.update(chunk_id);
            hasher.update(&self.chain.nodeId(peer));
            var digest: Bytes32 = undefined;
            hasher.final(&digest);
            return std.mem.readInt(u64, digest[0..8], .big);
        }

        pub fn nodeId(self: *const Self, peer: PeerId) NodeId {
            return self.chain.nodeId(peer);
        }
    };
}

/// The three parts of the payload's catalog over one chain, and the catalog
/// a node is driven with.
pub fn Parts(comptime Buffer: type, comptime Chain: type) type {
    return struct {
        codec: CodecType,
        domain: DomainType,
        policy: PolicyType,

        const Self = @This();
        pub const CodecType = Codec(Buffer, Chain);
        pub const DomainType = Domain(Chain);
        pub const PolicyType = Policy(Chain);
        pub const Catalog = host.Catalog(CodecType, DomainType, PolicyType);

        pub fn init(chain: *const Chain, topic: []const u8, fork_digest: ForkDigest) Self {
            return .{
                .codec = .init(chain, topic),
                .domain = .{ .chain = chain },
                .policy = .init(chain, fork_digest),
            };
        }

        pub fn catalog(self: *Self) Catalog {
            return .{ .codec = &self.codec, .domain = &self.domain, .policy = &self.policy };
        }
    };
}

test {
    _ = @import("payload_node_test.zig");
    _ = @import("payload_test.zig");
}
