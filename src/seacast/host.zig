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
//! `Evidence`, or from `popRelease`. A buffer in what `nextToSend` returns,
//! or in a `DecodeJob`, is lent until the host's next call into the node.
//!
//! Chunk identity (rule R6). `ChunkMsg.cached_id` is computed by the
//! binding from the bytes of the frame, never copied from what a peer
//! says, and begins with the chunk's group.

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
const GroupToken = types.GroupToken;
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
/// `onDecoded` with `token`, once.
pub fn DecodeJob(comptime Buffer: type) type {
    return struct {
        token: GroupToken,
        shape: Shape,
        chunks: []const message.ChunkMsg(Buffer),
    };
}

/// A chunk whose proof the host checks off the chunk path. The verdict goes
/// to `onValidated` with `peer` and `token`, once.
pub fn Unverified(comptime Buffer: type) type {
    return struct {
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

/// What `onFramePart` says of a frame's part. `offered`: this part or an
/// earlier one bore an offer; passed to the next part. `chunk_kept`: the
/// node kept the part's chunk, whose buffer is now the node's.
pub const FrameResult = struct {
    offered: bool = false,
    chunk_kept: bool = false,
};

/// What `advance` did. `due`: timers are still due at the same `now`, the
/// budget having run out. `reclaiming`: tables are still being cleared of
/// what closed peers and ended groups left; another `advance` goes on.
/// `upkeep`: the heartbeat's upkeep is not done; another `advance` goes on.
pub const Advance = struct {
    fired: u32 = 0,
    due: bool = false,
    reclaiming: bool = false,
    upkeep: bool = false,
};

test {
    _ = @import("host_test.zig");
}
