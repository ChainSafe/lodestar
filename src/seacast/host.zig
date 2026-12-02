//! What the node asks of its host and what it hands back (rules R3, R4).
//!
//! Catalog: three pointers, `codec`, `domain`, `policy`, to host types with the methods listed
//! below. Every method is synchronous, bounded, and calls nothing of the node.
//!
//! Buffers: a `Buffer` is a handle the node copies and never reads; no two buffers share a
//! handle. The host owns a buffer until the node says it kept it. A kept buffer comes back
//! exactly once: in a `Delivery`, an `Evidence`, from `popRelease`, or by `onValidated`
//! answering `returned`. A buffer in a `nextToSend` entry is lent until the host's next call
//! into the node (copy or encode it first); in a `DecodeJob`, until `onDecoded`; in an
//! `Unverified`, until its verdict. The node keeps one buffer a chunk id, the first.
//!
//! Jobs (rule R5): a result is taken once, for the token the job was handed out with. Any
//! other is stale: it changes nothing and moves no buffer. A job the node cancelled
//! (`popCancelled`) keeps its place, its buffers and its sender's charge until the host says
//! its worker stopped, by `onCancelled` or by the job's own result, whichever comes first.
//!
//! Shutdown: stop every worker, answer `onCancelled` for the tokens given, take every buffer
//! back with `drainBuffer`, then `deinit`.
//!
//! Connections: `connectPeer` gives a handle, which names the connection in every later call.
//! A handle of a closed connection names nothing, whatever connection has its peer id now.
//!
//! Installs and ends: `onAuthorityInstalled`, `onGroupsAuthenticated` and `endGroup` wait in
//! the node's own line when there is no room. `error.Full`: that line is full; the host calls
//! again when an `advance` answers `refused`.
//!
//! Identity: `ChunkMsg.cached_id` is computed by the binding from the frame's bytes, never
//! copied from a peer (rule R6). `policy.nodeId` says whose a connection is; the host bounds
//! how many node ids there are (rule R10).
//!
//! Writes: an entry `nextToSend` returns is committed. The binding writes it whole to a
//! reliable, ordered stream or calls `disconnectPeer`. The time an entry waits in the
//! binding's outbox counts against the peer's promise, so the binding bounds it well under the
//! type's `promise`.
//!
//! Time: every entry point takes `now`, which never goes back; the host reads its clock when
//! it makes the call. It calls `advance` when `nextDeadline` is due and again while the result
//! says work goes on. Frames that arrived are handed over before `advance`, or the timers are
//! held at the time by which they were (`advanceHeld`).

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

/// The length of a buffer: a slice of bytes, or a type with
/// `len(*const Buffer) usize`.
pub fn bufferLen(comptime Buffer: type, buffer: *const Buffer) usize {
    return switch (@typeInfo(Buffer)) {
        .pointer => buffer.len,
        else => buffer.len(),
    };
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

// Codec, with `Chunk` for `ChunkMsg(Buffer)`. Level 2 is the host's: it runs on a `DecodeJob`.
//
// - `shape(*const Codec, *const Chunk) ?Shape`
// - `check(*const Codec, *const Chunk) Check`: level 1 but the proof, of this copy.
// - `checkProof(*Codec, *const Chunk) ValidationResult`: `pending` to have it checked off the
//   chunk path (`popUnverified`, `onValidated`).
// - `headerId(*const Codec, *const Chunk) Bytes32`
// - `context(*const Codec, *const Chunk) []const u8`
// - optional `project(*const Codec, *const Chunk) Projected`
// - optional `cross(*const Codec, *const GroupId, u32) Projected`
// - optional `wireSize(*const Codec, *const Chunk, first_of_group: bool) usize`: what a write
//   of the chunk takes of the window. Left out: `Chunk.wire_len`, or the frame's length.
// - optional `maxFrameLen(*const Codec, TypeId) ?usize`: what the node keeps free for the
//   answer to each ask. Left out or null: `chunk_bytes`.
//
// Domain:
//
// - `authenticate(*Domain, *const GroupId, header_id: *const Bytes32, context: []const u8) ValidationResult`:
//   `defer`: cannot tell yet (then `onGroupsAuthenticated`). `ignore`: nothing the node takes
//   part in; nobody is blamed.
// - `authenticable(*const Domain, *const GroupId) bool`
// - optional `deadline(*const Domain, *const GroupId, context: []const u8) Deadline`
// - optional `sampleScope(*const Domain, *const GroupId) GroupId`
// - optional `shapeByGroup(*const Domain, *const GroupId) ?Shape`
//
// What the node relies on where a block commits a type's groups (seacast-lite.md 4.2):
//
// 1. `authenticate` accepts a group only if it recomputes the group's key from what an
//    installed block commits. It takes no part of the key from the chunk's header.
// 2. `check` answers `defer` on a root not installed, and `reject` for an installed root that
//    does not commit the group. The node asks it of every copy, and again after a proof
//    checked off the chunk path.
// 3. An `accept` holds while the node keeps the group's record: the host calls `endGroup`
//    when the last block that commits a group leaves the chain.
// 4. `check` and `checkProof` together bind a frame to the group's key.
// 5. `deadline` depends on the group's slot alone.
//
// Policy:
//
// - `joinedTypes(*const Policy) []const TypeId`: at most `max_joined_types`.
// - `params(*const Policy, TypeId) *const TypeParams`: asked of joined types only.
// - `ourJoin(*const Policy, TypeId) Join`: asked of joined types only.
// - `tiebreak(*const Policy, *const ChunkId, PeerId) u64`
// - `nodeId(*const Policy, PeerId) NodeId`
// - optional `family(*const Policy, *const GroupId) FamilyId`
// - optional `families(*const Policy, TypeId) Families`: their number times the type's `M`,
//   over the joined types, is at most `max_relation_keys` (asserted).
// - optional `derivedInterest(*const Policy, *const GroupId, ?Shape, PeerId, *const NodeId, *const Join) Bitmap`
// - optional `ownInterest(*const Policy, *const GroupId) Bitmap`
// - optional `familiesWithDuty(*const Policy, TypeId) Families`
// - optional `wantsFamily(*const Policy, TypeId, FamilyId) bool`
// - optional `holdsFamily(*const Policy, TypeId, FamilyId, PeerId, *const NodeId, *const Join) bool`
// - optional `highCustody(*const Policy, TypeId, *const Join) bool`
// - optional `linkFloors(*const Policy, TypeId) LinkFloors`
// - optional `dutyFor(*const Policy, *const GroupId) Duty`
// - optional `decodeAtK(*const Policy, *const GroupId) bool`
// - optional `decodeLater(*Policy, *const GroupId, draw: u64) ?Duration`
// - optional `repairTo(*const Policy, *const GroupId) ?RepairPeers`: null is the default set.

fn PartOf(comptime CatalogType: type, comptime name: []const u8) type {
    return @typeInfo(@FieldType(CatalogType, name)).pointer.child;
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

/// `chunks`: those held, in index order, in the host's own memory (`popDecodeJob`). Their
/// buffers are leased until the host answers `onDecoded` with `token`, so it answers every
/// job it popped, once. A stale result is answered `taken == false`. `error.Full` and
/// `error.Malformed` take nothing and keep the lease: the same token is given again.
pub fn DecodeJob(comptime Buffer: type) type {
    return struct {
        token: DecodeToken,
        shape: Shape,
        chunks: []const message.ChunkMsg(Buffer),
    };
}

/// A chunk whose proof the host checks off the chunk path. `chunk` is lent until the verdict
/// goes to `onValidated` with `job`, whose answer says whose the buffer is then
/// (`types.Validated`).
pub fn Unverified(comptime Buffer: type) type {
    return struct {
        job: JobToken,
        peer: GenerationPeerId,
        token: GroupToken,
        chunk: message.ChunkMsg(Buffer),
    };
}

/// An object rebuilt and checked at level 2. `object` is the host's again. A level 3 that
/// fails is told with `token` (`Node.dropDelivered`), once.
pub fn Delivery(comptime Buffer: type) type {
    return struct {
        token: types.DeliveryToken,
        object: Buffer,
    };
}

pub const Cancelled = union(enum) {
    verify: JobToken,
    decode: DecodeToken,
};

/// `again`: the call disposed of its bound of stale jobs and more wait.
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

/// `inconclusive`: the group's probes were more than are kept, and nothing of the group is
/// held against the sender.
pub const FrameBits = struct {
    group: GroupId,
    bits: @import("bitmap.zig").FiniteBitmap,
    inconclusive: bool = false,
};

/// What the WANTs of a frame's parts said so far: chunks probed, chunks their sender claimed
/// and asked for without a probe, and chunks answered. The second is judged by the first only
/// at the frame's last part: the order of the parts tells nothing. Of a group past
/// `max_frame_groups` nothing is kept and so nothing is held against the sender. An answer
/// that could not be recorded in a part that is not the last is not given: a later part could
/// ask for it again (rule R11).
pub const FrameProbes = struct {
    probed: Kept = .{},
    suspect: Kept = .{},
    answered: Kept = .{},
    /// The node's: the frame has parts after the one at hand.
    more: bool = false,

    const Kept = InlineVec(FrameBits, max_frame_groups);
    pub const Which = enum { probed, suspect, answered };

    fn list(self: *FrameProbes, which: Which) *Kept {
        return switch (which) {
            .probed => &self.probed,
            .suspect => &self.suspect,
            .answered => &self.answered,
        };
    }

    fn find(self: *const FrameProbes, which: Which, group: *const GroupId) ?*const FrameBits {
        for (@constCast(self).list(which).constSlice()) |*held| {
            if (held.group.eql(group)) return held;
        }
        return null;
    }

    fn entry(self: *FrameProbes, which: Which, group: *const GroupId) ?*FrameBits {
        if (self.find(which, group)) |held| return @constCast(held);
        const kept = self.list(which);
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

    pub fn keeps(self: *const FrameProbes, which: Which, group: *const GroupId) bool {
        return self.find(which, group) != null;
    }

    pub fn free(self: *const FrameProbes, which: Which) usize {
        return max_frame_groups - @constCast(self).list(which).len;
    }

    pub fn any(self: *const FrameProbes, which: Which, group: *const GroupId) bool {
        const held = self.find(which, group) orelse return false;
        return !held.bits.isEmpty();
    }

    pub fn isEmpty(self: *const FrameProbes) bool {
        return self.probed.isEmpty() and self.suspect.isEmpty() and self.answered.isEmpty();
    }
};

/// What `onFramePart` says of a frame's part, given back to it with the next part.
/// `offered`: this part or an earlier one bore an offer. `chunk_kept`: this part's chunk
/// buffer is now the node's. `probes` is empty after the last part.
pub const FrameResult = struct {
    offered: bool = false,
    chunk_kept: bool = false,
    probes: FrameProbes = .{},
};

/// What `advance` did. Another `advance` goes on while `due` (timers still due, the budget
/// having run out), `reclaiming`, `upkeep`, `prompt` or `installs`. `cancels`:
/// `popCancelled` has jobs to stop. `refused`: a call that answered `error.Full` has room
/// now and is made again; said once.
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
