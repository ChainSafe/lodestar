//! Push: forwarding, holdings and publishing (seacast.md 4.2, 4.7, 4.9;
//! seacast-lite.md 5).

const std = @import("std");
const assert = std.debug.assert;

const bitmap = @import("bitmap.zig");
const Bitmap = bitmap.Bitmap;
const FiniteBitmap = bitmap.FiniteBitmap;
const max_bitmap_bits = bitmap.max_bitmap_bits;
const collections = @import("collections.zig");
const Error = collections.Error;
const charge = collections.charge;
const message = @import("message.zig");
const Have = message.Have;
const Queued = message.Queued;
const rng_mod = @import("rng.zig");
const state = @import("state.zig");
const PairKey = state.PairKey;
const PeerSet = state.PeerSet;
const PushCand = state.PushCand;
const types = @import("types.zig");
const Colour = types.Colour;
const FamilyId = types.FamilyId;
const GroupId = types.GroupId;
const GroupIndex = types.GroupIndex;
const PeerId = types.PeerId;
const Shape = types.Shape;
const Timestamp = types.Timestamp;
const TypeId = types.TypeId;
const TypeParams = types.TypeParams;

/// Peers one chunk of a published group is planned for: its budget `R`,
/// with room above it.
pub const max_plan_targets: usize = 8;

/// The peers of a group's scope one call tells our holding before it leaves
/// the rest to `advance`, which is due at once for them.
pub const tell_burst: u32 = 16;

/// `error.Ended`: the group has ended and is kept out.
pub const PublishError = Error || error{Ended};

/// The peers one chunk of a published group is pushed to.
pub const Planned = struct {
    peers: [max_plan_targets]u32 = undefined,
    len: u8 = 0,
};

fn colourOf(params: *const TypeParams, index: u32) Colour {
    return @intCast(index % @max(1, params.m));
}

/// Slow links last, then the proven before the unproven, those that know
/// less first, the larger tiebreak first: a total order.
fn pushBefore(_: void, a: PushCand, b: PushCand) bool {
    if (a.slow != b.slow) return !a.slow;
    if (a.unproven != b.unproven) return !a.unproven;
    if (a.known != b.known) return a.known < b.known;
    if (a.tie[0] != b.tie[0]) return a.tie[0] > b.tie[0];
    const by_node = std.mem.order(u8, &a.tie[1], &b.tie[1]);
    if (by_node != .eq) return by_node == .gt;
    return a.peer < b.peer;
}

/// The node's part of push. `Self` is a `Node`.
pub fn Methods(comptime Self: type) type {
    return struct {
        const Catalog = Self.Catalog;
        const Chunk = Self.Chunk;
        const D = Self.D;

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
        pub fn suppressionScope(_: *const Self, group: *const GroupId, catalog: Catalog) PeerSet {
            const t = group.type_id;
            const colours: Colour = if (D.params(catalog, t)) |params| @max(1, params.m) else 1;
            return .{ .scope = .{ t, D.family(catalog, group), colours } };
        }

        /// Tells the peers that may push us `group`'s family what this
        /// node holds of it: `tell_burst` of them now, the rest by
        /// `advance` (`tellStep`). Told again from the first while a
        /// telling is under way: every peer hears the latest.
        pub fn tell(self: *Self, group: GroupId, catalog: Catalog) void {
            const record = self.groups.getMut(&group) orelse return;
            record.tell_next = 0;
            var burst: u32 = tell_burst;
            if (self.tellStep(group, record, &burst, catalog)) return;
            _ = self.busy.insert(group) catch {
                var whole: u32 = std.math.maxInt(u32);
                const done = self.tellStep(group, record, &whole, catalog);
                assert(done);
            };
        }

        /// Tells the peers of `group`'s scope from `record.tell_next` on,
        /// a unit of `budget` a peer. Returns whether the last was told.
        pub fn tellStep(self: *Self, group: GroupId, record: *state.Group, budget: *u32, catalog: Catalog) bool {
            var from = record.tell_next orelse return true;
            const set = self.suppressionScope(&group, catalog);
            const peers: u32 = @intCast(self.slots.capacity());
            const words = self.linked.width();
            var told: u32 = 0;
            while (from < peers and from / 64 < words) {
                const w = from / 64;
                const left = self.setWord(set, w) & (~@as(u64, 0) << @intCast(from % 64));
                if (left == 0) {
                    from = (w + 1) * 64;
                    continue;
                }
                // The first is told whatever is left of the budget: a
                // call goes forward.
                if (told > 0 and budget.* == 0) {
                    record.tell_next = from;
                    return false;
                }
                charge(budget, 1);
                told += 1;
                const q: PeerId = w * 64 + @ctz(left);
                self.sendHave(q, group, catalog);
                from = @intCast(q + 1);
            }
            record.tell_next = null;
            return true;
        }

        /// The work arrivals left of the groups of `busy`: their scopes
        /// are told, the standing requests past their counts go, and the
        /// asks that had no room when they were due are made.
        pub fn runChores(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) void {
            if (self.busy.isEmpty() or budget.* == 0) return;
            const Step = struct {
                node: *Self,
                budget: *u32,
                now: Timestamp,
                catalog: Catalog,

                fn keep(step: *const @This(), group: *const GroupId) bool {
                    const node = step.node;
                    const record = node.groups.getMut(group) orelse return false;
                    if (node.expired(group)) return false;
                    const told = node.tellStep(group.*, record, step.budget, step.catalog);
                    const cleared = node.beyondStep(group.*, record, step.budget);
                    const imported = node.importStep(group.*, record, step.budget);
                    var asked = true;
                    if (record.asks_next) |from| {
                        var next = from;
                        asked = node.retryLedgerStep(group.*, &next, step.budget, step.now, step.catalog);
                        if (asked and record.asks_again) {
                            record.asks_again = false;
                            asked = false;
                            next = 0;
                        }
                        record.asks_next = if (asked) null else next;
                    }
                    return !(told and cleared and imported and asked);
                }
            };
            const step: Step = .{ .node = self, .budget = budget, .now = now, .catalog = catalog };
            _ = self.busy.sweep(.prompt, budget, &step, Step.keep);
        }

        /// Sends a holding of `group` on the urgent lane (`send_have(p,
        /// g)`). Nothing of a group that has ended.
        pub fn sendHave(self: *Self, peer: PeerId, group: GroupId, catalog: Catalog) void {
            if (self.expired(&group)) return;
            const holding = self.holdingOf(group, self.haveBits(&group), catalog);
            if (holding.claim_all) {
                if (self.groups.getMut(&group)) |record| record.claimed_all = true;
            }
            if (self.config.merge_holdings and self.groups.hasBits(&group, .origin) and
                self.sends.mergeWaiting(peer, &holding)) return;
            _ = self.enqueue(peer, .fromHave(holding), true);
        }

        /// The holding of `bits` of `group` as it is sent, with its
        /// `claim_all` and `complete` (`holding_of`).
        pub fn holdingOf(self: *const Self, group: GroupId, bits: Bitmap, catalog: Catalog) Have {
            const record = self.groups.get(&group);
            const shape = (if (record) |held| held.hdr else null) orelse D.shapeByGroup(catalog, &group);
            const n: u32 = if (shape) |known| known.n else 0;
            const sent = bits.finite() orelse FiniteBitmap.empty;
            if (self.groups.hasBits(&group, .origin)) {
                const all_sent = n > 0 and sent.popcount() >= n;
                return .initHolding(group, sent, all_sent, all_sent);
            }
            // A decoding node claims what it can produce, which may be less
            // than all.
            const mine = self.groups.bits(&group, .mine) orelse Bitmap.empty;
            const whole = n > 0 and !mine.isUnbounded() and mine.popcount() >= n;
            const done = if (record) |held| held.stop_pull orelse false else false;
            return .initHolding(group, sent, whole, done);
        }

        /// What our holding says of `group` (seacast-lite.md 4.2
        /// `have_bits`): as a source what was acknowledged, else what we
        /// hold.
        pub fn haveBits(self: *const Self, group: *const GroupId) Bitmap {
            return self.groups.bits(group, .origin) orelse self.groups.bits(group, .mine) orelse .empty;
        }

        const Forwarded = struct {
            group: GroupId,
            index: u32,
            from: ?PeerId,
            catalog: Catalog,

            fn accepts(filter: *const Forwarded, node: *const Self, q: PeerId) bool {
                if (filter.from) |sender| {
                    if (sender == q) return false;
                }
                if (node.pairs.peerHas(.{ q, filter.group })) |entry| {
                    if (entry.complete or entry.has(filter.index)) return false;
                }
                return node.interestOfPeer(q, &filter.group, filter.catalog).has(filter.index);
            }
        };

        const Wanted = struct {
            group: GroupId,
            index: u32,
            catalog: Catalog,

            fn accepts(filter: *const Wanted, node: *const Self, q: PeerId) bool {
                return node.wantsFromMe(q, &filter.group, filter.catalog).has(filter.index);
            }
        };

        /// Forwards a chunk along each axis it was kept at, where we have
        /// duty (seacast.md 4.4 `forward`): pushed to its budget of the
        /// relation, offered to the rest. `from_peer`: who sent it, if a
        /// peer did. Only axes that were stored are given (rule R7).
        pub fn forward(
            self: *Self,
            chunk: *const Chunk,
            from_peer: ?PeerId,
            axes: []const GroupIndex,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            assert(axes.len <= collections.max_projected);
            for (axes) |axis| {
                assert(axis[1] < max_bitmap_bits);
                forwardAxis(self, chunk, from_peer, axis[0], axis[1], now, catalog);
                if (axis[0].eql(&chunk.group) and axis[1] == chunk.index) putGossip(self, axis[0], axis[1], catalog);
            }
        }

        fn forwardAxis(
            self: *Self,
            chunk: *const Chunk,
            from_peer: ?PeerId,
            group: GroupId,
            index: u32,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            if (self.expired(&group) or self.dropped(&group)) return;
            const t = group.type_id;
            const params = D.params(catalog, t) orelse return;
            if (D.dutyFor(catalog, &group) != .forward) return;
            const pushees = self.outPushees(t, D.family(catalog, &group), colourOf(params, index));
            const filter: Forwarded = .{ .group = group, .index = index, .from = from_peer, .catalog = catalog };

            var holding: usize = 0;
            var held = self.peersOf(pushees);
            while (held.next()) |q| holding += @intFromBool(self.pairs.hasBits(.{ q, group }).has(index));
            const budget = if (params.eager) self.config.rNode() -| holding else 0;
            const accepts = Forwarded.accepts;
            const targets = self.choosePush(chunk, &group, pushees, &filter, accepts, budget, false, now, catalog);
            const item: Queued = .{ .chunk = .{ .group = group, .index = index, .solicited = false } };
            for (targets) |q| {
                if (self.enqueue(q, item, false)) {
                    self.notePush(q, group, index, now, catalog);
                } else {
                    self.owe(q, group, .singleton(index)) catch {};
                }
            }

            self.shuffle_scratch.clear();
            var rest = self.peersOf(pushees);
            while (rest.next()) |q| {
                if (std.mem.indexOfScalar(PeerId, targets, q) != null or !filter.accepts(self, q)) continue;
                self.shuffle_scratch.push(q) catch unreachable;
            }
            const offered = self.shuffle_scratch.slice();
            const cap = self.config.offer_peers;
            if (offered.len > cap) rng_mod.shuffle(&self.rng, PeerId, offered);
            for (offered[0..@min(cap, offered.len)]) |q| self.announce(q, group, .singleton(index), catalog);
            self.announceExtra(group, index, catalog);
        }

        /// Up to `budget` of the peers of `set` that `cand` accepts, to
        /// push `chunk` of `group` to (seacast-lite.md 5.3 `choose_push`).
        /// They are in the node's peer scratch, to be read before anything
        /// else fills it.
        pub fn choosePush(
            self: *Self,
            chunk: *const Chunk,
            group: *const GroupId,
            set: PeerSet,
            context: anytype,
            comptime cand: fn (@TypeOf(context), *const Self, PeerId) bool,
            budget_asked: usize,
            at_source: bool,
            now: Timestamp,
            catalog: Catalog,
        ) []const PeerId {
            self.peer_scratch.clear();
            if (budget_asked == 0) return &.{};
            // A peer on a slow link that has its share of the group is
            // offered instead.
            var peers = self.peersOf(set);
            while (peers.next()) |q| {
                if (!cand(context, self, q) or slowPushFull(self, q, group)) continue;
                self.peer_scratch.push(q) catch unreachable;
            }
            const candidates = self.peer_scratch.constSlice();
            // The peers on links not slow are pushed to before any other,
            // up to `r_fast` of them: an offer saves nothing on a link that
            // keeps up.
            var budget = budget_asked;
            if (self.config.link_adaptive) {
                var fast: usize = 0;
                for (candidates) |q| fast += @intFromBool(!self.linkSlow(q));
                budget = @max(budget, @min(fast, self.config.r_fast));
            }
            if (budget >= candidates.len) return candidates;

            const card16 = self.config.card16_enabled;
            self.push_scratch.clear();
            for (candidates) |q| {
                const key: PairKey = .{ q, group.* };
                var known: u32 = 0;
                if (card16) {
                    const bits = self.pairs.hasBits(key).bitOr(&self.pairs.pushedBits(key));
                    known = if (bits.isUnbounded()) std.math.maxInt(u32) else bits.popcount();
                }
                self.push_scratch.push(.{
                    .slow = self.linkSlow(q),
                    .unproven = card16 and self.guardFails(q, group, now),
                    .known = known,
                    .tie = .{ D.tiebreak(catalog, &chunk.cached_id, q), self.slots.get(q).?.node_id },
                    .peer = q,
                }) catch unreachable;
            }
            const order = self.push_scratch.slice();
            std.mem.sortUnstable(PushCand, order, {}, pushBefore);
            if (card16 and !at_source) {
                // The draw stays within one class of link: the links not
                // slow fill the budget before any slow one is drawn.
                var fast: usize = 0;
                for (order) |candidate| {
                    if (candidate.slow) break;
                    fast += 1;
                }
                const from: usize = if (fast == 0 or budget <= fast) 0 else fast;
                const to: usize = if (fast == 0 or budget > fast) order.len else fast;
                const class = order[from..to];
                // Of the proven, those at or under the median of what they
                // know are drawn at random, ahead of the rest.
                var proven: usize = 0;
                for (class) |candidate| {
                    if (candidate.unproven) break;
                    proven += 1;
                }
                if (proven > 0) {
                    const median = class[(proven - 1) / 2].known;
                    var pool: usize = 0;
                    for (class[0..proven]) |candidate| {
                        if (candidate.known > median) break;
                        pool += 1;
                    }
                    rng_mod.sampleInPlace(&self.rng, PushCand, class[0..pool], @min(budget - from, pool));
                }
            }
            self.peer_scratch.clear();
            for (order[0..budget]) |candidate| self.peer_scratch.push(candidate.peer) catch unreachable;
            return self.peer_scratch.constSlice();
        }

        /// Whether `peer`, on a slow link, holds or has been pushed
        /// `slow_push_pct` of `group`'s `N`: it is pushed no more of it.
        /// Only for a coded group whose shape is known.
        fn slowPushFull(self: *const Self, peer: PeerId, group: *const GroupId) bool {
            if (self.config.slow_push_pct >= 100 or !self.linkSlow(peer)) return false;
            const record = self.groups.get(group) orelse return false;
            const shape = record.hdr orelse return false;
            if (shape.k >= shape.n) return false;
            const key: PairKey = .{ peer, group.* };
            const known = self.pairs.hasBits(key).bitOr(&self.pairs.pushedBits(key));
            if (known.isUnbounded()) return true;
            return known.popcount() >= types.share(shape.n, self.config.slow_push_pct);
        }

        /// The proof guard (seacast-lite.md 5.3 `guard_fails`): `peer` has
        /// been pushed `R_NODE` chunks of `group`, the first more than
        /// `GUARD_GRACE` ago, and has sent no holding of it.
        pub fn guardFails(self: *const Self, peer: PeerId, group: *const GroupId, now: Timestamp) bool {
            const key: PairKey = .{ peer, group.* };
            const pushed = self.pairs.pushed(key) orelse return false;
            const first = pushed.first_push orelse return false;
            if (self.pairs.peerHas(key) != null) return false;
            return pushed.popcount() >= self.config.rNode() and now -| first > self.config.guard_grace;
        }

        /// Records a push of `(group, index)` to `peer` under every group
        /// the chunk fills (seacast.md 4.4 `note_push`): a chunk sent
        /// through one axis is not offered or repaired to that peer through
        /// another.
        pub fn notePush(
            self: *Self,
            peer: PeerId,
            group: GroupId,
            index: u32,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            markPushed(self, peer, group, index, now);
            const crossed = D.cross(catalog, &group, index);
            for (crossed.constSlice()) |axis| markPushed(self, peer, axis[0], axis[1], now);
        }

        fn markPushed(self: *Self, peer: PeerId, group: GroupId, index: u32, now: Timestamp) void {
            if (self.expired(&group)) return;
            var entry = self.pairs.pushed(.{ peer, group }) orelse types.PushEntry{};
            if (entry.isEmpty()) entry.first_push = now;
            if (!entry.bits.setChecked(index)) return;
            entry.ttl = self.config.push_ttl;
            self.pairs.setPushed(.{ peer, group }, entry) catch {};
        }

        /// Offers `bits` of `group` to `peer`, but what it holds, was
        /// pushed or does not want (seacast.md 4.4 `announce`). Owed where
        /// the queue is full.
        pub fn announce(self: *Self, peer: PeerId, group: GroupId, bits: Bitmap, catalog: Catalog) void {
            _ = self.announceServed(peer, group, bits, catalog);
        }

        /// `announce`. `false`: there was something to offer, and neither
        /// the queue nor what is owed had room for it.
        pub fn announceServed(self: *Self, peer: PeerId, group: GroupId, bits: Bitmap, catalog: Catalog) bool {
            if (self.expired(&group) or self.dropped(&group)) return true;
            const key: PairKey = .{ peer, group };
            const interest = self.interestOfPeer(peer, &group, catalog);
            const wanted = bits.andNot(&self.pairs.pushedBits(key)).andNot(&self.pairs.hasBits(key)).bitAnd(&interest);
            const offer = wanted.finite() orelse return true;
            if (offer.isEmpty()) return true;
            if (self.enqueue(peer, .fromHave(.initOffer(group, offer)), false)) return true;
            self.owe(peer, group, wanted) catch return false;
            return true;
        }

        /// Offers `(group, index)` to the links outside the relation, where
        /// the type asks for it (`announce_extra`).
        pub fn announceExtra(self: *Self, group: GroupId, index: u32, catalog: Catalog) void {
            const t = group.type_id;
            const params = D.params(catalog, t) orelse return;
            if (params.announce_extra != .all_joined or index >= max_bitmap_bits) return;
            const outside: PeerSet = .{ .unrelated = .{ t, D.family(catalog, &group), @max(1, params.m) } };
            var peers = self.peersOf(outside);
            while (peers.next()) |q| {
                if (!self.wantsFromMe(q, &group, catalog).has(index)) continue;
                self.announce(q, group, .singleton(index), catalog);
            }
        }

        /// Takes back a push of `(group, index)` to `peer` that was not
        /// written: owed as an offer to a relation peer, or at a source to
        /// a peer of the pool the push was planned from (seacast.md 4.9
        /// `unpush`).
        pub fn unpush(self: *Self, peer: PeerId, group: GroupId, index: u32, catalog: Catalog) void {
            const t = group.type_id;
            const params = D.params(catalog, t) orelse return;
            if (index >= max_bitmap_bits) return;
            clearPushed(self, peer, group, index);
            const crossed = D.cross(catalog, &group, index);
            for (crossed.constSlice()) |axis| clearPushed(self, peer, axis[0], axis[1]);
            const fam = D.family(catalog, &group);
            const colour = colourOf(params, index);
            const source = self.groups.hasBits(&group, .origin);
            if (source) _ = self.plan_refused.insert(.{ peer, group, index }) catch {};
            const pooled = source and self.inSet(self.sourcePool(t, fam, colour), peer);
            if (pooled or self.inSet(self.outPushees(t, fam, colour), peer)) {
                self.owe(peer, group, .singleton(index)) catch {};
            }
        }

        fn clearPushed(self: *Self, peer: PeerId, group: GroupId, index: u32) void {
            var entry = self.pairs.pushed(.{ peer, group }) orelse return;
            entry.clear(index);
            self.pairs.setPushed(.{ peer, group }, entry) catch unreachable;
        }

        /// The peers a source's pushes of `chunk` are chosen from, before
        /// their interest is looked at (seacast.md 4.7
        /// `candidates_for_source`). A node that follows its links takes
        /// every link at any uplink: `choosePush` takes those not slow
        /// first.
        pub fn sourceSet(self: *const Self, chunk: *const Chunk, catalog: Catalog) PeerSet {
            const group = &chunk.group;
            const t = group.type_id;
            const stripe = self.config.card13_enabled and self.config.uplink_bps >= self.config.stripe_uplink_bps;
            const params = D.params(catalog, t) orelse return self.links(t);
            if (stripe or self.config.link_adaptive) return self.links(t);
            return self.sourcePool(t, D.family(catalog, group), colourOf(params, chunk.index));
        }

        fn putGossip(self: *Self, group: GroupId, index: u32, catalog: Catalog) void {
            const params = D.params(catalog, group.type_id) orelse return;
            if (params.announce_extra != .sample or self.dropped(&group) or self.expired(&group)) return;
            self.gossip_history.put(group, index);
        }

        /// Whether `publish` would take `group`: its record, its bitmaps
        /// and a buffer for every shard.
        fn publishRoom(
            self: *const Self,
            group: *const GroupId,
            shape: Shape,
            shards: []const Chunk,
            interest: *const Bitmap,
        ) bool {
            const record = self.groups.get(group);
            const has_row = if (record) |held| held.wide != null else false;
            const wide = shape.n > 64 or !std.mem.allEqual(u64, interest.words[1..], 0);
            if (wide and !has_row and self.groups.free_len == 0) return false;
            return shards.len <= self.releases.capacity() - self.buffers_kept;
        }

        /// Takes a place for every shard's chunk, id, buffer and dedup
        /// mark, or none (rule R7): a table may refuse one key and not
        /// another. Returns the indices whose place is new; null if a
        /// place was refused, with nothing kept.
        fn reserveShards(self: *Self, group: *const GroupId, shards: []const Chunk) ?Bitmap {
            var fresh: [4]Bitmap = @splat(.empty);
            const taken = for (shards) |*shard| {
                const at: GroupIndex = .{ group.*, shard.index };
                if (!self.chunks.containsKey(at)) {
                    _ = self.chunks.put(at, shard.*) catch break false;
                    fresh[0].set(shard.index);
                }
                if (!self.known_id.containsKey(at)) {
                    _ = self.known_id.put(at, shard.cached_id) catch break false;
                    fresh[1].set(shard.index);
                }
                if (!self.seen_ids.contains(shard.cached_id)) {
                    _ = self.seen_ids.insert(shard.cached_id) catch break false;
                    fresh[2].set(shard.index);
                }
                if (!self.stored.containsKey(shard.cached_id)) {
                    _ = self.stored.put(shard.cached_id, .{ .frame = shard.frame, .places = 0 }) catch break false;
                    fresh[3].set(shard.index);
                }
            } else true;
            if (taken) return fresh[0];
            for (shards) |*shard| {
                const at: GroupIndex = .{ group.*, shard.index };
                if (fresh[0].has(shard.index)) _ = self.chunks.remove(at);
                if (fresh[1].has(shard.index)) _ = self.known_id.remove(at);
                if (fresh[2].has(shard.index)) _ = self.seen_ids.remove(shard.cached_id);
                if (fresh[3].has(shard.index)) _ = self.stored.remove(shard.cached_id);
            }
            return null;
        }

        /// Keeps `shard` at its place of `group`, which `reserveShards`
        /// took. The node keeps the shard's buffer: as the one buffer of
        /// its id, or, where the id is stored already under another
        /// handle, to give it straight back (`popRelease`). A chunk of
        /// another id that held the place goes.
        fn storeShard(self: *Self, group: GroupId, shard: *const Chunk, fresh: bool) void {
            const at: GroupIndex = .{ group, shard.index };
            const held = self.stored.getMut(shard.cached_id).?;
            const first = held.places == 0 and held.leases == 0 and Self.sameHandle(&held.frame, &shard.frame);
            if (held.places == 0) assert(first or held.leases > 0);
            if (first or !Self.sameHandle(&held.frame, &shard.frame)) {
                self.keepBuffer() catch unreachable;
                if (!first) self.releaseBuffer(shard.frame);
            }
            var kept = shard.*;
            kept.frame = held.frame;
            const before = self.chunks.getMut(at).?;
            const same = !fresh and std.mem.eql(u8, &before.cached_id, &shard.cached_id);
            const replaced = before.*;
            before.* = kept;
            if (!same) held.places += 1;
            if (!fresh and !same) self.dropStored(&replaced);
            _ = self.known_id.put(at, shard.cached_id) catch unreachable;
            assert(self.stored.get(shard.cached_id).?.places > 0);
        }

        /// Publishes a group as its source (seacast.md 4.7 `publish`):
        /// each chunk is pushed to `R` of its pool, and the rest of the
        /// pool is offered it once a copy is known to have arrived, or now
        /// (`source_offers`). `shards` are of `group`, each at its own
        /// index below `shape.n`, of a type the node has joined.
        ///
        /// With fewer shards than the group has indices, only the indices
        /// the node holds a chunk at are told, offered and pushed: none it
        /// could not serve.
        ///
        /// `error.Ended` also for a group outside its domain's window.
        /// `error.Full` or `error.Ended`: nothing was kept, and every
        /// buffer is still the host's. Otherwise the node keeps the buffer
        /// of every shard.
        pub fn publish(
            self: *Self,
            group: GroupId,
            shape: Shape,
            shards: []const Chunk,
            now: Timestamp,
            catalog: Catalog,
        ) PublishError!void {
            self.tick(now);
            const t = group.type_id;
            const params = D.params(catalog, t).?;
            const n = shape.n;
            assert(n <= max_bitmap_bits and shape.k <= n and shards.len <= n);
            var named: Bitmap = .empty;
            for (shards) |*shard| {
                assert(shard.group.eql(&group) and shard.index < n and !named.has(shard.index));
                assert(GroupId.ofChunkId(&shard.cached_id).eql(&group));
                named.set(shard.index);
            }
            if (self.ended(&group)) return error.Ended;
            if (shards.len > 0 and D.deadline(catalog, &group, D.context(catalog, &shards[0])) == .outside) {
                return error.Ended;
            }
            const interest = D.ownInterest(catalog, &group);
            if (!publishRoom(self, &group, shape, shards, &interest)) return error.Full;

            const before = self.groups.get(&group);
            const had_record = before != null;
            const was_open = had_record and before.?.isOpen();
            if (!was_open) self.openProven(group, catalog) catch return error.Full;
            const fresh = reserveShards(self, &group, shards) orelse {
                if (!had_record) {
                    _ = self.groups.remove(&group);
                } else if (!was_open) {
                    self.groups.unopen(&group);
                }
                return error.Full;
            };
            if (n > 64) self.groups.reserveWide(group) catch unreachable;
            const record = self.groups.getMut(&group).?;
            record.hdr = shape;
            record.authentic = true;
            record.deadline = if (shards.len > 0) D.deadline(catalog, &group, D.context(catalog, &shards[0])).end() else null;
            if (record.known_at == null) record.known_at = now;
            record.last_activity = now;
            record.state = .complete;
            record.stop_pull = true;
            record.ready = false;
            self.releaseWantedGroup(&group, now);
            self.dropBeyond(group, n);
            self.dropWantsBeyond(group, record, n);
            self.groups.putBits(group, .interest, interest) catch unreachable;

            for (shards) |*shard| {
                storeShard(self, group, shard, fresh.has(shard.index));
                putGossip(self, group, shard.index, catalog);
            }
            const mine = named.bitOr(&(self.groups.bits(&group, .mine) orelse Bitmap.empty));
            self.groups.putBits(group, .mine, mine) catch unreachable;
            // Standing WANTs that came ahead of the publish are answered
            // now.
            for (shards) |*shard| self.serveStanding(group, shard.index, now, catalog);

            // A type that is not pushed gets no acknowledgement: its
            // holding names every chunk, and every chunk is offered now.
            var every: Bitmap = .empty;
            for (0..n) |i| {
                const index: u32 = @intCast(i);
                if (self.chunks.containsKey(.{ group, index })) every.set(index);
            }
            if (!params.eager) {
                self.groups.putBits(group, .origin, every) catch unreachable;
                self.tell(group, catalog);
                offerPools(self, group, &every, .at_publish, catalog);
                return;
            }
            self.groups.putBits(group, .origin, .empty) catch unreachable;
            pushPlanned(self, group, n, now, catalog);
            if (self.config.source_offers == .publish) offerPools(self, group, &every, .at_publish, catalog);
        }

        /// Plans each chunk's pushes, then queues them a copy of every
        /// chunk at a time, so that the first copy of each leaves before
        /// the second of any. A peer's first is led by our holding.
        fn pushPlanned(self: *Self, group: GroupId, n: u32, now: Timestamp, catalog: Catalog) void {
            assert(n <= self.plan_scratch.capacity());
            const plan = self.plan_scratch.buf[0..n];
            var copies: usize = 0;
            for (0..n) |i| {
                const index: u32 = @intCast(i);
                plan[i] = .{};
                const chunk = self.chunks.get(.{ group, index }) orelse continue;
                const filter: Wanted = .{ .group = group, .index = index, .catalog = catalog };
                const pool = self.sourceSet(chunk, catalog);
                const accepts = Wanted.accepts;
                const chosen = self.choosePush(chunk, &group, pool, &filter, accepts, self.config.r, true, now, catalog);
                for (chosen[0..@min(chosen.len, max_plan_targets)]) |q| {
                    plan[i].peers[plan[i].len] = @intCast(q);
                    plan[i].len += 1;
                }
                for (plan[i].peers[0..plan[i].len]) |q| self.notePush(q, group, index, now, catalog);
                copies = @max(copies, plan[i].len);
            }

            self.mark += 1;
            for (0..copies) |copy| {
                for (0..n) |i| {
                    if (copy >= plan[i].len) continue;
                    const index: u32 = @intCast(i);
                    const q: PeerId = plan[i].peers[copy];
                    const slot = self.slots.getMut(q) orelse continue;
                    if (slot.mark != self.mark) {
                        slot.mark = self.mark;
                        var bits = self.groups.bits(&group, .origin) orelse Bitmap.empty;
                        bits.set(index);
                        const holding = self.holdingOf(group, bits, catalog);
                        if (holding.claim_all) self.groups.getMut(&group).?.claimed_all = true;
                        _ = self.enqueue(q, .fromHave(holding), true);
                    }
                    const item: Queued = .{ .chunk = .{ .group = group, .index = index, .solicited = false } };
                    if (!self.enqueue(q, item, false)) self.unpush(q, group, index, catalog);
                }
            }
        }

        const Offering = enum { at_publish, at_ack };

        /// What of `bits` of a group we publish `peer` is offered: the
        /// indices whose colour's source pool it is in.
        fn poolBits(
            self: *const Self,
            peer: PeerId,
            group: *const GroupId,
            bits: *const Bitmap,
            when: Offering,
            catalog: Catalog,
        ) Bitmap {
            var out: Bitmap = .empty;
            const t = group.type_id;
            const params = D.params(catalog, t) orelse return out;
            const record = self.groups.get(group) orelse return out;
            const n = (record.hdr orelse return out).n;
            const fam = D.family(catalog, group);
            const colours: u32 = @max(1, params.m);
            for (0..@min(colours, n)) |c| {
                if (!self.inSet(self.sourcePool(t, fam, @intCast(c)), peer)) continue;
                var index: u32 = @intCast(c);
                while (index < n) : (index += colours) {
                    if (!bits.has(index)) continue;
                    // A refused push is owed, and not offered again.
                    if (when == .at_ack and self.plan_refused.contains(.{ peer, group.*, index })) continue;
                    out.set(index);
                }
            }
            return out;
        }

        /// Offers `bits` of a group we publish to the source pools of
        /// their colours, one offer a peer (`offer_at_publish`,
        /// `origin_acked`); `announce` leaves out a push that was made. At
        /// the publish, to `offer_peers` at most.
        fn offerPools(self: *Self, group: GroupId, bits: *const Bitmap, when: Offering, catalog: Catalog) void {
            assert(!bits.isUnbounded());
            self.shuffle_scratch.clear();
            // Every pool is within the links.
            var linked = self.peersOf(self.links(group.type_id));
            while (linked.next()) |q| {
                if (poolBits(self, q, &group, bits, when, catalog).isEmpty()) continue;
                self.shuffle_scratch.push(q) catch unreachable;
            }
            const offered = self.shuffle_scratch.slice();
            const cap = if (when == .at_publish) self.config.offer_peers else offered.len;
            if (offered.len > cap) rng_mod.shuffle(&self.rng, PeerId, offered);
            for (offered[0..@min(cap, offered.len)]) |q| {
                self.announce(q, group, poolBits(self, q, &group, bits, when, catalog), catalog);
            }
        }

        /// `source_offers == .publish`: a chunk of a group we publish was
        /// written. It joins our holding (`origin_written`).
        pub fn originWritten(self: *Self, group: GroupId, index: u32, catalog: Catalog) void {
            var origin = self.groups.bits(&group, .origin) orelse return;
            if (origin.has(index) or !origin.setChecked(index)) return;
            self.groups.putBits(group, .origin, origin) catch unreachable;
            self.tell(group, catalog);
        }

        /// Chunks of a group we publish are known to have arrived
        /// somewhere: a holding of the peer one was written to names it, or
        /// the room of its first copy timed out (seacast.md 4.7
        /// `origin_acked`). Those not acknowledged before join our holding,
        /// told once to the peers that may push us the family, and the
        /// pools' peers they were not planned for are offered them, one
        /// offer a peer.
        pub fn originAcked(self: *Self, group: GroupId, acked: *const Bitmap, catalog: Catalog) void {
            assert(!acked.isUnbounded());
            // At `publish` the offers left at the publish and the holding
            // grew at the write.
            if (self.config.source_offers == .publish or self.expired(&group)) return;
            var origin = self.groups.bits(&group, .origin) orelse return;
            const fresh = acked.andNot(&origin);
            if (fresh.isEmpty()) return;
            origin.bitOrAssign(&fresh);
            self.groups.putBits(group, .origin, origin) catch unreachable;
            self.tell(group, catalog);
            offerPools(self, group, &fresh, .at_ack, catalog);
        }

        /// A holding of `peer` names `bits` of `group`: the window bytes of
        /// what was written to it are free, and as a source the indices so
        /// freed are acknowledged (seacast.md 4.3, 4.7). An index no write
        /// to the peer is tracked for acknowledges nothing: a holding costs
        /// its sender nothing, and would have the pool offered for it.
        pub fn holdingReleases(
            self: *Self,
            peer: PeerId,
            group: GroupId,
            bits: *const FiniteBitmap,
            catalog: Catalog,
        ) void {
            var acked: Bitmap = .empty;
            var named = bits.iterator();
            while (named.next()) |index| {
                // The bytes are free whatever became of the group; only a
                // write under the group's record of now acknowledges.
                const generation = self.sends.windowRelease(peer, group, index, &self.timers) orelse continue;
                if (self.writtenUnder(&group, generation)) acked.set(index);
            }
            if (acked.isEmpty() or !self.groups.hasBits(&group, .origin)) return;
            self.originAcked(group, &acked, catalog);
        }
    };
}

test {
    _ = @import("push_test.zig");
}
