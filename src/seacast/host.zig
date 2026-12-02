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
//! in an `Unverified`, is lent: the first until the host's next call into
//! the node, the second until the job's `onDecoded` (a lease, see
//! `DecodeJob`), the last until its verdict; or, for a job the node
//! cancelled, until the host's `onCancelled` or the job's result,
//! whichever the host gives first. The chunk `nextToSend` lends is the
//! node's stored one: any later call may give its buffer back
//! (`popRelease`), so the writer copies it, or encodes it for the wire,
//! before it makes another call into the node, and keeps no handle of it
//! past that. Before `deinit` the host takes back every buffer the node
//! still holds with `Node.drainBuffer`.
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
//! Cancellation. A job the host has may cease to be awaited: its group
//! ended, was withdrawn or was dropped, or its connection closed. The node
//! then takes the job's id and its group's provisional place off its
//! record at once, and gives the job's token by `Node.popCancelled`;
//! `Advance.cancels` says that it has tokens to give. The job's place, its
//! buffers and, for a first proof, the charge of its sender's node, count
//! and bytes, stay the job's until the host says its worker reads the
//! job's buffers no more: a node whose jobs the host is slow to stop holds
//! its share of the places and no more, however often it connects again
//! (rule R10). The host says so in one of two ways, whichever comes first,
//! and needs no second: `Node.onCancelled` with the token `popCancelled`
//! gave, or the job's own result (`onValidated`, `onDecoded`), given as if
//! the job had not been cancelled. Such a result is answered as stale,
//! changes nothing of the protocol and transfers no buffer to the host: a
//! first proof's buffer comes back by `popRelease`, and a decode's lease
//! ends. What comes after the first of the two is a no-op: `onCancelled`
//! answers `false`, a result is stale, and a job whose result came before
//! `popCancelled` gave it is not given. `Node.cancelsOutstanding` counts
//! the jobs cancelled whose end the host has not said.
//!
//! Shutdown, in this order. Cancel: the host stops every worker that has a
//! job of the node's, cancelled by the node or not. Acknowledge: it answers
//! `onCancelled` for the tokens `popCancelled` gave. Drain: it takes every
//! buffer back with `Node.drainBuffer`, those lent with the jobs among
//! them, and makes no other call from the first on. Then `deinit`.
//!
//! Connections. `Node.connectPeer` gives a connection's handle
//! (`GenerationPeerId`): its peer id with the generation of the
//! connection. The host names a connection by its handle in every call it
//! makes about one: `onFrame`, `onFramePart`, `onChunkHead`, `nextToSend`,
//! `hasPending`, `onLeave`, `setLinkSlow`, `noteUnwanted`, `setWriting`,
//! `disconnectPeer`; and `nextWritablePeer`, `Unverified` and `Penalty`
//! name one so. A handle of a connection that closed names nothing, though
//! another connection has its peer id: a frame under it is dropped and its
//! chunk not kept, `nextToSend` has nothing to send, and the rest change
//! nothing. So an event the host queued for a connection and delivers
//! after it closed, or after its id was taken again, reaches no other.
//!
//! Installs and ends. `Node.onAuthorityInstalled`,
//! `Node.onGroupsAuthenticated` and `Node.endGroup` are taken at once
//! where the node has room, and else wait in a line of the node's that
//! `advance` takes up, the host doing nothing more (`Advance.installs`).
//! Only with that line full does a call answer `error.Full` and change
//! nothing: the host keeps what it called with and calls again when an
//! `advance` answers `refused`. The two installs of one block are made in
//! any order, and before or after the catalog's own answers change: a copy
//! the catalog still has wait waits on, and the next of the calls that
//! names its authority or its group takes it up.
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
//! claim as its id. With every share taken the node refuses new work.
//! A group has no open place before a chunk of it passes its proof: while
//! its first chunk is with the host (`Unverified`) it has a provisional
//! one, of which a node has its share too, so no group in which a chunk
//! was verified gives way to one in which none was.
//!
//! Writes. An entry `nextToSend` returns is committed: the window, the
//! promises and what the peer is taken to hold are already charged with
//! it. The binding writes it whole to a reliable, ordered stream, or calls
//! `disconnectPeer`: there is no way to say a write failed in part, and an
//! entry is never handed back. What a peer answers for an ask is counted
//! from here: the time an entry spends in an outbox of the binding's, or
//! in the transport's, is the peer's to answer in as far as the node can
//! tell, and comes off its promise. So the binding bounds the time an
//! entry spends between `nextToSend` and the wire well under the type's
//! `promise`, by the depth of its outbox or a deadline of its own, or
//! disconnects: an honest peer behind a slow outbox is parked for the
//! group and has a strike on its record otherwise
//! (`NodeConfig.unreliable_strikes`).
//!
//! Clock. Every entry point takes `now` and asserts it is no earlier than
//! the last call's (`Node.tick`). A host that calls from callbacks or more
//! than one task reads its monotonic clock when a call is dispatched to
//! the node, in the order the calls are made, not when the event that led
//! to it was queued.
//!
//! Time. The host calls `advance` when `nextDeadline` is due, and again
//! while its result says a pass goes on (`Advance`). `nextDeadline` is
//! the time of the call before while work an arrival left waits: such
//! work is done by `advance`, in steps, and never waits for a heartbeat.
//! A host that was held up, by its own event loop or a suspended process,
//! hands the node the frames that arrived meanwhile before it calls
//! `advance` with the time it now is: the timers of the promises those
//! frames answer are due at that time, and a peer whose answer waits
//! unread in the host is parked for it otherwise. A host that cannot hand
//! every such frame over before the call holds the timers at the time by
//! which it last had (`Node.advanceHeld`), for no longer than it can
//! afford the node's timers to be late.

const std = @import("std");
const assert = std.debug.assert;

const Bitmap = @import("bitmap.zig").Bitmap;
const collections = @import("collections.zig");
const InlineVec = collections.InlineVec;
const message = @import("message.zig");
const types = @import("types.zig");
const Authority = types.Authority;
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

/// What `codec.check` says of one copy of a chunk. `defer`: the copy names
/// an authority the host has not installed, and waits for it
/// (`Node.onAuthorityInstalled`). The node reads nothing of an authority:
/// it is told apart from another by its bytes.
pub const Check = union(enum) {
    accept,
    reject,
    @"defer": Authority,
};

/// When a group leaves its domain's live window. `none`: the type has no
/// window. `outside`: the group is not in it, and nothing of it is kept.
pub const Deadline = union(enum) {
    none,
    at: Timestamp,
    outside,

    pub fn end(self: Deadline) ?Timestamp {
        return switch (self) {
            .at => |time| time,
            .none, .outside => null,
        };
    }
};

/// The networking mechanics of the object types (`TypeCodec`). With `Chunk`
/// for `ChunkMsg(Buffer)`:
///
/// - `shape(*const Codec, *const Chunk) ?Shape`
/// - `check(*const Codec, *const Chunk) bool` or `Check`: level 1 but the
///   proof, of this copy. `Check.defer` names what the copy waits for.
/// - `checkProof(*Codec, *const Chunk) ValidationResult`: `pending` to have
///   it checked off the chunk path (`popUnverified`, `onValidated`).
/// - `headerId(*const Codec, *const Chunk) Bytes32`
/// - `context(*const Codec, *const Chunk) []const u8`
/// - optional `project(*const Codec, *const Chunk) Projected`
/// - optional `cross(*const Codec, *const GroupId, u32) Projected`
/// - optional `wireSize(*const Codec, *const Chunk, first_of_group: bool) usize`:
///   what a write of the chunk takes of the window, the bytes the binding
///   puts on the wire for it. Left out: `Chunk.wire_len`, which the host
///   gives with the chunk or later (`Node.setWireLen`), or the frame's
///   length where it gave none.
/// - optional `maxFrameLen(*const Codec, TypeId) ?usize`: the most a frame
///   of a chunk of the type takes in its buffer. What the node keeps free
///   for the answer to each ask it has out; without it, or null,
///   `chunk_bytes`.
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
    optionalMethod(Codec, "maxFrameLen", 2, "codec");
}

/// What a group belongs to, and whether that is authentic (`Domain`):
///
/// - `authenticate(*Domain, *const GroupId, header_id: *const Bytes32, context: []const u8) ValidationResult`:
///   `accept`, `reject`, `defer` (then `onGroupsAuthenticated`) or `ignore`.
///   `defer`: the node cannot tell yet, and the sender has answered what
///   it was asked. `ignore`: the chunk is of nothing the node takes part
///   in; nobody is blamed for it, and it answers nothing the node asked.
/// - `authenticable(*const Domain, *const GroupId) bool`
/// - optional `deadline(*const Domain, *const GroupId, context: []const u8) ?Timestamp`
///   or `Deadline`. Null is `Deadline.none`: a type whose groups have a
///   live window answers `Deadline`, and `outside` for one not in it.
/// - optional `sampleScope(*const Domain, *const GroupId) GroupId`
/// - optional `shapeByGroup(*const Domain, *const GroupId) ?Shape`
///
/// What the node takes for granted of a domain whose groups a block
/// commits (seacast-lite.md 4.2). The node asks `authenticate` once a
/// group; of every copy it asks `codec.check`, which decides by the root
/// the copy names:
///
/// 1. `authenticate` accepts a group only if its key is the one it
///    recomputes from a descriptor that a block installed at the group's
///    slot commits. `header_id` and `context` tell it where to look; it
///    takes no key, and no part of one, from the chunk's header.
/// 2. `codec.check` answers of the copy. One that names a root not
///    installed is `defer` on that root, the copy's authority: it is kept
///    waiting, not stored, forwarded or acknowledged, whatever is known of
///    its group, until the host says the root is installed
///    (`Node.onAuthorityInstalled`) or its time is up. One that names an
///    installed root that does not commit the group at its slot is
///    `reject`. The node asks again when a proof checked off the chunk
///    path comes back, and acts on that answer.
/// 3. An `accept` holds for as long as the node keeps the group's record:
///    a host whose block leaves the chain calls `endGroup` for the groups
///    that block alone committed. From that call on no job handed out for
///    the group is acted on, whether or not the node had room to clear
///    the group away (`Node.endGroup`).
/// 4. `codec.check` and `codec.checkProof` bind every frame to the group's
///    key: a frame that passes both is a chunk of the object the key
///    commits to, whatever else its header says.
/// 5. `deadline` depends on the group's slot and nothing else of the
///    chunk: every chunk of a group gives the same one. A slot outside the
///    live window is `Deadline.outside`, whether or not its block is
///    installed, and nothing of the group is kept.
///
/// A type whose `check` answers `bool`, or never `defer`, is decided by
/// the group alone, as its domain tells of it.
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
///   types, is at most `max_relation_keys`: asserted when a peer connects
///   and at every upkeep.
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

        pub fn check(catalog: CatalogType, chunk: *const Chunk) Check {
            if (!joined(catalog, chunk.group.type_id)) return .reject;
            const told = catalog.codec.check(chunk);
            if (@TypeOf(told) == Check) return told;
            return if (told) .accept else .reject;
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
                return if (chunk.wire_len > 0) chunk.wire_len else bufferLen(Buffer, &chunk.frame);
            }
            return catalog.codec.wireSize(chunk, first_of_group);
        }

        pub fn maxFrameLen(catalog: CatalogType, t: TypeId) ?usize {
            if (!@hasDecl(Codec, "maxFrameLen") or !joined(catalog, t)) return null;
            return catalog.codec.maxFrameLen(t);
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

        pub fn deadline(catalog: CatalogType, group: *const GroupId, group_context: []const u8) Deadline {
            if (!@hasDecl(Domain, "deadline") or !joined(catalog, group.type_id)) return .none;
            const told = catalog.domain.deadline(group, group_context);
            if (@TypeOf(told) == Deadline) return told;
            return if (told) |end| .{ .at = end } else .none;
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

/// Level 2 of a group is due. `chunks` are those held, in index order. The
/// slice is of the host's own memory, which it gave `popDecodeJob` to fill:
/// nothing the node does changes it. The buffers its chunks name are leased
/// to the host until it answers `onDecoded` with `token`, whatever other
/// calls it makes meanwhile and whatever becomes of the group: the node
/// gives none of them back before (`popRelease`). So the host answers
/// every job it popped, once, also one whose group it knows has ended. The
/// lease of a job the node cancelled (`Node.popCancelled`) ends when the
/// host says its worker has stopped: by `Node.onCancelled`, or by the
/// job's result, which is stale and says as much; whichever comes first.
///
/// A result is taken once, for the job its token names. One that comes
/// again, or for a group that ended or was decoded since, or under a
/// token of another node, is stale: it is answered `taken == false`,
/// changes nothing and transfers no buffer, neither the object's nor a
/// rebuilt chunk's, whatever an earlier result under the token
/// transferred. `error.Full` takes nothing either, keeps the lease, and
/// the same token is given again; so does `error.Malformed`, for a result
/// no decode of the job gives.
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
/// A job the node cancelled (`Node.popCancelled`) is answered as `stale`
/// too, and that verdict ends it as `Node.onCancelled` does, whichever the
/// host gives first: its buffer is lent until then, and comes back by
/// `popRelease`.
pub fn Unverified(comptime Buffer: type) type {
    return struct {
        job: JobToken,
        peer: GenerationPeerId,
        token: GroupToken,
        chunk: message.ChunkMsg(Buffer),
    };
}

/// An object rebuilt and checked at level 2, for the application's level 3.
/// `object` is the host's again. `token`: the node, the group and the
/// record the object was rebuilt under. A level 3 that fails is told with
/// it (`Node.dropDelivered`), once: it is not held against a later record
/// of the group's id, nor against a group of another node, and a second
/// verdict under it changes nothing. An object whose group ended before
/// the host popped it is not delivered.
pub fn Delivery(comptime Buffer: type) type {
    return struct {
        token: types.DeliveryToken,
        object: Buffer,
    };
}

/// A job the host has that the node awaits no more (`Node.popCancelled`):
/// the token the job was handed out with. The host gives it back to
/// `Node.onCancelled` when the job's worker has stopped, unless the job's
/// result said so first.
pub const Cancelled = union(enum) {
    verify: JobToken,
    decode: DecodeToken,
};

/// What `popUnverified` has. `again`: the call disposed of its bound of
/// stale jobs and more wait, the host calls again. `empty`: none waits.
pub fn UnverifiedPop(comptime Buffer: type) type {
    return union(enum) {
        job: Unverified(Buffer),
        again,
        empty,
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

/// Indices of one group that a frame's WANTs named. `inconclusive`: of the
/// asks held against the sender, the group's probes were more than are
/// kept, and nothing of the group is held against it.
pub const FrameBits = struct {
    group: GroupId,
    bits: @import("bitmap.zig").FiniteBitmap,
    inconclusive: bool = false,
};

/// What the WANTs of a frame's parts said so far: the chunks they probed
/// with a probe the claim's exemption was open to, the chunks their sender
/// claimed and asked for without one, and the chunks answered. The node
/// judges the second by the first only at the frame's last part: the order
/// of the parts tells nothing. Each is kept for `max_frame_groups` groups.
/// Of a group past them nothing is kept, and so nothing is held against
/// the sender for that group alone: an ask of it is not recorded, and a
/// probe of it that is not recorded strikes out what was asked of it. An
/// answer that could not be recorded, in a part that is not the frame's
/// last, is not given: a later part could ask for it again, and it would
/// be given and counted twice (rule R11). `more`: the node's, whether the
/// frame has parts after the one at hand.
pub const FrameProbes = struct {
    probed: InlineVec(FrameBits, max_frame_groups) = .{},
    suspect: InlineVec(FrameBits, max_frame_groups) = .{},
    answered: InlineVec(FrameBits, max_frame_groups) = .{},
    more: bool = false,

    pub const Which = enum { probed, suspect, answered };

    fn list(self: *FrameProbes, which: Which) *InlineVec(FrameBits, max_frame_groups) {
        return switch (which) {
            .probed => &self.probed,
            .suspect => &self.suspect,
            .answered => &self.answered,
        };
    }

    fn find(self: *const FrameProbes, which: Which, group: *const GroupId) ?*const FrameBits {
        const kept = switch (which) {
            .probed => &self.probed,
            .suspect => &self.suspect,
            .answered => &self.answered,
        };
        for (kept.constSlice()) |*held| {
            if (held.group.eql(group)) return held;
        }
        return null;
    }

    fn entry(self: *FrameProbes, which: Which, group: *const GroupId) ?*FrameBits {
        const kept = self.list(which);
        for (kept.slice()) |*held| {
            if (held.group.eql(group)) return held;
        }
        kept.push(.{ .group = group.*, .bits = .empty }) catch return null;
        return &kept.slice()[kept.len - 1];
    }

    pub fn noteIndex(self: *FrameProbes, which: Which, group: *const GroupId, index: u32) void {
        if (self.entry(which, group)) |held| {
            _ = held.bits.setChecked(index);
            return;
        }
        if (which != .probed) return;
        if (self.entry(.suspect, group)) |asked| asked.inconclusive = true;
    }

    pub fn has(self: *const FrameProbes, which: Which, group: *const GroupId, index: u32) bool {
        const held = self.find(which, group) orelse return false;
        return held.bits.has(index);
    }

    /// Whether `group` has an entry, with or without indices.
    pub fn keeps(self: *const FrameProbes, which: Which, group: *const GroupId) bool {
        return self.find(which, group) != null;
    }

    /// The groups an entry can still be made for.
    pub fn free(self: *const FrameProbes, which: Which) usize {
        return switch (which) {
            .probed => max_frame_groups - self.probed.len,
            .suspect => max_frame_groups - self.suspect.len,
            .answered => max_frame_groups - self.answered.len,
        };
    }

    /// Whether any index of `group` is kept.
    pub fn any(self: *const FrameProbes, which: Which, group: *const GroupId) bool {
        const held = self.find(which, group) orelse return false;
        return !held.bits.isEmpty();
    }

    pub fn isEmpty(self: *const FrameProbes) bool {
        return self.probed.isEmpty() and self.suspect.isEmpty() and self.answered.isEmpty();
    }
};

/// What `onFramePart` says of a frame's part, and is given back to it with
/// the frame's next part. `offered`: this part or an earlier one bore an
/// offer. `chunk_kept`: the node kept this part's chunk, whose buffer is
/// now the node's. `probes`: what the frame's WANTs probed, asked and were
/// answered so far; empty after the last part.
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
/// `nextDeadline` is now. `cancels`: jobs the host has are to be stopped,
/// and `Node.popCancelled` gives them. `installs`: what the host handed
/// over and the node had no room for waits still in the node's line
/// (`Node.onAuthorityInstalled`, `Node.onGroupsAuthenticated`,
/// `Node.endGroup`); another `advance` goes on. `refused`: one of those
/// calls answered `error.Full`, that line being full, and it has room now:
/// the host makes the call again. Said once for the calls refused before.
pub const Advance = struct {
    fired: u32 = 0,
    due: bool = false,
    reclaiming: bool = false,
    upkeep: bool = false,
    prompt: bool = false,
    cancels: bool = false,
    installs: bool = false,
    refused: bool = false,
};

test {
    _ = @import("host_test.zig");
}
