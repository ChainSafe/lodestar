//! What the node asks of its host, and what it hands back (rules R3, R4).
//!
//! The host gives a catalog: a struct of three pointers, `codec`, `domain`
//! and `policy`, to types of its own with the methods `assertCodec`,
//! `assertDomain` and `assertPolicy` name. A method marked optional below
//! may be left out; `Dispatch` then answers as the protocol's default.
//! Every method is synchronous, bounded, and calls nothing of the node.
//!
//! Buffers. A `Buffer` is a handle the node copies and never reads. The
//! host owns every buffer it passes in until the node says it kept it
//! (`FrameResult.chunk_kept`, and the results of the calls that store). A
//! buffer the node kept comes back exactly once: in a `Delivery`, in an
//! `Evidence`, from `popRelease`, or by `onValidated` answering
//! `returned`. A buffer in what `nextToSend` returns, in a `DecodeJob` or
//! in an `Unverified`, is lent: the first two until the host's next call
//! into the node, the last until its verdict.
//!
//! The node keeps one buffer a chunk id, the first it kept of the id,
//! whatever places the chunk fills and whatever is published or rebuilt
//! over them. A second handle of an id it stores is not kept, or, where a
//! call's contract is that the node keeps what it is given (`publish`),
//! is taken and given straight back by `popRelease`. Handles are told
//! apart by value: the host gives no two buffers one handle.
//! `Node.auditBuffers` proves the count in a test.
//!
//! Jobs (rule R5). A job handed to the host bears a token no other job
//! has. Its result is taken once, for that token: a result that comes
//! again, or under a token the node did not give, is answered as stale,
//! changes nothing and moves no buffer.
//!
//! Chunk identity (rule R6). `ChunkMsg.cached_id` is computed by the
//! binding from the bytes of the frame, never copied from what a peer
//! says, and begins with the chunk's group.
//!
//! Identities (rule R10). What one node holds of the node's tables is
//! bounded for its `NodeId`, whatever its connections: `policy.nodeId`
//! says whose a connection is, and the node takes its word. How many
//! node ids there are is the host's to bound: by its limit on
//! connections (`CapacityConfig.max_peers`) and by what it lets a peer
//! claim as its id. With every share taken the node refuses new work:
//! it gives up no group in which a chunk was verified for one in which
//! none was.
//!
//! Time. The host calls `advance` when `nextDeadline` is due, and again
//! while its result says a pass goes on (`Advance`). `nextDeadline` is
//! the time of the call before while work an arrival left waits: such
//! work is done by `advance`, in steps, and never waits for a heartbeat.

const std = @import("std");
const assert = std.debug.assert;

const Bitmap = @import("bitmap.zig").Bitmap;
const collections = @import("collections.zig");
const InlineVec = collections.InlineVec;
const message = @import("message.zig");
const types = @import("types.zig");
const Bytes32 = types.Bytes32;
const ChunkId = types.ChunkId;
const Duration = types.Duration;
const Duty = types.Duty;
const FamilyId = types.FamilyId;
const GenerationPeerId = types.GenerationPeerId;
const GroupId = types.GroupId;
const GroupIndex = types.GroupIndex;
const DecodeToken = types.DecodeToken;
const GroupToken = types.GroupToken;
const JobToken = types.JobToken;
const Join = message.Join;
const LinkFloor = types.LinkFloor;
const NodeId = types.NodeId;
const PeerId = types.PeerId;
const PenaltyReason = types.PenaltyReason;
const Shape = types.Shape;
const Timestamp = types.Timestamp;
const TypeId = types.TypeId;
const TypeParams = types.TypeParams;
const ValidationResult = types.ValidationResult;

pub const Projected = InlineVec(GroupIndex, collections.max_projected);
pub const Families = InlineVec(FamilyId, collections.max_chunks);
pub const LinkFloors = InlineVec(LinkFloor, collections.max_chunks);
pub const RepairPeers = InlineVec(PeerId, collections.max_inline_peers);

/// A slice of bytes, or a type with `len(*const Buffer) usize`.
pub fn assertBuffer(comptime Buffer: type) void {
    switch (@typeInfo(Buffer)) {
        .pointer => |info| if (info.size != .slice) @compileError("a Buffer pointer must be a slice"),
        .@"struct", .@"union", .@"enum" => requireMethod(Buffer, "len", 1, "Buffer"),
        else => @compileError("Buffer must be a slice or a type with len()"),
    }
}

pub fn bufferLen(comptime Buffer: type, buffer: *const Buffer) usize {
    return switch (@typeInfo(Buffer)) {
        .pointer => buffer.len,
        else => buffer.len(),
    };
}

fn requireMethod(comptime T: type, comptime name: []const u8, comptime params: usize, comptime part: []const u8) void {
    if (!@hasDecl(T, name)) {
        @compileError(part ++ " " ++ @typeName(T) ++ " lacks " ++ name ++ "()");
    }
    checkMethod(T, name, params, part);
}

fn optionalMethod(comptime T: type, comptime name: []const u8, comptime params: usize, comptime part: []const u8) void {
    if (@hasDecl(T, name)) checkMethod(T, name, params, part);
}

fn checkMethod(comptime T: type, comptime name: []const u8, comptime params: usize, comptime part: []const u8) void {
    const info = @typeInfo(@TypeOf(@field(T, name)));
    if (info != .@"fn") @compileError(part ++ " " ++ @typeName(T) ++ "." ++ name ++ " is not a function");
    if (info.@"fn".params.len != params) {
        @compileError(part ++ " " ++ @typeName(T) ++ "." ++ name ++ " takes the wrong number of parameters");
    }
}

/// The networking mechanics of the object types (`TypeCodec`). With `Chunk`
/// for `ChunkMsg(Buffer)`:
///
/// - `shape(*const Codec, *const Chunk) ?Shape`
/// - `check(*const Codec, *const Chunk) bool`: level 1 but the proof.
/// - `checkProof(*Codec, *const Chunk) ValidationResult`: `pending` to have
///   it checked off the chunk path (`popUnverified`, `onValidated`).
/// - `headerId(*const Codec, *const Chunk) Bytes32`
/// - `context(*const Codec, *const Chunk) []const u8`
/// - optional `project(*const Codec, *const Chunk) Projected`
/// - optional `cross(*const Codec, *const GroupId, u32) Projected`
/// - optional `wireSize(*const Codec, *const Chunk, first_of_group: bool) usize`
///
/// Level 2 is the host's: it runs on a `DecodeJob` and answers `onDecoded`.
pub fn assertCodec(comptime Codec: type) void {
    requireMethod(Codec, "shape", 2, "codec");
    requireMethod(Codec, "check", 2, "codec");
    requireMethod(Codec, "checkProof", 2, "codec");
    requireMethod(Codec, "headerId", 2, "codec");
    requireMethod(Codec, "context", 2, "codec");
    optionalMethod(Codec, "project", 2, "codec");
    optionalMethod(Codec, "cross", 3, "codec");
    optionalMethod(Codec, "wireSize", 3, "codec");
}

/// What a group belongs to, and whether that is authentic (`Domain`):
///
/// - `authenticate(*Domain, *const GroupId, header_id: *const Bytes32, context: []const u8) ValidationResult`:
///   `accept`, `reject`, `defer` (then `onGroupsAuthenticated`) or `ignore`.
/// - `authenticable(*const Domain, *const GroupId) bool`
/// - optional `deadline(*const Domain, *const GroupId, context: []const u8) ?Timestamp`
/// - optional `sampleScope(*const Domain, *const GroupId) GroupId`
/// - optional `shapeByGroup(*const Domain, *const GroupId) ?Shape`
pub fn assertDomain(comptime Domain: type) void {
    requireMethod(Domain, "authenticate", 4, "domain");
    requireMethod(Domain, "authenticable", 2, "domain");
    optionalMethod(Domain, "deadline", 3, "domain");
    optionalMethod(Domain, "sampleScope", 2, "domain");
    optionalMethod(Domain, "shapeByGroup", 2, "domain");
}

/// What this node takes part in and how (`Policy`):
///
/// - `joinedTypes(*const Policy) []const TypeId`: at most `max_joined_types`.
/// - `params(*const Policy, TypeId) *const TypeParams`: asked of joined types only.
/// - `ourJoin(*const Policy, TypeId) Join`: asked of joined types only.
/// - `tiebreak(*const Policy, *const ChunkId, PeerId) u64`
/// - `nodeId(*const Policy, PeerId) NodeId`
/// - optional `family(*const Policy, *const GroupId) FamilyId`
/// - optional `families(*const Policy, TypeId) Families`: every family of the
///   type, those of `familiesWithDuty` among them. A relation is kept for
///   these alone, so their number times the type's `M`, over the joined
///   types, is at most `max_relation_keys`.
/// - optional `derivedInterest(*const Policy, *const GroupId, ?Shape, PeerId, *const NodeId, *const Join) Bitmap`
/// - optional `ownInterest(*const Policy, *const GroupId) Bitmap`
/// - optional `familiesWithDuty(*const Policy, TypeId) Families`
/// - optional `wantsFamily(*const Policy, TypeId, FamilyId) bool`
/// - optional `holdsFamily(*const Policy, TypeId, FamilyId, PeerId, *const NodeId, *const Join) bool`
/// - optional `highCustody(*const Policy, TypeId, *const Join) bool`
/// - optional `linkFloors(*const Policy, TypeId) LinkFloors`
/// - optional `dutyFor(*const Policy, *const GroupId) Duty`
/// - optional `decodeAtK(*const Policy, *const GroupId) bool`
/// - optional `decodeLater(*Policy, *const GroupId, draw: u64) ?Duration`:
///   `draw` is the node's, for a jitter.
/// - optional `repairTo(*const Policy, *const GroupId) ?RepairPeers`
pub fn assertPolicy(comptime Policy: type) void {
    requireMethod(Policy, "joinedTypes", 1, "policy");
    requireMethod(Policy, "params", 2, "policy");
    requireMethod(Policy, "ourJoin", 2, "policy");
    requireMethod(Policy, "tiebreak", 3, "policy");
    requireMethod(Policy, "nodeId", 2, "policy");
    optionalMethod(Policy, "family", 2, "policy");
    optionalMethod(Policy, "families", 2, "policy");
    optionalMethod(Policy, "derivedInterest", 6, "policy");
    optionalMethod(Policy, "ownInterest", 2, "policy");
    optionalMethod(Policy, "familiesWithDuty", 2, "policy");
    optionalMethod(Policy, "wantsFamily", 3, "policy");
    optionalMethod(Policy, "holdsFamily", 6, "policy");
    optionalMethod(Policy, "highCustody", 3, "policy");
    optionalMethod(Policy, "linkFloors", 2, "policy");
    optionalMethod(Policy, "dutyFor", 2, "policy");
    optionalMethod(Policy, "decodeAtK", 2, "policy");
    optionalMethod(Policy, "decodeLater", 3, "policy");
    optionalMethod(Policy, "repairTo", 2, "policy");
}

fn PartOf(comptime CatalogType: type, comptime name: []const u8) type {
    if (!@hasField(CatalogType, name)) @compileError("a catalog has a field " ++ name);
    const info = @typeInfo(@FieldType(CatalogType, name));
    if (info != .pointer or info.pointer.size != .one) {
        @compileError("catalog." ++ name ++ " is a pointer to the host's type");
    }
    return info.pointer.child;
}

pub fn assertCatalog(comptime CatalogType: type) void {
    assertCodec(PartOf(CatalogType, "codec"));
    assertDomain(PartOf(CatalogType, "domain"));
    assertPolicy(PartOf(CatalogType, "policy"));
}

/// The catalog of three host types.
pub fn Catalog(comptime Codec: type, comptime Domain: type, comptime Policy: type) type {
    return struct {
        codec: *Codec,
        domain: *Domain,
        policy: *Policy,
    };
}

/// Every call the node makes into a catalog. A type id a peer chose reaches
/// no host method unless the node has joined the type (rule R8): for
/// another the answer is the one that keeps nothing and sends nothing.
pub fn Dispatch(comptime Buffer: type, comptime CatalogType: type) type {
    comptime assertBuffer(Buffer);
    comptime assertCatalog(CatalogType);

    return struct {
        pub const Chunk = message.ChunkMsg(Buffer);
        const Codec = PartOf(CatalogType, "codec");
        const Domain = PartOf(CatalogType, "domain");
        const Policy = PartOf(CatalogType, "policy");

        pub fn joinedTypes(catalog: CatalogType) []const TypeId {
            const joined_types: []const TypeId = catalog.policy.joinedTypes();
            assert(joined_types.len <= collections.max_joined_types);
            return joined_types;
        }

        pub fn joined(catalog: CatalogType, t: TypeId) bool {
            return std.mem.indexOfScalar(TypeId, joinedTypes(catalog), t) != null;
        }

        pub fn params(catalog: CatalogType, t: TypeId) ?*const TypeParams {
            if (!joined(catalog, t)) return null;
            return catalog.policy.params(t);
        }

        pub fn ourJoin(catalog: CatalogType, t: TypeId) ?Join {
            if (!joined(catalog, t)) return null;
            const join: Join = catalog.policy.ourJoin(t);
            assert(join.object_type == t);
            return join;
        }

        pub fn tiebreak(catalog: CatalogType, chunk_id: *const ChunkId, peer: PeerId) u64 {
            return catalog.policy.tiebreak(chunk_id, peer);
        }

        pub fn nodeId(catalog: CatalogType, peer: PeerId) NodeId {
            return catalog.policy.nodeId(peer);
        }

        pub fn shape(catalog: CatalogType, chunk: *const Chunk) ?Shape {
            if (!joined(catalog, chunk.group.type_id)) return null;
            return catalog.codec.shape(chunk);
        }

        pub fn check(catalog: CatalogType, chunk: *const Chunk) bool {
            if (!joined(catalog, chunk.group.type_id)) return false;
            return catalog.codec.check(chunk);
        }

        pub fn checkProof(catalog: CatalogType, chunk: *const Chunk) ValidationResult {
            if (!joined(catalog, chunk.group.type_id)) return .ignore;
            return catalog.codec.checkProof(chunk);
        }

        pub fn headerId(catalog: CatalogType, chunk: *const Chunk) Bytes32 {
            if (!joined(catalog, chunk.group.type_id)) return @splat(0);
            return catalog.codec.headerId(chunk);
        }

        pub fn context(catalog: CatalogType, chunk: *const Chunk) []const u8 {
            if (!joined(catalog, chunk.group.type_id)) return &.{};
            return catalog.codec.context(chunk);
        }

        /// Every `(group, index)` a chunk fills (`T.project(f)`), but for an
        /// index no bitmap can name and a group of another type than the
        /// node runs.
        pub fn project(catalog: CatalogType, chunk: *const Chunk) Projected {
            if (!joined(catalog, chunk.group.type_id)) return .{};
            var projected: Projected = if (@hasDecl(Codec, "project"))
                catalog.codec.project(chunk)
            else
                .singleton(.{ chunk.group, chunk.index });
            projected.retain(catalog, nameable);
            return projected;
        }

        pub fn cross(catalog: CatalogType, group: *const GroupId, index: u32) Projected {
            if (!@hasDecl(Codec, "cross") or !joined(catalog, group.type_id)) return .{};
            var crossed: Projected = catalog.codec.cross(group, index);
            crossed.retain(catalog, nameable);
            return crossed;
        }

        fn nameable(catalog: CatalogType, pair: *const GroupIndex) bool {
            return pair[1] < @import("bitmap.zig").max_bitmap_bits and joined(catalog, pair[0].type_id);
        }

        pub fn wireSize(catalog: CatalogType, chunk: *const Chunk, first_of_group: bool) usize {
            if (!@hasDecl(Codec, "wireSize") or !joined(catalog, chunk.group.type_id)) {
                return bufferLen(Buffer, &chunk.frame);
            }
            return catalog.codec.wireSize(chunk, first_of_group);
        }

        /// Never `pending`: an answer of `pending` is taken as `ignore`.
        pub fn authenticate(
            catalog: CatalogType,
            group: *const GroupId,
            header_id: *const Bytes32,
            group_context: []const u8,
        ) ValidationResult {
            if (!joined(catalog, group.type_id)) return .ignore;
            const result: ValidationResult = catalog.domain.authenticate(group, header_id, group_context);
            return if (result == .pending) .ignore else result;
        }

        pub fn authenticable(catalog: CatalogType, group: *const GroupId) bool {
            if (!joined(catalog, group.type_id)) return false;
            return catalog.domain.authenticable(group);
        }

        pub fn deadline(catalog: CatalogType, group: *const GroupId, group_context: []const u8) ?Timestamp {
            if (!@hasDecl(Domain, "deadline") or !joined(catalog, group.type_id)) return null;
            return catalog.domain.deadline(group, group_context);
        }

        pub fn sampleScope(catalog: CatalogType, group: *const GroupId) GroupId {
            if (!@hasDecl(Domain, "sampleScope") or !joined(catalog, group.type_id)) return group.*;
            return catalog.domain.sampleScope(group);
        }

        pub fn shapeByGroup(catalog: CatalogType, group: *const GroupId) ?Shape {
            if (!@hasDecl(Domain, "shapeByGroup") or !joined(catalog, group.type_id)) return null;
            return catalog.domain.shapeByGroup(group);
        }

        pub fn family(catalog: CatalogType, group: *const GroupId) FamilyId {
            if (!@hasDecl(Policy, "family") or !joined(catalog, group.type_id)) return 0;
            return catalog.policy.family(group);
        }

        pub fn families(catalog: CatalogType, t: TypeId) Families {
            if (!joined(catalog, t)) return .{};
            if (!@hasDecl(Policy, "families")) return .singleton(0);
            return catalog.policy.families(t);
        }

        pub fn derivedInterest(
            catalog: CatalogType,
            group: *const GroupId,
            group_shape: ?Shape,
            peer: PeerId,
            node_id: *const NodeId,
            join: *const Join,
        ) Bitmap {
            if (!joined(catalog, group.type_id)) return .empty;
            if (!@hasDecl(Policy, "derivedInterest")) return .every_index;
            return catalog.policy.derivedInterest(group, group_shape, peer, node_id, join);
        }

        pub fn ownInterest(catalog: CatalogType, group: *const GroupId) Bitmap {
            if (!joined(catalog, group.type_id)) return .empty;
            if (!@hasDecl(Policy, "ownInterest")) return .every_index;
            return catalog.policy.ownInterest(group);
        }

        pub fn familiesWithDuty(catalog: CatalogType, t: TypeId) Families {
            if (!joined(catalog, t)) return .{};
            if (!@hasDecl(Policy, "familiesWithDuty")) return .singleton(0);
            return catalog.policy.familiesWithDuty(t);
        }

        pub fn wantsFamily(catalog: CatalogType, t: TypeId, fam: FamilyId) bool {
            if (!joined(catalog, t)) return false;
            if (!@hasDecl(Policy, "wantsFamily")) return true;
            return catalog.policy.wantsFamily(t, fam);
        }

        pub fn holdsFamily(
            catalog: CatalogType,
            t: TypeId,
            fam: FamilyId,
            peer: PeerId,
            node_id: *const NodeId,
            join: *const Join,
        ) bool {
            if (!joined(catalog, t)) return false;
            if (!@hasDecl(Policy, "holdsFamily")) return true;
            return catalog.policy.holdsFamily(t, fam, peer, node_id, join);
        }

        pub fn highCustody(catalog: CatalogType, t: TypeId, join: *const Join) bool {
            if (!joined(catalog, t)) return false;
            if (!@hasDecl(Policy, "highCustody")) return join.interest == .all;
            return catalog.policy.highCustody(t, join);
        }

        pub fn linkFloors(catalog: CatalogType, t: TypeId) LinkFloors {
            if (!@hasDecl(Policy, "linkFloors") or !joined(catalog, t)) return .{};
            return catalog.policy.linkFloors(t);
        }

        pub fn dutyFor(catalog: CatalogType, group: *const GroupId) Duty {
            const join = ourJoin(catalog, group.type_id) orelse return .none;
            if (!@hasDecl(Policy, "dutyFor")) return join.duty;
            return catalog.policy.dutyFor(group);
        }

        pub fn decodeAtK(catalog: CatalogType, group: *const GroupId) bool {
            if (!joined(catalog, group.type_id)) return false;
            if (!@hasDecl(Policy, "decodeAtK")) return true;
            return catalog.policy.decodeAtK(group);
        }

        pub fn decodeLater(catalog: CatalogType, group: *const GroupId, draw: u64) ?Duration {
            if (!@hasDecl(Policy, "decodeLater") or !joined(catalog, group.type_id)) return null;
            return catalog.policy.decodeLater(group, draw);
        }

        /// Null: the default set, the peers in the push relation and those
        /// outside it whose interest in the group is not `all`.
        pub fn repairTo(catalog: CatalogType, group: *const GroupId) ?RepairPeers {
            if (!joined(catalog, group.type_id)) return RepairPeers{};
            if (!@hasDecl(Policy, "repairTo")) return null;
            return catalog.policy.repairTo(group);
        }
    };
}

/// Level 2 of a group is due. `chunks` are those held, in index order, lent
/// until the host's next call into the node. The result goes to
/// `onDecoded` with `token`. A result is taken once, for the job its token
/// names: one that comes again, or for a group that ended or was decoded
/// since, is answered `taken == false` and changes nothing. `error.Full`
/// takes nothing either, and the same token is given again.
pub fn DecodeJob(comptime Buffer: type) type {
    return struct {
        token: DecodeToken,
        shape: Shape,
        chunks: []const message.ChunkMsg(Buffer),
    };
}

/// A chunk whose proof the host checks off the chunk path. The node keeps
/// the chunk's buffer while the host has the job: `chunk` is lent, and
/// nothing gives the buffer back before the verdict, whatever becomes of
/// `peer`'s connection or of the group. The verdict goes to `onValidated`
/// with `job`, and the answer says whose the buffer is then
/// (`types.Validated`): `kept`, the node's still; `returned`, the host's
/// again; `stale`, the token names no job the host has (a second verdict,
/// or a token the node never gave), nothing changed, and the host does
/// nothing with the buffer. `peer` and `token` tell what the job is for.
pub fn Unverified(comptime Buffer: type) type {
    return struct {
        job: JobToken,
        peer: GenerationPeerId,
        token: GroupToken,
        chunk: message.ChunkMsg(Buffer),
    };
}

/// An object rebuilt and checked at level 2, for the application's level 3.
/// `object` is the host's again.
pub fn Delivery(comptime Buffer: type) type {
    return struct {
        group: GroupId,
        object: Buffer,
    };
}

/// `peer` may have closed since: `node_id` is the node it was.
pub const Penalty = struct {
    peer: GenerationPeerId,
    node_id: NodeId,
    reason: PenaltyReason,
};

/// No connected peer can serve `bits` of `group`.
pub const Unreachable = struct {
    group: GroupId,
    bits: Bitmap,
};

pub const Evidence = message.Evidence;

/// The groups whose indices are kept between the parts of one frame.
pub const max_frame_groups: usize = 4;

/// Indices of one group that a frame's WANTs named.
pub const FrameBits = struct {
    group: GroupId,
    bits: @import("bitmap.zig").FiniteBitmap,
};

/// What the WANTs of a frame's parts said so far: the chunks they probed,
/// and the chunks their sender claimed and asked for without a probe. The
/// node judges the second by the first only at the frame's last part: the
/// order of the parts tells nothing. `ambiguous`: more groups than are
/// kept, and nothing of the frame is held against its sender.
pub const FrameProbes = struct {
    probed: InlineVec(FrameBits, max_frame_groups) = .{},
    suspect: InlineVec(FrameBits, max_frame_groups) = .{},
    ambiguous: bool = false,

    pub const Which = enum { probed, suspect };

    fn list(self: *FrameProbes, which: Which) *InlineVec(FrameBits, max_frame_groups) {
        return if (which == .probed) &self.probed else &self.suspect;
    }

    fn entry(self: *FrameProbes, which: Which, group: *const GroupId) ?*FrameBits {
        const kept = self.list(which);
        for (kept.slice()) |*held| {
            if (held.group.eql(group)) return held;
        }
        kept.push(.{ .group = group.*, .bits = .empty }) catch {
            self.ambiguous = true;
            return null;
        };
        return &kept.slice()[kept.len - 1];
    }

    pub fn note(self: *FrameProbes, which: Which, group: *const GroupId, bits: *const @import("bitmap.zig").FiniteBitmap) void {
        const held = self.entry(which, group) orelse return;
        for (&held.bits.words, bits.words) |*word, more| word.* |= more;
    }

    pub fn noteIndex(self: *FrameProbes, which: Which, group: *const GroupId, index: u32) void {
        const held = self.entry(which, group) orelse return;
        _ = held.bits.setChecked(index);
    }

    pub fn has(self: *const FrameProbes, which: Which, group: *const GroupId, index: u32) bool {
        const kept = if (which == .probed) &self.probed else &self.suspect;
        for (kept.constSlice()) |*held| {
            if (held.group.eql(group) and held.bits.has(index)) return true;
        }
        return false;
    }
};

/// What `onFramePart` says of a frame's part, and is given back to it with
/// the frame's next part. `offered`: this part or an earlier one bore an
/// offer. `chunk_kept`: the node kept this part's chunk, whose buffer is
/// now the node's. `probes`: what the frame's WANTs probed and asked so
/// far; empty after the last part.
pub const FrameResult = struct {
    offered: bool = false,
    chunk_kept: bool = false,
    probes: FrameProbes = .{},
};

/// What `advance` did. `due`: timers are still due at the same `now`, the
/// budget having run out. `reclaiming`: tables are still being cleared of
/// what closed peers and ended groups left; another `advance` goes on.
/// `upkeep`: the heartbeat's upkeep is not done; another `advance` goes on.
/// `prompt`: work an arrival left waits still (`Node.promptDue`), and
/// `nextDeadline` is now.
pub const Advance = struct {
    fired: u32 = 0,
    due: bool = false,
    reclaiming: bool = false,
    upkeep: bool = false,
    prompt: bool = false,
};

test {
    _ = @import("host_test.zig");
}
