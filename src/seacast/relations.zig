//! Links and push relations (seacast.md 1.3, 4.1).
//!
//! A relation is kept only for a colour below its type's `M` and a family
//! the policy names for the type (`families`), on a link that has joined
//! the type. So a direction of the relations has at most
//! `sum(families(T).len * T.M)` keys over the joined types, which the host
//! keeps within `max_relation_keys`, and no peer adds one.

const std = @import("std");
const assert = std.debug.assert;

const Bitmap = @import("bitmap.zig").Bitmap;
const collections = @import("collections.zig");
const message = @import("message.zig");
const queue = @import("queue.zig");
const Graft = message.Graft;
const Join = message.Join;
const Prune = message.Prune;
const rng_mod = @import("rng.zig");
const state = @import("state.zig");
const PeerSet = state.PeerSet;
const RelationKey = state.RelationKey;
const types = @import("types.zig");
const Colour = types.Colour;
const Direction = types.Direction;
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
        const D = Self.D;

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
        /// no set, though the tables still hold it. And a relation counts
        /// on a link only: one of a type its peer took its JOIN back for is
        /// in no set from then on (`onLeave`).
        pub fn setWord(self: *const Self, set: PeerSet, w: usize) u64 {
            assert(w < self.linked.width());
            return self.slots.live_words[w] & switch (set) {
                .links => |t| self.linked.word(t, w),
                .in => |of| self.linked.word(of[0], w) & self.push_in.word(of, w),
                .out => |of| self.linked.word(of[0], w) & self.push_out.word(of, w),
                .one_way => |of| self.linked.word(of[0], w) & (self.push_in.word(of, w) ^ self.push_out.word(of, w)),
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

        /// Whether `peer` is in any push relation, either way. A walk over
        /// the relations' keys.
        pub fn isRelated(self: *const Self, peer: PeerId) bool {
            const w: usize = @intCast(peer / 64);
            if (w >= self.linked.width()) return false;
            return self.relatedWord(w) & (@as(u64, 1) << @intCast(peer % 64)) != 0;
        }

        /// Word `w` of the peers in any push relation, either way. A walk
        /// over the relations' keys.
        pub fn relatedWord(self: *const Self, w: usize) u64 {
            var result: u64 = 0;
            inline for (.{ &self.push_in, &self.push_out }) |relations_of| {
                var keys = relations_of.keys();
                while (keys.next()) |key| result |= relations_of.word(key.*, w) & self.linked.word(key[0], w);
            }
            return result & self.slots.live_words[w];
        }

        /// A peer's JOIN for a type (seacast.md 4.1 `on_join`). One for a
        /// type the node has not joined, or with another colour count or
        /// fork than ours, leaves nothing.
        pub fn onJoin(self: *Self, peer: PeerId, join: Join, catalog: Catalog) void {
            const t = join.object_type;
            const params = D.params(catalog, t) orelse return;
            const ours = D.ourJoin(catalog, t).?;
            if (join.colours != params.m) return;
            if (!std.mem.eql(u8, &join.fork_digest, &ours.fork_digest)) return;
            const slot = self.slots.getMut(peer) orelse return;
            assert(D.joinedTypes(catalog).len <= self.config.capacities.max_types);
            // With no place for a JOIN the type is not linked.
            if (!slot.join_recv.hasRoom(t) or !slot.join_sent.hasRoom(t)) return;
            _ = slot.join_recv.put(t, join) catch unreachable;
            if (!slot.join_sent.containsKey(t)) {
                // The answer, unless ours went first (`send_join`).
                _ = slot.join_sent.put(t, ours) catch unreachable;
                const owed = self.sends.sendRelation(peer, .{ .join = ours });
                assert(owed);
            }
            self.relink(peer, t);
        }

        /// What `peer` is to receive of `group`, as far as we know
        /// (`interest_of_peer`).
        pub fn interestOfPeer(self: *const Self, peer: PeerId, group: *const GroupId, catalog: Catalog) Bitmap {
            const slot = self.slots.get(peer) orelse return .empty;
            const join = slot.join_recv.get(group.type_id) orelse return .empty;
            switch (join.interest) {
                .all => return .every_index,
                .derived => {
                    const shape = if (self.groups.get(group)) |record| record.hdr else null;
                    return D.derivedInterest(catalog, group, shape, peer, &slot.node_id, join);
                },
                .declared => return self.pairs.wantP(.{ peer, group.* }) orelse .empty,
            }
        }

        /// What `peer` wants of `group` that this node may send it
        /// (`wants_from_me`).
        pub fn wantsFromMe(self: *const Self, peer: PeerId, group: *const GroupId, catalog: Catalog) Bitmap {
            const key: state.PairKey = .{ peer, group.* };
            var held: Bitmap = .empty;
            if (self.pairs.peerHas(key)) |entry| {
                if (entry.complete) return .empty;
                held = entry.bits;
            }
            const interest = self.interestOfPeer(peer, group, catalog);
            return interest.andNot(&held).andNot(&self.pairs.pushedBits(key));
        }

        /// Whether a relation of `(t, fam, colour)` may be kept: the type
        /// has the colour and the policy names the family.
        pub fn knownRelation(_: *const Self, t: TypeId, fam: FamilyId, colour: Colour, catalog: Catalog) bool {
            const params = D.params(catalog, t) orelse return false;
            if (colour >= params.m) return false;
            const families = D.families(catalog, t);
            return std.mem.indexOfScalar(FamilyId, families.constSlice(), fam) != null;
        }

        /// Whether this node grafts and prunes the relations of `t` itself:
        /// it has duty for the type (seacast.md 1.2) and the relations are
        /// not the host's.
        pub fn keepsRelations(_: *const Self, t: TypeId, catalog: Catalog) bool {
            const params = D.params(catalog, t) orelse return false;
            const ours = D.ourJoin(catalog, t).?;
            return ours.duty == .forward and !params.host_relations;
        }

        /// Keeps the relations of type `t` within their bounds (seacast.md
        /// 4.1 `maintain_relations`). The heartbeat's upkeep does the same
        /// a family and colour at a time (`maintainRelation`).
        pub fn maintainRelations(self: *Self, t: TypeId, now: Timestamp, catalog: Catalog) void {
            if (!self.keepsRelations(t, catalog)) return;
            const params = D.params(catalog, t).?;
            const families = D.familiesWithDuty(catalog, t);
            for (families.constSlice()) |fam| {
                for (0..params.m) |colour| self.maintainRelation(t, fam, @intCast(colour), now, catalog);
            }
        }

        /// `maintain_relations` for one family the node has duty in and one
        /// colour. `t` is a type whose relations the node keeps.
        pub fn maintainRelation(
            self: *Self,
            t: TypeId,
            fam: FamilyId,
            colour: Colour,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            assert(self.keepsRelations(t, catalog));
            assert(self.knownRelation(t, fam, colour, catalog));
            const params = D.params(catalog, t).?;
            const set: state.RelationSet = .{ t, fam, colour };
            const ins = self.countOf(.{ .in = set });
            if (params.symmetric) {
                // Kept as gossipsub keeps its mesh: below the floor grafted
                // up to `D_OUT`, at the cap pruned down to it at random.
                if (ins < params.f_lo) {
                    graftCandidates(self, t, fam, colour, .both, params.d_out -| ins, now, catalog);
                } else if (ins >= params.f_hi) {
                    self.peer_scratch.clear();
                    var held = self.peersOf(.{ .in = set });
                    while (held.next()) |q| self.peer_scratch.push(q) catch unreachable;
                    const pruned = @min(ins -| params.d_out, self.peer_scratch.len);
                    rng_mod.sampleInPlace(&self.rng, PeerId, self.peer_scratch.slice(), pruned);
                    for (self.peer_scratch.constSlice()[0..pruned]) |q| prune(self, q, t, fam, colour, .both);
                }
                // Held one way only, by lost state: grafted again at any
                // count, and the other end makes it whole or refuses it.
                var halves = self.peersOf(.{ .one_way = set });
                while (halves.next()) |q| {
                    const key: RelationKey = .{ q, t, fam, colour };
                    if (self.grafted_in.contains(key) or self.grafted_out.contains(key)) continue;
                    graft(self, q, t, fam, colour, .both);
                }
                return;
            }
            // "Push me": counted once the peer says yes.
            if (ins < params.f_lo) {
                graftCandidates(self, t, fam, colour, .in, params.f_lo - ins, now, catalog);
            }
            if (ins > params.f_hi) {
                var kept: usize = 0;
                var pushers = self.peersOf(.{ .in = set });
                while (pushers.next()) |q| {
                    kept += 1;
                    if (kept > params.f_hi) prune(self, q, t, fam, colour, .in);
                }
            }
            // "I will push you": pushed once the peer says yes.
            const target = if (self.config.uplinkClass() == .fast) params.d_out_fast else params.d_out;
            const short = target -| self.countOf(.{ .out = set });
            graftCandidates(self, t, fam, colour, .out, short, now, catalog);
        }

        /// GRAFTs the first `n` candidates of a relation, in peer id order.
        fn graftCandidates(
            self: *Self,
            t: TypeId,
            fam: FamilyId,
            colour: Colour,
            d: Direction,
            n: usize,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            var left = n;
            var candidates = self.peersOf(self.links(t));
            while (candidates.next()) |q| {
                if (left == 0) return;
                if (!relationCandidate(self, q, t, fam, colour, d, now, catalog)) continue;
                graft(self, q, t, fam, colour, d);
                left -= 1;
            }
        }

        /// Our GRAFT: nothing is counted until the peer answers it
        /// (`graft`). One that cannot be recorded or sent is not made, and
        /// upkeep makes it again.
        fn graft(self: *Self, q: PeerId, t: TypeId, fam: FamilyId, colour: Colour, d: Direction) void {
            const key: RelationKey = .{ q, t, fam, colour };
            if (d.includesIn() and !self.grafted_in.hasRoom(key)) return;
            if (d.includesOut() and !self.grafted_out.hasRoom(key)) return;
            const ours: Graft = .{ .object_type = t, .family = fam, .colour = colour, .direction = d };
            if (!self.sends.sendRelation(q, .{ .graft = ours })) return;
            if (d.includesIn()) _ = self.grafted_in.insert(key) catch unreachable;
            if (d.includesOut()) _ = self.grafted_out.insert(key) catch unreachable;
        }

        /// Our PRUNE: the relation ends at our end at once (`prune`).
        fn prune(self: *Self, q: PeerId, t: TypeId, fam: FamilyId, colour: Colour, d: Direction) void {
            const key: RelationKey = .{ q, t, fam, colour };
            if (d.includesIn()) {
                _ = self.push_in.remove(key);
                _ = self.grafted_in.remove(key);
            }
            if (d.includesOut()) {
                _ = self.push_out.remove(key);
                _ = self.grafted_out.remove(key);
                _ = self.joins_pending.remove(.{ t, fam, colour }, q);
            }
            const ours: Prune = .{ .object_type = t, .family = fam, .colour = colour, .direction = d };
            _ = self.sends.sendRelation(q, .{ .prune = ours });
        }

        /// The answer to a GRAFT, from our side: a GRAFT is yes, a PRUNE no
        /// (`yes`, `no`).
        fn answer(self: *Self, peer: PeerId, asked: *const Graft, d: Direction, yes: bool) void {
            const t = asked.object_type;
            const fam = asked.family;
            const colour = asked.colour;
            const reply: message.Control = if (yes)
                .{ .graft = .{ .object_type = t, .family = fam, .colour = colour, .direction = d, .answer = true } }
            else
                .{ .prune = .{ .object_type = t, .family = fam, .colour = colour, .direction = d } };
            _ = self.sends.sendRelation(peer, reply);
        }

        /// A peer's GRAFT (seacast.md 4.1 `on_graft`): each direction is
        /// answered, and one that is the yes to ours, or crossed it, is
        /// not. One for a relation that is not known is answered no, and
        /// leaves nothing. One for a type the link has not joined, or a
        /// pair past the link's `MAX_RELATIONS`, known or not, leaves
        /// nothing and gets no answer.
        pub fn onGraft(self: *Self, peer: PeerId, asked: Graft, now: Timestamp, catalog: Catalog) void {
            self.tick(now);
            const t = asked.object_type;
            const params = D.params(catalog, t) orelse return;
            if (!self.isLinked(peer, t) or params.host_relations) return;
            const fam = asked.family;
            const colour = asked.colour;
            if (!self.knownRelation(t, fam, colour, catalog)) {
                // A family or a colour the type does not have here: the
                // answer is no, each direction named from our side, and
                // nothing is kept (seacast.md 4.1). One that waits for the
                // relation already is not said twice (`sendRelation`).
                const ours: Direction = switch (asked.direction) {
                    .out => .in,
                    .in => .out,
                    .both => .both,
                };
                if (self.relationRoom(peer, t, fam, colour, now, catalog)) answer(self, peer, &asked, ours, false);
                return;
            }
            if (!self.relationRoom(peer, t, fam, colour, now, catalog)) return;
            const key: RelationKey = .{ peer, t, fam, colour };
            const set: state.RelationSet = .{ t, fam, colour };
            const our_duty = if (self.joinSent(peer, t)) |sent| sent.duty else D.ourJoin(catalog, t).?.duty;

            if (params.symmetric) {
                // One relation both ways: decided as one, one answer.
                const asked_in = self.grafted_in.remove(key);
                const asked_out = self.grafted_out.remove(key);
                const ours = asked_in or asked_out;
                const held_in = self.push_in.contains(key);
                const held_out = self.push_out.contains(key);
                const held = held_in or held_out;
                const room = self.countOf(.{ .in = set }) < params.f_hi and
                    D.wantsFamily(catalog, t, fam) and our_duty == .forward;
                const fits = self.push_in.hasRoom(key) and self.push_out.hasRoom(key);
                if ((!held and !room) or !fits) {
                    _ = self.push_in.remove(key);
                    _ = self.push_out.remove(key);
                    _ = self.joins_pending.remove(set, peer);
                    answer(self, peer, &asked, .both, false);
                    return;
                }
                if (!held_in) _ = self.push_in.insert(key) catch unreachable;
                if (!ours and !(held and asked.answer)) answer(self, peer, &asked, .both, true);
                if (!held_out) {
                    _ = self.push_out.insert(key) catch unreachable;
                    self.onRelationJoin(peer, t, fam, colour);
                }
                return;
            }

            // The peer will push us the colour.
            if (asked.direction.includesOut()) {
                // The yes to our "push me", or a GRAFT that crossed it.
                const ours = self.grafted_in.remove(key);
                if (self.push_in.contains(key)) {
                    if (!ours and !asked.answer) answer(self, peer, &asked, .in, true);
                } else if (self.countOf(.{ .in = set }) < params.f_hi and
                    D.wantsFamily(catalog, t, fam) and self.push_in.hasRoom(key))
                {
                    _ = self.push_in.insert(key) catch unreachable;
                    if (!ours) answer(self, peer, &asked, .in, true);
                } else {
                    // "Stop pushing me": the no names its direction from
                    // our side.
                    answer(self, peer, &asked, .in, false);
                }
            }

            // The peer asks us to push it the colour.
            if (asked.direction.includesIn()) {
                const ours = self.grafted_out.remove(key);
                const duty_families = D.familiesWithDuty(catalog, t);
                const has_duty = our_duty == .forward and
                    std.mem.indexOfScalar(FamilyId, duty_families.constSlice(), fam) != null;
                if (self.push_out.contains(key)) {
                    if (!ours and !asked.answer) answer(self, peer, &asked, .out, true);
                } else if (has_duty and self.countOf(.{ .out = set }) < params.d_out_max and
                    self.push_out.hasRoom(key))
                {
                    if (!ours) answer(self, peer, &asked, .out, true);
                    _ = self.push_out.insert(key) catch unreachable;
                    self.onRelationJoin(peer, t, fam, colour);
                } else {
                    // "I will not push you".
                    answer(self, peer, &asked, .out, false);
                }
            }
        }

        /// A peer's PRUNE (seacast.md 4.1 `on_prune`): its no, or its end
        /// of the relation. Ours ends too, with our GRAFT for it still
        /// unanswered, and is not grafted again before the backoff has run.
        /// The backoff is kept only for a relation this node held or had
        /// asked for: a peer's PRUNEs of others make it keep nothing.
        pub fn onPrune(self: *Self, peer: PeerId, pruned: Prune, now: Timestamp, catalog: Catalog) void {
            self.tick(now);
            const t = pruned.object_type;
            const params = D.params(catalog, t) orelse return;
            if (!self.isLinked(peer, t) or params.host_relations) return;
            const fam = pruned.family;
            const colour = pruned.colour;
            if (!self.knownRelation(t, fam, colour, catalog)) return;
            const key: RelationKey = .{ peer, t, fam, colour };
            const until = now +| params.prune_backoff;
            // A symmetric relation ends both ways.
            const d: Direction = if (params.symmetric) .both else pruned.direction;
            // "I stop pushing you", "I will not push you": our "push me"
            // waits.
            if (d.includesOut()) {
                const held = self.push_in.remove(key);
                const ours = self.grafted_in.remove(key);
                if (held or ours) _ = self.backoff.put(.{ peer, t, fam, colour, true }, until) catch {};
            }
            // "Stop pushing me": our "I will push you" waits.
            if (d.includesIn()) {
                const held = self.push_out.remove(key);
                const ours = self.grafted_out.remove(key);
                _ = self.joins_pending.remove(.{ t, fam, colour }, peer);
                if (held or ours) _ = self.backoff.put(.{ peer, t, fam, colour, false }, until) catch {};
            }
        }

        /// The host's word that `peer` is in the relation of `(t, fam,
        /// colour)`, both ways, for a type whose relations are the host's
        /// (`host_relations`): on gossipsub's wires, that it is in the
        /// topic's mesh (seacast.md 4.1, 7). `false`: the link has not
        /// joined the type or the relation is not known, and the host
        /// leaves the peer out of its mesh.
        pub fn relationAdded(
            self: *Self,
            peer: PeerId,
            t: TypeId,
            fam: FamilyId,
            colour: Colour,
            now: Timestamp,
            catalog: Catalog,
        ) bool {
            self.tick(now);
            assert(peer < self.slots.capacity());
            const params = D.params(catalog, t) orelse return false;
            assert(params.host_relations);
            if (!self.isLinked(peer, t) or !self.knownRelation(t, fam, colour, catalog)) return false;
            const key: RelationKey = .{ peer, t, fam, colour };
            if (!self.push_in.hasRoom(key) or !self.push_out.hasRoom(key)) return false;
            _ = self.push_in.insert(key) catch unreachable;
            if (self.push_out.insert(key) catch unreachable) self.onRelationJoin(peer, t, fam, colour);
            return true;
        }

        /// The host's word that its relation of `(t, fam, colour)` with
        /// `peer` has ended: a PRUNE sent or received. A closed connection
        /// needs none.
        pub fn relationRemoved(self: *Self, peer: PeerId, t: TypeId, fam: FamilyId, colour: Colour) void {
            assert(peer < self.slots.capacity());
            const key: RelationKey = .{ peer, t, fam, colour };
            _ = self.push_in.remove(key);
            _ = self.push_out.remove(key);
            _ = self.joins_pending.remove(.{ t, fam, colour }, peer);
        }

        /// `peer` entered a relation we push in: `advance`, which is due
        /// at once for it, tells it what this node holds of the family's
        /// groups (seacast-lite.md 5.4 `on_mesh_join`,
        /// `gossip.announceJoins`). Not here, where a peer that grafts
        /// again and again would have the groups walked each time (rule
        /// R9): however many enter, the groups are walked once a pass, in
        /// steps.
        pub fn onRelationJoin(self: *Self, peer: PeerId, t: TypeId, fam: FamilyId, colour: Colour) void {
            assert(self.push_out.contains(.{ peer, t, fam, colour }));
            self.joins_pending.insert(.{ t, fam, colour }, peer) catch self.joinRefused(peer);
        }

        /// Whether `peer`'s interest holds every index of the groups of
        /// `fam` (seacast.md 1.3 `link_cover`).
        pub fn linkCovers(self: *const Self, peer: PeerId, t: TypeId, fam: FamilyId, catalog: Catalog) bool {
            const slot = self.slots.get(peer) orelse return false;
            const join = slot.join_recv.get(t) orelse return false;
            return switch (join.interest) {
                .all => true,
                .derived => D.holdsFamily(catalog, t, fam, peer, &slot.node_id, join),
                .declared => false,
            };
        }

        fn backedOff(self: *const Self, key: RelationKey, inbound: bool, now: Timestamp) bool {
            const until = self.backoff.get(.{ key[0], key[1], key[2], key[3], inbound }) orelse return false;
            return until.* > now;
        }

        /// The links a relation may be grafted on: a peer with duty whose
        /// interest holds the family, not in the relation, with no GRAFT of
        /// ours for it unanswered and none refused within the backoff, with
        /// `both` in neither direction (`candidates`).
        fn relationCandidate(
            self: *Self,
            q: PeerId,
            t: TypeId,
            fam: FamilyId,
            colour: Colour,
            d: Direction,
            now: Timestamp,
            catalog: Catalog,
        ) bool {
            const join = self.joinRecv(q, t) orelse return false;
            if (join.duty != .forward or !self.linkCovers(q, t, fam, catalog)) return false;
            if (!self.relationRoom(q, t, fam, colour, now, catalog)) return false;
            const key: RelationKey = .{ q, t, fam, colour };
            if (d.includesIn()) {
                if (self.push_in.contains(key) or self.grafted_in.contains(key)) return false;
                if (backedOff(self, key, true, now)) return false;
            }
            if (d.includesOut()) {
                if (self.push_out.contains(key) or self.grafted_out.contains(key)) return false;
                if (backedOff(self, key, false, now)) return false;
            }
            return true;
        }

        /// Whether the link holds the pair in a table: a relation either
        /// way, a GRAFT of ours not yet answered, or a backoff not run out.
        fn pairKept(self: *const Self, key: RelationKey, now: Timestamp) bool {
            return self.push_in.contains(key) or self.push_out.contains(key) or
                self.grafted_in.contains(key) or self.grafted_out.contains(key) or
                backedOff(self, key, true, now) or backedOff(self, key, false, now);
        }

        /// Whether `(fam, colour)` has relation state on `(peer, t)`
        /// already, or the link has fewer pairs of `t` than `MAX_RELATIONS`:
        /// relations, our GRAFTs not yet answered, backoffs not run out,
        /// and our GRAFTs and PRUNEs still owed (seacast.md 4.1
        /// `relation_room`). The pairs are counted over the known relations
        /// of the type, and only where those are more than the limit: one
        /// pass over them and one over what is owed, each pair marked in
        /// the node's scratch so that it counts once. A pair the type does
        /// not have is kept nowhere but in a PRUNE owed, the no to its
        /// GRAFT: each such PRUNE owed counts as a pair, and a pair that is
        /// not known has room only among them and the pairs kept.
        pub fn relationRoom(
            self: *Self,
            peer: PeerId,
            t: TypeId,
            fam: FamilyId,
            colour: Colour,
            now: Timestamp,
            catalog: Catalog,
        ) bool {
            const params = D.params(catalog, t) orelse return false;
            const families = D.families(catalog, t);
            const m: usize = params.m;
            const known = families.len *| m;
            if (self.knownRelation(t, fam, colour, catalog)) {
                if (known <= params.max_relations) return true;
                if (pairKept(self, .{ peer, t, fam, colour }, now)) return true;
            }
            // The host keeps the known relations within the table
            // (`assertRelationKeys`).
            assert(known <= self.config.capacities.max_relation_keys);
            const counted = self.relation_scratch.buf[0 .. known / 64 + 1];
            @memset(counted, 0);
            var held: usize = 0;
            for (families.constSlice(), 0..) |f, family_index| {
                for (0..m) |k| {
                    if (!pairKept(self, .{ peer, t, f, @intCast(k) }, now)) continue;
                    const at = family_index * m + k;
                    counted[at / 64] |= @as(u64, 1) << @intCast(at % 64);
                    held += 1;
                }
            }
            const q = self.sends.queue.get(peer) orelse return held < params.max_relations;
            var owed = q.owed_relations.iterator();
            while (owed.next()) |control| {
                const pair = queue.relationPair(control) orelse continue;
                if (pair[0] != t) continue;
                if (pair[1] == fam and pair[2] == colour) return true;
                const family_index = std.mem.indexOfScalar(FamilyId, families.constSlice(), pair[1]) orelse {
                    held += 1;
                    continue;
                };
                if (pair[2] >= m) {
                    held += 1;
                    continue;
                }
                const at = family_index * m + pair[2];
                const mark = @as(u64, 1) << @intCast(at % 64);
                held += @intFromBool(counted[at / 64] & mark == 0);
                counted[at / 64] |= mark;
            }
            return held < params.max_relations;
        }

        /// Reports each family of `t` in which this node has fewer links
        /// than a floor asks for, with the number missing: the relation
        /// floor's `F_LO` links per family it has duty in (seacast.md 4.1
        /// `keep_floor`), and the policy's floors (`linkFloors`, as
        /// `keep_coverage` counts them). A link counts where its peer's
        /// interest holds the family. The node opens no link: the host
        /// does. A family short of two floors is reported for each.
        pub fn linkDeficits(
            self: *const Self,
            t: TypeId,
            catalog: Catalog,
            context: anytype,
            comptime report: fn (@TypeOf(context), FamilyId, usize) void,
        ) void {
            const params = D.params(catalog, t) orelse return;
            if (D.ourJoin(catalog, t).?.duty == .forward) {
                const families = D.familiesWithDuty(catalog, t);
                for (families.constSlice()) |fam| {
                    var have: usize = 0;
                    var linked = self.peersOf(self.links(t));
                    while (linked.next()) |q| have += @intFromBool(self.linkCovers(q, t, fam, catalog));
                    if (have < params.f_lo) report(context, fam, params.f_lo - have);
                }
            }
            var floors = D.linkFloors(catalog, t);
            var linked = self.peersOf(self.links(t));
            while (linked.next()) |q| {
                const join = self.joinRecv(q, t) orelse continue;
                const high = D.highCustody(catalog, t, join);
                var counted: usize = 0;
                for (floors.slice()) |*floor| {
                    if (floor.links == 0 or !self.linkCovers(q, t, floor.family, catalog)) continue;
                    if (floor.diverse and high) {
                        if (counted == params.cover_high) continue;
                        counted += 1;
                    }
                    floor.links -= 1;
                }
            }
            for (floors.constSlice()) |floor| {
                if (floor.links > 0) report(context, floor.family, floor.links);
            }
        }
    };
}

test {
    _ = @import("relations_test.zig");
}
