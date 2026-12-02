//! A catalog and a world for the tests of the node: one object type, a
//! buffer that is a tag and a length, and host parts whose answers a test
//! sets.

const std = @import("std");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;

const Bitmap = @import("bitmap.zig").Bitmap;
const FiniteBitmap = @import("bitmap.zig").FiniteBitmap;
const InlineVec = @import("collections.zig").InlineVec;
const host = @import("host.zig");
const message = @import("message.zig");
const Join = message.Join;
const node_mod = @import("node.zig");
const types = @import("types.zig");
const Bytes32 = types.Bytes32;
const ChunkId = types.ChunkId;
const GroupId = types.GroupId;
const FamilyId = types.FamilyId;
const LinkFloor = types.LinkFloor;
const NodeConfig = types.NodeConfig;
const NodeId = types.NodeId;
const PeerId = types.PeerId;
const Shape = types.Shape;
const Timestamp = types.Timestamp;
const TypeId = types.TypeId;
const TypeParams = types.TypeParams;
const ValidationResult = types.ValidationResult;

pub const object_type: TypeId = 0;

pub const TestBuffer = struct {
    tag: u32 = 0,
    size: u32 = 0,

    pub fn len(self: *const TestBuffer) usize {
        return self.size;
    }
};

pub const Chunk = message.ChunkMsg(TestBuffer);

pub const Codec = struct {
    n: u32 = 8,
    k: u32 = 8,
    proof: ValidationResult = .accept,
    proofs_checked: usize = 0,

    pub fn shape(self: *const Codec, _: *const Chunk) ?Shape {
        return .{ .n = self.n, .k = self.k };
    }

    pub fn check(self: *const Codec, chunk: *const Chunk) host.Check {
        return if (chunk.index < self.n) .accept else .reject;
    }

    pub fn checkProof(self: *Codec, _: *const Chunk) ValidationResult {
        self.proofs_checked += 1;
        return self.proof;
    }

    pub fn headerId(_: *const Codec, chunk: *const Chunk) Bytes32 {
        return chunk.memo;
    }

    pub fn context(_: *const Codec, _: *const Chunk) []const u8 {
        return &.{};
    }
};

pub const Domain = struct {
    verdict: ValidationResult = .accept,
    ends_at: ?Timestamp = null,

    pub fn authenticate(self: *Domain, _: *const GroupId, _: *const Bytes32, _: []const u8) ValidationResult {
        return self.verdict;
    }

    pub fn authenticable(self: *const Domain, _: *const GroupId) bool {
        return self.verdict != .@"defer";
    }

    pub fn deadline(self: *const Domain, _: *const GroupId, _: []const u8) host.Deadline {
        return if (self.ends_at) |end| .{ .at = end } else .none;
    }
};

/// Asserts that it is asked of the one type it has joined and no other: a
/// type id from a peer must not reach it (rule R8).
pub const Policy = struct {
    type_params: TypeParams = .{},
    joined: [1]TypeId = .{object_type},
    join: Join = .{ .object_type = object_type, .custody_count = 1 },
    /// Mixed into every node id, so that a test can give two peer ids one
    /// node.
    same_node: bool = false,

    pub fn joinedTypes(self: *const Policy) []const TypeId {
        return &self.joined;
    }

    pub fn params(self: *const Policy, t: TypeId) *const TypeParams {
        assert(t == object_type);
        return &self.type_params;
    }

    pub fn ourJoin(self: *const Policy, t: TypeId) Join {
        assert(t == object_type);
        var ours = self.join;
        ours.colours = self.type_params.m;
        return ours;
    }

    pub fn tiebreak(_: *const Policy, chunk_id: *const ChunkId, peer: PeerId) u64 {
        return @as(u64, chunk_id[35]) +% peer;
    }

    pub fn nodeId(self: *const Policy, peer: PeerId) NodeId {
        var id: NodeId = @splat(0);
        if (!self.same_node) std.mem.writeInt(u64, id[0..8], peer, .little);
        id[31] = 1;
        return id;
    }
};

/// A codec whose chunks may fill a second group.
pub const RichCodec = struct {
    n: u32 = 8,
    k: u32 = 8,
    /// A group every index also fills, as a cell fills its row and column.
    cross_group: ?GroupId = null,

    pub fn shape(self: *const RichCodec, _: *const Chunk) ?Shape {
        return .{ .n = self.n, .k = self.k };
    }

    pub fn check(self: *const RichCodec, chunk: *const Chunk) host.Check {
        return if (chunk.index < self.n) .accept else .reject;
    }

    pub fn checkProof(_: *RichCodec, _: *const Chunk) ValidationResult {
        return .accept;
    }

    pub fn headerId(_: *const RichCodec, chunk: *const Chunk) Bytes32 {
        return chunk.memo;
    }

    pub fn context(_: *const RichCodec, _: *const Chunk) []const u8 {
        return &.{};
    }

    pub fn cross(self: *const RichCodec, _: *const GroupId, index: u32) host.Projected {
        const across = self.cross_group orelse return .{};
        return .singleton(.{ across, index });
    }
};

/// A policy with families, floors and more than one type: a group's family
/// is its `index`. As `Policy`, it asserts that it is asked of the types it
/// has joined and no other.
pub const RichPolicy = struct {
    type_params: TypeParams = .{},
    joined: []const TypeId = &.{object_type},
    join: Join = .{ .object_type = object_type, .custody_count = 1 },
    known_families: []const FamilyId = &.{0},
    duty_families: []const FamilyId = &.{0},
    unwanted_family: ?FamilyId = null,
    /// The peers whose derived interest holds every family, if not all do.
    covering: ?[]const PeerId = null,
    floors: []const LinkFloor = &.{},

    fn has(self: *const RichPolicy, t: TypeId) bool {
        return std.mem.indexOfScalar(TypeId, self.joined, t) != null;
    }

    pub fn joinedTypes(self: *const RichPolicy) []const TypeId {
        return self.joined;
    }

    pub fn params(self: *const RichPolicy, t: TypeId) *const TypeParams {
        assert(self.has(t));
        return &self.type_params;
    }

    pub fn ourJoin(self: *const RichPolicy, t: TypeId) Join {
        assert(self.has(t));
        var ours = self.join;
        ours.object_type = t;
        ours.colours = self.type_params.m;
        return ours;
    }

    pub fn tiebreak(_: *const RichPolicy, chunk_id: *const ChunkId, peer: PeerId) u64 {
        return @as(u64, chunk_id[35]) +% peer;
    }

    pub fn nodeId(_: *const RichPolicy, peer: PeerId) NodeId {
        var id: NodeId = @splat(0);
        std.mem.writeInt(u64, id[0..8], peer, .little);
        id[31] = 1;
        return id;
    }

    pub fn family(self: *const RichPolicy, of: *const GroupId) FamilyId {
        assert(self.has(of.type_id));
        return of.index;
    }

    pub fn families(self: *const RichPolicy, t: TypeId) host.Families {
        assert(self.has(t));
        return .fromSlice(self.known_families);
    }

    pub fn familiesWithDuty(self: *const RichPolicy, t: TypeId) host.Families {
        assert(self.has(t));
        return .fromSlice(self.duty_families);
    }

    pub fn wantsFamily(self: *const RichPolicy, t: TypeId, fam: FamilyId) bool {
        assert(self.has(t));
        return self.unwanted_family == null or self.unwanted_family.? != fam;
    }

    pub fn holdsFamily(self: *const RichPolicy, t: TypeId, _: FamilyId, peer: PeerId, _: *const NodeId, _: *const Join) bool {
        assert(self.has(t));
        const covering = self.covering orelse return true;
        return std.mem.indexOfScalar(PeerId, covering, peer) != null;
    }

    pub fn linkFloors(self: *const RichPolicy, t: TypeId) host.LinkFloors {
        assert(self.has(t));
        return .fromSlice(self.floors);
    }
};

/// A codec whose every answer a test sets. A chunk's `memo` is the root it
/// names: its header id and its context.
pub const LabCodec = struct {
    n: u32 = 8,
    k: u32 = 8,
    proof: ValidationResult = .accept,
    proofs_checked: usize = 0,
    /// The most a frame of a chunk takes, if the codec says.
    max_frame: ?usize = null,
    /// A frame of this tag fails the checks that read no data.
    bad_tag: ?u32 = null,
    /// A second index every chunk is said to fill, as a faulty `project`
    /// would.
    stray_index: ?u32 = null,
    /// A group every chunk of another also fills, as a cell fills its row
    /// and its column.
    cross_group: ?GroupId = null,
    /// A group whose key begins with an even byte at or past this one is
    /// filled together with its twin, whose key begins with the next.
    twins_from: ?u8 = null,
    /// With `per_copy` a copy is decided by the root it names: one of
    /// `roots` passes, `refused` fails, and any other waits for its root.
    per_copy: bool = false,
    roots: [2]?Bytes32 = .{ null, null },
    refused: ?Bytes32 = null,

    pub fn twin(self: *const LabCodec, of: *const GroupId) ?GroupId {
        const from = self.twins_from orelse return null;
        if (of.key[0] < from or of.key[0] % 2 != 0) return null;
        var other = of.*;
        other.key[0] += 1;
        return other;
    }

    pub fn shape(self: *const LabCodec, _: *const Chunk) ?Shape {
        return .{ .n = self.n, .k = self.k };
    }

    pub fn check(self: *const LabCodec, chunk: *const Chunk) host.Check {
        if (self.bad_tag) |tag| {
            if (chunk.frame.tag == tag) return .reject;
        }
        if (chunk.index >= self.n) return .reject;
        if (!self.per_copy) return .accept;
        for (self.roots) |installed| {
            const root = installed orelse continue;
            if (std.mem.eql(u8, &root, &chunk.memo)) return .accept;
        }
        if (self.refused) |root| {
            if (std.mem.eql(u8, &root, &chunk.memo)) return .reject;
        }
        return .{ .@"defer" = chunk.memo };
    }

    pub fn checkProof(self: *LabCodec, _: *const Chunk) ValidationResult {
        self.proofs_checked += 1;
        return self.proof;
    }

    pub fn headerId(_: *const LabCodec, chunk: *const Chunk) Bytes32 {
        return chunk.memo;
    }

    pub fn context(_: *const LabCodec, chunk: *const Chunk) []const u8 {
        return &chunk.memo;
    }

    pub fn maxFrameLen(self: *const LabCodec, _: TypeId) ?usize {
        return self.max_frame;
    }

    pub fn project(self: *const LabCodec, chunk: *const Chunk) host.Projected {
        var filled: host.Projected = .singleton(.{ chunk.group, chunk.index });
        if (self.stray_index) |index| filled.push(.{ chunk.group, index }) catch unreachable;
        if (self.cross_group) |across| {
            if (!across.eql(&chunk.group)) filled.push(.{ across, chunk.index }) catch unreachable;
        }
        if (self.twin(&chunk.group)) |other| filled.push(.{ other, chunk.index }) catch unreachable;
        return filled;
    }

    pub fn cross(self: *const LabCodec, of: *const GroupId, index: u32) host.Projected {
        if (self.twin(of)) |other| return .singleton(.{ other, index });
        const across = self.cross_group orelse return .{};
        if (across.eql(of)) return .{};
        return .singleton(.{ across, index });
    }
};

/// A domain that takes a group whose chunks name the root installed, or
/// any while none is set.
pub const LabDomain = struct {
    installed: ?Bytes32 = null,
    too_early: bool = false,
    rejects: bool = false,
    gate_open: bool = true,
    ends_at: ?Timestamp = null,
    /// Every group is outside the domain's live window.
    outside: bool = false,
    /// Groups whose gate is a header, taken once it is validated.
    cells: []const GroupId = &.{},
    header_validated: bool = false,
    asked: usize = 0,
    /// A group whose shape the domain knows, as it knows a row's.
    shaped: ?GroupId = null,
    shape: Shape = .{ .n = 4, .k = 2 },
    /// The one scope every group's samples are of, if not each its own.
    scope: ?GroupId = null,

    pub fn sampleScope(self: *const LabDomain, of: *const GroupId) GroupId {
        return self.scope orelse of.*;
    }

    pub fn shapeByGroup(self: *const LabDomain, of: *const GroupId) ?Shape {
        const known = self.shaped orelse return null;
        return if (known.eql(of)) self.shape else null;
    }

    pub fn authenticate(self: *LabDomain, of: *const GroupId, _: *const Bytes32, context: []const u8) ValidationResult {
        self.asked += 1;
        if (self.too_early) return .ignore;
        if (self.rejects) return .reject;
        if (self.header_validated) {
            for (self.cells) |*cell| {
                if (cell.eql(of)) return .accept;
            }
        }
        const root = self.installed orelse return .accept;
        return if (std.mem.eql(u8, &root, context)) .accept else .@"defer";
    }

    pub fn authenticable(self: *const LabDomain, _: *const GroupId) bool {
        return self.gate_open;
    }

    pub fn deadline(self: *const LabDomain, _: *const GroupId, _: []const u8) host.Deadline {
        if (self.outside) return .outside;
        return if (self.ends_at) |end| .{ .at = end } else .none;
    }
};

pub const LabPolicy = struct {
    type_params: TypeParams = .{},
    joined: [1]TypeId = .{object_type},
    interest: Bitmap = .every_index,
    /// One group the node wants other indices of.
    other: ?GroupId = null,
    other_interest: Bitmap = .empty,
    /// The node joins as a sampler does, and rebuilds nothing.
    declared: bool = false,
    derived: bool = false,
    /// The delay to a decode the node keeps for later, if it does not
    /// decode at `K`.
    later: ?types.Duration = null,
    /// Peer ids this many apart are connections of one node.
    nodes: u64 = 1 << 32,
    /// The first peer id is another connection of the second's node.
    alias: ?[2]PeerId = null,

    pub fn joinedTypes(self: *const LabPolicy) []const TypeId {
        return &self.joined;
    }

    pub fn params(self: *const LabPolicy, t: TypeId) *const TypeParams {
        assert(t == object_type);
        return &self.type_params;
    }

    pub fn ourJoin(self: *const LabPolicy, t: TypeId) Join {
        assert(t == object_type);
        return .{
            .object_type = t,
            .interest = if (self.declared) .declared else if (self.derived) .derived else .all,
            .duty = if (self.declared) .none else .forward,
            .colours = self.type_params.m,
        };
    }

    pub fn ownInterest(self: *const LabPolicy, of: *const GroupId) Bitmap {
        if (self.other) |other| {
            if (other.eql(of)) return self.other_interest;
        }
        return self.interest;
    }

    pub fn decodeAtK(self: *const LabPolicy, _: *const GroupId) bool {
        return !self.declared and self.later == null;
    }

    pub fn decodeLater(self: *LabPolicy, _: *const GroupId, _: u64) ?types.Duration {
        return self.later;
    }

    pub fn tiebreak(_: *const LabPolicy, chunk_id: *const ChunkId, peer: PeerId) u64 {
        return @as(u64, chunk_id[35]) +% peer;
    }

    pub fn nodeId(self: *const LabPolicy, peer: PeerId) NodeId {
        var id: NodeId = @splat(0);
        var of = peer;
        if (self.alias) |alias| {
            if (peer == alias[0]) of = alias[1];
        }
        std.mem.writeInt(u64, id[0..8], of % self.nodes, .little);
        id[31] = 1;
        return id;
    }
};

/// A chunk that names the root `root`: its id is the place's and the
/// root's.
pub fn labChunk(of: GroupId, index: u32, root: u8) Chunk {
    var chunk = chunkOf(of, index, 100);
    chunk.memo = @splat(root);
    chunk.cached_id[39] = root;
    return chunk;
}

pub fn allBits(n: u32) FiniteBitmap {
    return Bitmap.allBits(n).finite().?;
}

pub const World = WorldOf(Codec, Policy);
pub const RichWorld = WorldOf(RichCodec, RichPolicy);
pub const LabWorld = WorldWith(LabCodec, LabDomain, LabPolicy);
pub const Catalog = World.CatalogType;
pub const Node = World.NodeType;

pub fn group(tag: u8) GroupId {
    return .init(object_type, @splat(tag), 0);
}

/// A group of family `fam` under `RichPolicy`.
pub fn groupOf(tag: u8, fam: FamilyId) GroupId {
    return .init(object_type, @splat(tag), fam);
}

pub fn chunkId(of: GroupId, index: u32) ChunkId {
    var id: ChunkId = @splat(0);
    id[0] = of.type_id;
    id[1..33].* = of.key;
    std.mem.writeInt(u16, id[33..35], of.index, .little);
    std.mem.writeInt(u32, id[35..39], index, .little);
    return id;
}

pub fn chunkOf(of: GroupId, index: u32, size: u32) Chunk {
    return .{
        .group = of,
        .index = index,
        .frame = .{ .tag = index, .size = size },
        .cached_id = chunkId(of, index),
    };
}

/// Tables small enough to make and fill in a test.
pub fn smallConfig() NodeConfig {
    var config: NodeConfig = .{ .seed = 0x5eac_a57, .hash_seed = 0x7ab1_e5, .instance = 1 };
    config.capacities = .{
        .max_peers = 8,
        .max_types = 2,
        .max_groups = 16,
        .max_wide_groups = 4,
        .max_pairs = 8 * 16,
        .max_wide_pairs = 8,
        .max_stored_chunks = 128,
        .max_relation_keys = 16,
        .max_asks = 64,
        .max_seen_ids = 128,
        .max_deferred_chunks = 16,
        .max_queue_entries_per_peer = 16,
        .max_owed_pairs = 8 * 8,
        .max_owed_single_per_peer = 4,
        .max_repair_samples = 4,
        .max_kept_parks = 16,
        .max_ask_peers = 64,
        .max_sent = 32,
        .max_unverified_chunks = 16,
        .max_deliveries = 4,
        .max_penalties = 4,
        .max_unreachable = 4,
        .max_evidence = 4,
    };
    return config;
}

/// What a peer's writer was given: the indices pushed, offered and held are
/// of any group.
pub const Sent = struct {
    joins: usize = 0,
    chunks: usize = 0,
    pushed: Bitmap = .empty,
    offers: usize = 0,
    offered: Bitmap = .empty,
    holdings: usize = 0,
    held: Bitmap = .empty,
    claim_all: bool = false,
    grafts: InlineVec(message.Graft, 64) = .{},
    prunes: InlineVec(message.Prune, 64) = .{},
};

/// The bytes `Node.init` allocates with `config`, with what their
/// alignment costs: all the node ever allocates.
pub fn memoryFootprint(backing: Allocator, config: NodeConfig, limit: usize) !usize {
    const arena = try backing.alloc(u8, limit);
    defer backing.free(arena);
    var fixed = std.heap.FixedBufferAllocator.init(arena);
    var made = try Node.init(fixed.allocator(), config);
    const footprint = fixed.end_index;
    made.deinit(fixed.allocator());
    return footprint;
}

pub fn WorldOf(comptime CodecType: type, comptime PolicyType: type) type {
    return WorldWith(CodecType, Domain, PolicyType);
}

pub fn WorldWith(comptime CodecType: type, comptime DomainType: type, comptime PolicyType: type) type {
    return struct {
        codec: CodecType = .{},
        domain: DomainType = .{},
        policy: PolicyType = .{},
        node: NodeType,
        now: Timestamp = 1_000_000_000,
        /// What `popDecodeJob` fills.
        inputs: [64]Chunk = undefined,

        const Self = @This();

        pub const CatalogType = host.Catalog(CodecType, DomainType, PolicyType);
        pub const NodeType = node_mod.Node(TestBuffer, CatalogType);

        pub fn init(allocator: Allocator, config: NodeConfig) Allocator.Error!Self {
            return .{ .node = try NodeType.init(allocator, config) };
        }

        pub fn deinit(self: *Self, allocator: Allocator) void {
            self.node.deinit(allocator);
            self.* = undefined;
        }

        pub fn catalog(self: *Self) CatalogType {
            return .{ .codec = &self.codec, .domain = &self.domain, .policy = &self.policy };
        }

        pub fn connect(self: *Self, peer: PeerId) !void {
            _ = try self.node.connectPeer(peer, false, self.now, self.catalog());
        }

        /// `peer`'s JOIN arrives, and what it has us send is written.
        pub fn join(self: *Self, peer: PeerId, theirs: Join) !void {
            var rpc: NodeType.Rpc = .{};
            try rpc.joins.push(theirs);
            _ = self.node.onFrame(self.node.slots.stamp(peer), &rpc, self.now, self.catalog());
            _ = self.drain(peer);
        }

        /// Connects `peer` and has the JOINs cross for the one type, the
        /// peer's as ours is.
        pub fn link(self: *Self, peer: PeerId) !void {
            try self.connect(peer);
            try self.join(peer, self.policy.ourJoin(object_type));
            assert(self.node.isLinked(peer, object_type));
        }

        /// `link` for a peer whose JOIN names `interest`, with duty.
        pub fn linkAs(self: *Self, peer: PeerId, interest: types.InterestKind) !void {
            try self.connect(peer);
            var theirs = self.policy.ourJoin(object_type);
            theirs.interest = interest;
            theirs.duty = .forward;
            try self.join(peer, theirs);
            assert(self.node.isLinked(peer, object_type));
        }

        pub fn frame(self: *Self, peer: PeerId, rpc: *const NodeType.Rpc) host.FrameResult {
            return self.node.onFrame(self.node.slots.stamp(peer), rpc, self.now, self.catalog());
        }

        /// A chunk from `peer`. Returns whether the node kept its buffer.
        pub fn recv(self: *Self, peer: PeerId, sent: Chunk) bool {
            var rpc: NodeType.Rpc = .{};
            rpc.chunk = sent;
            return self.frame(peer, &rpc).chunk_kept;
        }

        pub fn offer(self: *Self, peer: PeerId, of: GroupId, bits: FiniteBitmap) void {
            var rpc: NodeType.Rpc = .{};
            rpc.haves.push(.initOffer(of, bits)) catch unreachable;
            _ = self.frame(peer, &rpc);
        }

        pub fn holding(self: *Self, peer: PeerId, of: GroupId, bits: FiniteBitmap, claim_all: bool) void {
            var rpc: NodeType.Rpc = .{};
            rpc.haves.push(.initHolding(of, bits, claim_all, false)) catch unreachable;
            _ = self.frame(peer, &rpc);
        }

        pub fn want(self: *Self, peer: PeerId, asked: message.Want) void {
            var rpc: NodeType.Rpc = .{};
            rpc.wants.push(asked) catch unreachable;
            _ = self.frame(peer, &rpc);
        }

        /// The penalties given since the last call.
        pub fn penalties(self: *Self) usize {
            var count: usize = 0;
            while (self.node.popPenalty()) |_| count += 1;
            return count + @as(usize, @intCast(self.node.penalties_dropped));
        }

        /// The indices of `of` asked of `peer` in what its writer is given,
        /// with the chunks written.
        pub fn asksOf(self: *Self, peer: PeerId, of: GroupId) Bitmap {
            var bits: Bitmap = .empty;
            for (0..4096) |_| {
                const entry = switch (self.next(peer)) {
                    .send => |entry| entry,
                    .again => continue,
                    .wait, .empty => return bits,
                };
                for (entry.wants.constSlice()) |*wanted| {
                    if (wanted.group.eql(&of)) bits.bitOrAssign(&wanted.bits.toBitmap());
                }
            }
            unreachable;
        }

        /// The host's verdict on the next chunk it was given to verify.
        /// Null: none waits. Else whether the node kept the buffer.
        pub fn verifyNext(self: *Self, result: ValidationResult) ?bool {
            const job = switch (self.node.popUnverified()) {
                .job => |job| job,
                .again, .empty => return null,
            };
            return self.node.onValidated(job.job, result, self.now, self.catalog()) == .kept;
        }

        /// The host's level 2 of the next group it was given: with `K`
        /// chunks every chunk is rebuilt, each naming the root the first
        /// names; with fewer the group is inconsistent.
        pub fn decodeNext(self: *Self) ?NodeType.Decoded {
            const job = self.node.popDecodeJob(&self.inputs) orelse return null;
            const token = job.token;
            const n = job.shape.n;
            const first = job.chunks[0];
            if (job.chunks.len < job.shape.k) {
                return self.node.onDecoded(token, null, &.{}, self.now, self.catalog()) catch unreachable;
            }
            var rebuilt: [64]Chunk = undefined;
            for (rebuilt[0..n], 0..) |*made, i| {
                made.* = chunkOf(token.group, @intCast(i), 100);
                made.memo = first.memo;
                made.cached_id[39] = first.cached_id[39];
            }
            const object: TestBuffer = .{ .tag = 0xaa, .size = 16 };
            return self.node.onDecoded(token, object, rebuilt[0..n], self.now, self.catalog()) catch unreachable;
        }

        /// Opens `of` with the codec's shape, as a first chunk does.
        pub fn open(self: *Self, of: GroupId) !void {
            try self.node.groups.open(of, of.type_id);
            const record = self.node.groups.getMut(&of).?;
            record.hdr = .{ .n = self.codec.n, .k = self.codec.k };
            record.state = .collecting;
            record.known_at = self.now;
        }

        /// Stores a chunk of `size` bytes as one received and accepted is.
        pub fn store(self: *Self, of: GroupId, index: u32, size: u32) !void {
            if (self.node.groups.get(&of) == null) try self.open(of);
            const stored = chunkOf(of, index, size);
            try self.node.keepBuffer();
            _ = try self.node.chunks.put(.{ of, index }, stored);
            _ = try self.node.known_id.put(.{ of, index }, stored.cached_id);
            _ = try self.node.stored.put(stored.cached_id, .{ .frame = stored.frame, .places = 1 });
            try self.node.groups.setBit(of, .mine, index);
            try self.node.groups.setBit(of, .received, index);
        }

        pub fn next(self: *Self, peer: PeerId) NodeType.Outcome {
            return self.node.nextToSend(self.node.slots.stamp(peer), self.now, self.catalog());
        }

        /// Writes everything `peer` has to take. Returns the chunks written.
        pub fn drain(self: *Self, peer: PeerId) usize {
            var chunks: usize = 0;
            for (0..4096) |_| {
                switch (self.next(peer)) {
                    .send => |entry| chunks += @intFromBool(entry.chunk != null),
                    .again => {},
                    .wait, .empty => return chunks,
                }
            }
            unreachable;
        }

        /// Writes everything `peer` has to take, and tells what it was.
        pub fn take(self: *Self, peer: PeerId) Sent {
            var sent: Sent = .{};
            for (0..4096) |_| {
                const entry = switch (self.next(peer)) {
                    .send => |entry| entry,
                    .again => continue,
                    .wait, .empty => return sent,
                };
                sent.joins += entry.joins.len;
                if (entry.chunk) |*chunk| {
                    sent.chunks += 1;
                    sent.pushed.set(chunk.index);
                }
                for (entry.haves.constSlice()) |*have| {
                    if (have.offer) {
                        sent.offers += 1;
                        sent.offered.bitOrAssign(&have.bits.toBitmap());
                    } else {
                        sent.holdings += 1;
                        sent.held.bitOrAssign(&have.bits.toBitmap());
                        sent.claim_all = sent.claim_all or have.claim_all;
                    }
                }
                for (entry.grafts.constSlice()) |graft| sent.grafts.push(graft) catch unreachable;
                for (entry.prunes.constSlice()) |prune| sent.prunes.push(prune) catch unreachable;
            }
            unreachable;
        }

        pub fn advance(self: *Self, by: types.Duration, budget: u32) host.Advance {
            self.now += by;
            return self.node.advance(self.now, budget, self.catalog());
        }

        /// Runs the reclaim pass and the heartbeat's upkeep to their end.
        pub fn settle(self: *Self) void {
            for (0..64) |_| {
                const more = self.advance(0, 1 << 20);
                if (!more.reclaiming and !more.upkeep and !more.prompt) return;
            }
            unreachable;
        }

        /// A heartbeat, and its upkeep to the end. Starts the node if it
        /// has not been.
        pub fn beat(self: *Self) void {
            if (self.node.heartbeat_timer == null) self.node.start(self.now);
            _ = self.advance(self.node.config.heartbeat, 1 << 20);
            self.settle();
        }
    };
}

test {
    _ = @import("test_support_test.zig");
}
