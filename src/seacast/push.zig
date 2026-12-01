//! Push: forwarding, holdings and publishing (seacast.md 4.2, 4.7, 4.9;
//! seacast-lite.md 5).

const std = @import("std");
const assert = std.debug.assert;

const Bitmap = @import("bitmap.zig").Bitmap;
const Error = @import("collections.zig").Error;
const Have = @import("message.zig").Have;
const PeerSet = @import("state.zig").PeerSet;
const types = @import("types.zig");
const Colour = types.Colour;
const FamilyId = types.FamilyId;
const GroupId = types.GroupId;
const GroupIndex = types.GroupIndex;
const PeerId = types.PeerId;
const Shape = types.Shape;
const Timestamp = types.Timestamp;
const TypeId = types.TypeId;

/// The node's part of push. `Self` is a `Node`.
pub fn Methods(comptime Self: type) type {
    return struct {
        const Catalog = Self.Catalog;
        const Chunk = Self.Chunk;

        /// Whether `peer` is projected to reach `K` of `group` without
        /// further unsolicited pushes (seacast.md 4.9 `projected(p, g)`).
        pub fn projected(self: *const Self, peer: PeerId, group: *const GroupId) bool {
            const record = self.groups.get(group) orelse return false;
            const shape = record.hdr orelse return false;
            if (shape.k == shape.n) return false;
            const has = self.pairs.hasBits(.{ peer, group.* });
            if (has.isUnbounded()) return true;
            const sent = self.pairs.sentTo(.{ peer, group.* }) orelse Bitmap.empty;
            const unconfirmed = sent.andNot(&has);
            assert(!unconfirmed.isUnbounded());
            return @as(u64, has.popcount()) + @as(u64, self.config.fan_in) * unconfirmed.popcount() >= shape.k;
        }

        /// Whom a source pushes below `STRIPE_UPLINK`, and offers to: the
        /// relation, or with none in the family for the colour, the links
        /// (seacast.md 4.7 `source_pool`).
        pub fn sourcePool(self: *const Self, t: TypeId, fam: FamilyId, colour: Colour) PeerSet {
            const relation = self.outPushees(t, fam, colour);
            return if (self.countOf(relation) == 0) self.links(t) else relation;
        }

        /// Marks `bits` of `group` as owed to `peer` for the next write
        /// (`owe(p, g, bits)`). `error.Full`: past the peer's share.
        pub fn owe(self: *Self, peer: PeerId, group: GroupId, bits: Bitmap) Error!void {
            return self.sends.owe(peer, group, bits, self.singleChunk(&group));
        }

        /// The peers that may push `group`'s family to us (seacast.md 4.2
        /// `suppression_scope`).
        pub fn suppressionScope(self: *const Self, group: *const GroupId, catalog: Catalog) PeerSet {
            // stage: unimplemented
            _ = .{ self, catalog };
            return .{ .links = group.type_id };
        }

        /// Sends a holding of `group` on the urgent lane (`send_have(p,
        /// g)`).
        pub fn sendHave(self: *Self, peer: PeerId, group: GroupId, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, peer, group, now, catalog };
        }

        /// The holding of `bits` of `group` as it is sent (`holding_of`).
        pub fn holdingOf(self: *const Self, group: GroupId, bits: Bitmap, catalog: Catalog) Have {
            // stage: unimplemented
            _ = .{ self, bits, catalog };
            return .initHolding(group, .empty, false, false);
        }

        /// What this node holds of `group` (`have_bits`).
        pub fn haveBits(self: *const Self, group: *const GroupId) Bitmap {
            // stage: unimplemented
            _ = .{ self, group };
            return .empty;
        }

        /// Forwards a chunk kept at `axes` (seacast.md 4.2 `forward`).
        /// `from_peer`: who sent it, if a peer did.
        pub fn forward(
            self: *Self,
            chunk: *const Chunk,
            from_peer: ?PeerId,
            axes: []const GroupIndex,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            // stage: unimplemented
            _ = .{ self, chunk, from_peer, axes, now, catalog };
        }

        /// Whether the guard against a push of `group` to `peer` holds
        /// (seacast-lite.md 5.3 `guard_fails`).
        pub fn guardFails(self: *const Self, peer: PeerId, group: *const GroupId, now: Timestamp) bool {
            // stage: unimplemented
            _ = .{ self, peer, group, now };
            return false;
        }

        /// Records a push of `(group, index)` to `peer` (`note_push`).
        pub fn notePush(
            self: *Self,
            peer: PeerId,
            group: GroupId,
            index: u32,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            // stage: unimplemented
            _ = .{ self, peer, group, index, now, catalog };
        }

        /// Offers `bits` of `group` to `peer` (`announce`).
        pub fn announce(
            self: *Self,
            peer: PeerId,
            group: GroupId,
            bits: Bitmap,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            // stage: unimplemented
            _ = .{ self, peer, group, bits, now, catalog };
        }

        /// Offers `(group, index)` beyond the relation, as the type's
        /// `announce_extra` says (`announce_extra`).
        pub fn announceExtra(self: *Self, group: GroupId, index: u32, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, group, index, now, catalog };
        }

        /// Takes back a push of `(group, index)` to `peer` that was not
        /// written, and offers it (seacast.md 4.9 `unpush`).
        pub fn unpush(self: *Self, peer: PeerId, group: GroupId, index: u32, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, peer, group, index, now, catalog };
        }

        /// Whom a source's chunk may go to (seacast.md 4.7
        /// `candidates_for_source`).
        pub fn sourceSet(self: *const Self, chunk: *const Chunk, catalog: Catalog) PeerSet {
            // stage: unimplemented
            _ = .{ self, catalog };
            return .{ .links = chunk.group.type_id };
        }

        /// Publishes a group as its source (seacast.md 4.7 `publish`).
        /// `error.Full`, with nothing kept, if the group or its chunks have
        /// no room. Otherwise the node keeps the buffer of every shard.
        pub fn publish(
            self: *Self,
            group: GroupId,
            shape: Shape,
            shards: []const Chunk,
            now: Timestamp,
            catalog: Catalog,
        ) Error!void {
            // stage: unimplemented
            _ = .{ self, group, shape, shards, now, catalog };
            return error.Full;
        }

        /// As a source that offers at the write: a chunk of ours was
        /// written (`origin_written`).
        pub fn originWritten(self: *Self, group: GroupId, index: u32, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, group, index, now, catalog };
        }

        /// As a source: a chunk of ours was acknowledged, by a holding or
        /// by `WINDOW_TIMEOUT` (seacast.md 4.7 `origin_acked`).
        pub fn originAcked(self: *Self, group: GroupId, index: u32, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, group, index, now, catalog };
        }
    };
}
