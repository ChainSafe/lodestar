//! Links and push relations (seacast.md 1.3, 4.1).

const std = @import("std");
const assert = std.debug.assert;

const Bitmap = @import("bitmap.zig").Bitmap;
const collections = @import("collections.zig");
const message = @import("message.zig");
const Graft = message.Graft;
const Join = message.Join;
const Prune = message.Prune;
const state = @import("state.zig");
const PeerSet = state.PeerSet;
const types = @import("types.zig");
const Colour = types.Colour;
const FamilyId = types.FamilyId;
const GroupId = types.GroupId;
const PeerId = types.PeerId;
const Timestamp = types.Timestamp;
const TypeId = types.TypeId;

/// The peers of a `PeerSet`, in peer id order, read a word at a time: a
/// change made to the set meanwhile counts for the words not yet read.
pub fn SetIterator(comptime Self: type) type {
    return struct {
        node: *const Self,
        set: PeerSet,
        w: usize = 0,
        bits: ?collections.WordBits = null,

        pub fn next(it: *@This()) ?PeerId {
            const width = it.node.linked.width();
            while (true) {
                if (it.bits) |*bits| {
                    if (bits.next()) |peer| return peer;
                    it.w += 1;
                }
                if (it.w >= width) return null;
                it.bits = collections.wordBits(it.w, it.node.setWord(it.set, it.w));
            }
        }
    };
}

/// The node's part of links and relations. `Self` is a `Node`.
pub fn Methods(comptime Self: type) type {
    return struct {
        const Catalog = Self.Catalog;

        /// The peers that have completed a JOIN both ways for `t`
        /// (`links(T)`).
        pub fn links(_: *const Self, t: TypeId) PeerSet {
            return .{ .links = t };
        }

        /// The peers that push us `colour` of a type and family
        /// (`in_pushers(T, fam, c)`).
        pub fn inPushers(_: *const Self, t: TypeId, fam: FamilyId, colour: Colour) PeerSet {
            return .{ .in = .{ t, fam, colour } };
        }

        /// The peers we push `colour` of a type and family
        /// (`out_pushees(T, fam, c)`).
        pub fn outPushees(_: *const Self, t: TypeId, fam: FamilyId, colour: Colour) PeerSet {
            return .{ .out = .{ t, fam, colour } };
        }

        /// Word `w` of `set`. Of the peers connected: one that closed is in
        /// no set, though the tables still hold it.
        pub fn setWord(self: *const Self, set: PeerSet, w: usize) u64 {
            assert(w < self.linked.width());
            return self.slots.live_words[w] & switch (set) {
                .links => |t| self.linked.word(t, w),
                .in => |of| self.push_in.word(of, w),
                .out => |of| self.push_out.word(of, w),
                .one_way => |of| self.push_in.word(of, w) ^ self.push_out.word(of, w),
                .scope => |of| self.linked.word(of[0], w) & self.push_in.familyWord(of[0], of[1], of[2], w),
                .unrelated => |of| self.linked.word(of[0], w) &
                    ~(self.push_in.familyWord(of[0], of[1], of[2], w) |
                        self.push_out.familyWord(of[0], of[1], of[2], w)),
                .standing => |chunk| self.standing.word(chunk, w),
                .claims => |group| self.claims.word(group, w),
                .probe_waiting => |chunk| self.probe_waiting.word(chunk, w),
            };
        }

        pub fn peersOf(self: *const Self, set: PeerSet) SetIterator(Self) {
            return .{ .node = self, .set = set };
        }

        pub fn countOf(self: *const Self, set: PeerSet) usize {
            var total: usize = 0;
            for (0..self.linked.width()) |w| total += @popCount(self.setWord(set, w));
            return total;
        }

        pub fn inSet(self: *const Self, set: PeerSet, peer: PeerId) bool {
            const w: usize = @intCast(peer / 64);
            if (w >= self.linked.width()) return false;
            return self.setWord(set, w) & (@as(u64, 1) << @intCast(peer % 64)) != 0;
        }

        pub fn isLinked(self: *const Self, peer: PeerId, t: TypeId) bool {
            return self.inSet(.{ .links = t }, peer);
        }

        /// Whether `peer` is in any push relation, either way.
        pub fn isRelated(self: *const Self, peer: PeerId) bool {
            return self.push_in.related(peer) or self.push_out.related(peer);
        }

        /// A peer's JOIN for a type (seacast.md 4.1 `on_join`).
        pub fn onJoin(self: *Self, peer: PeerId, join: Join, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, peer, join, now, catalog };
        }

        /// What `peer` wants of `group` (`interest_of_peer`).
        pub fn interestOfPeer(self: *const Self, peer: PeerId, group: *const GroupId, catalog: Catalog) Bitmap {
            // stage: unimplemented
            _ = .{ self, peer, group, catalog };
            return .empty;
        }

        /// What `peer` wants of `group` that this node may send it
        /// (`wants_from_me`).
        pub fn wantsFromMe(self: *const Self, peer: PeerId, group: *const GroupId, catalog: Catalog) Bitmap {
            // stage: unimplemented
            _ = .{ self, peer, group, catalog };
            return .empty;
        }

        /// Keeps the relations of type `t` within their bounds (seacast.md
        /// 4.1 `maintain_relations`). `t` is a type the node has joined.
        pub fn maintainRelations(self: *Self, t: TypeId, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, t, now, catalog };
        }

        /// A peer's GRAFT, on a link that has joined its type (seacast.md
        /// 4.1 `on_graft`).
        pub fn onGraft(self: *Self, peer: PeerId, graft: Graft, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, peer, graft, now, catalog };
        }

        /// A peer's PRUNE, on a link that has joined its type (seacast.md
        /// 4.1 `on_prune`).
        pub fn onPrune(self: *Self, peer: PeerId, prune: Prune, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, peer, prune, now, catalog };
        }

        /// The host added a relation of a type whose relations are its own
        /// (`host_relations`). Returns whether it was taken.
        pub fn relationAdded(
            self: *Self,
            peer: PeerId,
            t: TypeId,
            fam: FamilyId,
            colour: Colour,
            now: Timestamp,
            catalog: Catalog,
        ) bool {
            // stage: unimplemented
            _ = .{ self, peer, t, fam, colour, now, catalog };
            return false;
        }

        /// The host removed a relation of a type whose relations are its own.
        pub fn relationRemoved(self: *Self, peer: PeerId, t: TypeId, fam: FamilyId, colour: Colour) void {
            // stage: unimplemented
            _ = .{ self, peer, t, fam, colour };
        }

        /// A relation began: what this node holds of the family's groups is
        /// told to the peer (`on_relation_join`).
        pub fn onRelationJoin(
            self: *Self,
            peer: PeerId,
            t: TypeId,
            fam: FamilyId,
            colour: Colour,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            // stage: unimplemented
            _ = .{ self, peer, t, fam, colour, now, catalog };
        }

        /// Reports each family of `t` in which this node has fewer links
        /// than a floor asks for, with the number missing (seacast.md 4.1
        /// `keep_floor`, 1.3). The node opens no link: the host does.
        pub fn linkDeficits(
            self: *const Self,
            t: TypeId,
            catalog: Catalog,
            context: anytype,
            comptime report: fn (@TypeOf(context), FamilyId, usize) void,
        ) void {
            // stage: unimplemented
            _ = .{ self, t, catalog, context, report };
        }
    };
}
