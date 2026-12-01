//! Pull: offers, asks, promises and parks (seacast.md 4.3 to 4.5, 4.10;
//! seacast-lite.md 6).
//!
//! An ask has one retry timer, one last-resort timer and, for each peer it
//! was written to, one promise timer (rule R2): arming one again keeps the
//! sooner, and an ask whose timer has no room is not made. What a peer has
//! this node keep or send for it is counted against its node, not its
//! connection (rules R10, R11).

const std = @import("std");
const assert = std.debug.assert;

const bitmap = @import("bitmap.zig");
const Bitmap = bitmap.Bitmap;
const max_bitmap_bits = bitmap.max_bitmap_bits;
const collections = @import("collections.zig");
const InlineVec = collections.InlineVec;
const PeerBits = collections.PeerBits;
const charge = collections.charge;
const max_entry_control = collections.max_entry_control;
const max_inline_offers = collections.max_inline_offers;
const message = @import("message.zig");
const Have = message.Have;
const Queued = message.Queued;
const Want = message.Want;
const rng_mod = @import("rng.zig");
const state = @import("state.zig");
const PairKey = state.PairKey;
const PeerSet = state.PeerSet;
const types = @import("types.zig");
const Ask = types.Ask;
const ChunkId = types.ChunkId;
const Duration = types.Duration;
const GroupId = types.GroupId;
const GroupIndex = types.GroupIndex;
const NodeId = types.NodeId;
const PeerId = types.PeerId;
const Timestamp = types.Timestamp;
const TypeId = types.TypeId;
const TypeParams = types.TypeParams;

pub const Asks = InlineVec(Ask, bitmap.max_bitmap_bits);
pub const Answers = InlineVec(GroupIndex, bitmap.max_bitmap_bits);

/// The standing requests one arriving chunk answers at once. The rest are
/// answered by the heartbeat's upkeep, within its budget.
pub const standing_burst: usize = 8;

/// What a retry waits past `IWANT_WINDOW` before an offer first asked for
/// at `START_DELAY` is taken up.
const start_slack: Duration = 1000;

/// Which announcers of an ask may be asked.
const Free = enum {
    /// Those not parked.
    unparked,
    /// Those not yet asked while parked.
    unasked,
};

/// Where an announcer stands among those of an ask, smaller first.
const Rank = struct { u64, u64, u64 };

fn rankBefore(a: Rank, b: Rank) bool {
    inline for (0..3) |at| {
        if (a[at] != b[at]) return a[at] < b[at];
    }
    return false;
}

/// The key the answers served to a node of one group are counted under,
/// beside those of each chunk: no chunk has its index.
fn groupServeKey(group: *const GroupId) ChunkId {
    var id: ChunkId = @splat(0xff);
    id[0] = group.type_id;
    id[1..33].* = group.key;
    std.mem.writeInt(u16, id[33..35], group.index, .little);
    assert(GroupId.ofChunkId(&id).eql(group));
    return id;
}

/// The node's part of pull. `Self` is a `Node`.
pub fn Methods(comptime Self: type) type {
    return struct {
        const Catalog = Self.Catalog;
        const D = Self.D;
        const Announcers = InlineVec(PeerId, max_inline_offers);

        /// The host tells that the link to `peer` is slow, or no longer is.
        /// Kept until the connection closes; read only under
        /// `link_adaptive`.
        pub fn setLinkSlow(self: *Self, peer: PeerId, slow: bool) void {
            const slot = self.slots.getMut(peer) orelse return;
            slot.slow = slow;
        }

        pub fn linkSlow(self: *const Self, peer: PeerId) bool {
            if (!self.config.link_adaptive) return false;
            const slot = self.slots.get(peer) orelse return false;
            return slot.slow;
        }

        /// Whether an ask for `ask` to `peer` is promised or queued
        /// (`outstanding(q, a)`).
        pub fn outstanding(self: *const Self, peer: PeerId, ask: Ask) bool {
            return self.promises.contains(ask, peer) or self.sends.askWaiting(peer, ask);
        }

        /// Whether `peer`'s node is parked for `group` (`parked(p, a)`).
        pub fn parked(self: *const Self, peer: PeerId, group: *const GroupId, now: Timestamp) bool {
            const slot = self.slots.get(peer) orelse return false;
            const until = self.kept_parks.get(.{ slot.node_id, group.* }) orelse return false;
            return now < until.*;
        }

        fn stopped(self: *const Self, group: *const GroupId) bool {
            const record = self.groups.get(group) orelse return false;
            return record.stop_pull orelse false;
        }

        /// A group whose asks could not be made now is the next
        /// heartbeat's.
        fn holdGroup(self: *Self, group: GroupId) void {
            _ = self.held_groups.insert(group) catch {};
        }

        /// One peer of `set` that `accepts` takes, each as likely.
        pub fn chooseOne(
            self: *Self,
            set: PeerSet,
            context: anytype,
            comptime accepts: fn (@TypeOf(context), *const Self, PeerId) bool,
        ) ?PeerId {
            var count: u64 = 0;
            var counted = self.peersOf(set);
            while (counted.next()) |q| count += @intFromBool(accepts(context, self, q));
            if (count == 0) return null;
            var skip = rng_mod.below(&self.rng, count);
            var peers = self.peersOf(set);
            while (peers.next()) |q| {
                if (!accepts(context, self, q)) continue;
                if (skip == 0) return q;
                skip -= 1;
            }
            unreachable;
        }

        /// A peer's offer, on a link that has joined its type (seacast.md
        /// 4.3 `on_offer`). Returns the asks to send it.
        pub fn onOffer(self: *Self, peer: PeerId, have: *const Have, now: Timestamp, catalog: Catalog) Asks {
            var asks: Asks = .{};
            const g = have.group;
            const params = D.params(catalog, g.type_id) orelse return asks;
            if (!self.slots.contains(peer) or self.ended(&g)) return asks;
            // An offer naming an index the group does not have is ignored
            // and counts against its sender (seacast-lite.md 8.2).
            if (!self.validHave(have)) {
                self.penalise(peer, .invalid_have_bitmap);
                return asks;
            }
            if (!self.admitGroup(peer, &g)) return asks;

            const interest = self.groups.bits(&g, .interest) orelse D.ownInterest(catalog, &g);
            const mine = self.groups.bits(&g, .mine) orelse Bitmap.empty;
            const offered = have.bits.toBitmap();
            // Nothing is kept of an offer that names nothing this node
            // wants.
            const wanted = (offered.bitAnd(&interest).andNot(&mine).finite() orelse return asks);
            if (wanted.isEmpty()) return asks;
            const record = self.groups.rec(g) catch return asks;
            if (record.known_at == null) record.known_at = now;
            const known_at = record.known_at.?;

            // Over the IHAVE limits the offer is recorded and nothing is
            // done per index: what it lets the node ask for is the next
            // heartbeat's (seacast-lite.md 4.4).
            const key: PairKey = .{ peer, g };
            if (self.overIhaveLimits(peer)) {
                const held = self.pairs.offered(key) orelse Bitmap.empty;
                self.pairs.setOffered(key, held.bitOr(&wanted.toBitmap())) catch return asks;
                self.pairs.setOfferAt(key, now) catch {};
                holdGroup(self, g);
                return asks;
            }

            if (now -| known_at < params.start_delay) {
                // Recorded, and first asked for once the delay has run
                // (seacast.md 4.3 `deferred_offers`).
                const due = known_at +| params.start_delay +| start_slack;
                var early = wanted.iterator();
                while (early.next()) |i| {
                    const ask: Ask = .init(g, i);
                    self.addOffer(ask, peer, now);
                    self.armRetry(ask, due, now) catch holdGroup(self, g);
                }
                return asks;
            }

            const auth = D.authenticable(catalog, &g);
            var candidates: Asks = .{};
            var indices = wanted.iterator();
            while (indices.next()) |i| {
                const ask: Ask = .init(g, i);
                self.addOffer(ask, peer, now);
                if (self.gated(ask) or !auth) continue;
                if (self.tiedToRoot(peer, ask)) continue;
                if (self.parked(peer, &g, now)) {
                    self.lastResort(ask, now, catalog);
                    continue;
                }
                if (self.outstanding(peer, ask)) continue;
                candidates.push(ask) catch unreachable;
            }

            rng_mod.shuffle(&self.rng, Ask, candidates.slice());
            for (candidates.constSlice()) |ask| {
                if (self.overIhaveLimits(peer)) {
                    const place: GroupIndex = .{ ask.group, ask.index };
                    if (self.held_back.hasRoom(place)) {
                        _ = self.held_back.put(place, ask) catch unreachable;
                    } else holdGroup(self, g);
                } else if (self.mayAsk(ask, peer, now, catalog)) {
                    asks.push(ask) catch unreachable;
                    if (self.accounts.bound(peer)) |account| self.accounts.at(account).ihave_asked +|= 1;
                }
            }
            return asks;
        }

        /// Our interest in `group` as we declared it to `peer` (seacast.md
        /// 4.5 `our_interest_for`).
        fn ourInterestFor(self: *const Self, peer: PeerId, group: *const GroupId, catalog: Catalog) Bitmap {
            const join = self.joinSent(peer, group.type_id) orelse return .empty;
            return switch (join.interest) {
                .all => .every_index,
                .derived => D.ownInterest(catalog, group),
                .declared => .empty,
            };
        }

        /// What a WANT's group is to its asker, the same for every index.
        const Serving = struct {
            auth: bool,
            source: bool,
            /// Our duty towards the asker is to forward.
            forwards: bool,
            our_interest: Bitmap,
        };

        fn servingOf(self: *const Self, peer: PeerId, group: *const GroupId, catalog: Catalog) Serving {
            const sent = self.joinSent(peer, group.type_id);
            return .{
                .auth = D.authenticable(catalog, group),
                .source = self.groups.hasBits(group, .origin),
                .forwards = if (sent) |join| join.duty == .forward else false,
                .our_interest = ourInterestFor(self, peer, group, catalog),
            };
        }

        /// Whether `(group, index)` is outside what this node serves the
        /// asker once the group's gate is open (seacast.md 4.5 `outside`).
        fn outside(self: *const Self, serving: *const Serving, group: *const GroupId, index: u32, routed: bool) bool {
            if (!serving.auth or serving.source or self.groups.hasBit(group, .mine, index)) return false;
            if (routed and serving.forwards) return false;
            return !serving.our_interest.has(index);
        }

        fn probedInFrame(wants: []const Want, group: *const GroupId, index: u32) bool {
            for (wants) |*other| {
                if (other.probe and other.group.eql(group) and other.bits.has(index)) return true;
            }
            return false;
        }

        /// The answers served to `peer`'s node of `group`, whatever its
        /// connections (rule R11).
        pub fn servedOf(self: *const Self, peer: PeerId, group: *const GroupId) usize {
            const slot = self.slots.get(peer) orelse return 0;
            const served = self.serve_count.get(.{ slot.node_id, groupServeKey(group) }) orelse return 0;
            return served.*;
        }

        /// A frame's WANTs, on a link that has joined their types
        /// (seacast.md 4.5 `on_want`). Returns the chunks to answer with.
        pub fn onWant(self: *Self, peer: PeerId, wants: []const Want, now: Timestamp, catalog: Catalog) Answers {
            assert(wants.len <= max_entry_control);
            var answers: Answers = .{};
            const slot = self.slots.get(peer) orelse return answers;
            const node_id = slot.node_id;
            assert(self.frame_ids.isEmpty());
            defer self.frame_ids.clear();
            // The indices answered in this frame, by group.
            const Taken = struct { group: GroupId, bits: Bitmap };
            var taken: InlineVec(Taken, max_entry_control) = .{};
            var any_probe = false;
            for (wants) |*want| any_probe = any_probe or want.probe;

            for (wants) |*want| {
                const g = want.group;
                const t = g.type_id;
                const params = D.params(catalog, t) orelse continue;
                if (self.ended(&g) or self.dropped(&g)) continue;
                const answered = for (taken.slice()) |*held| {
                    if (held.group.eql(&g)) break held;
                } else fresh: {
                    taken.push(.{ .group = g, .bits = .empty }) catch unreachable;
                    break :fresh &taken.slice()[taken.len - 1];
                };
                const declared = if (self.joinRecv(peer, t)) |join| join.interest == .declared else false;
                const count: ?u32 = if (self.groups.get(&g)) |record|
                    if (record.hdr) |shape| shape.n else null
                else
                    null;
                const max_index = @min(count orelse params.max_indices, max_bitmap_bits);
                const serving = servingOf(self, peer, &g, catalog);
                // Routed only through a node whose duty towards the asker
                // is to forward, and no further than the type lets a
                // request go (seacast.md 4.5; rule R8).
                const hops: u8 = if (serving.forwards) @min(want.hops, params.route_hops) else 0;
                const limited = params.serve_limit != std.math.maxInt(usize);
                const pair: PairKey = .{ peer, g };

                var indices = want.bits.iterator();
                while (indices.next()) |idx| {
                    if (idx >= max_index) break;
                    if (answered.bits.has(idx)) continue;
                    const peer_claimed = self.pairs.hasBits(pair).has(idx);
                    // Outside what we serve: ignored without penalty and
                    // leaves no state, except where the asker itself
                    // claimed the chunk.
                    if (outside(self, &serving, &g, idx, hops > 0) and !peer_claimed) continue;
                    if (!self.admitWantGroup(peer, &g, now)) continue;
                    const in_our_interest = serving.our_interest.has(idx);
                    if (declared and !(hops > 0 and !in_our_interest)) {
                        if (self.groups.rec(g)) |record| {
                            if (record.known_at == null) record.known_at = now;
                            var wanted = self.pairs.wantP(pair) orelse Bitmap.empty;
                            wanted.set(idx);
                            self.pairs.setWantP(pair, wanted) catch {};
                        } else |_| {}
                    }
                    // The peer's probe of our claim: answered whatever it
                    // holds, once for the group, and only against a claim
                    // that was written to it (seacast.md 4.6
                    // `probe_of_claim`; rule R11). A plain ask of an index
                    // the same frame also probes takes that probe.
                    const waiting: ?u32 = if (self.probe_waiting_of.get(pair)) |index| index.* else null;
                    const claim_sent = if (self.groups.get(&g)) |record|
                        self.pairs.claimSent(pair, record.generation)
                    else
                        false;
                    const flagged = (want.probe or (any_probe and probedInFrame(wants, &g, idx))) and
                        claim_sent and self.groups.hasBit(&g, .mine, idx) and
                        !self.pairs.probeServed(pair) and (waiting == null or waiting.? == idx);
                    if (peer_claimed and !flagged) {
                        self.penalise(peer, .asked_for_claimed_chunk);
                        continue;
                    }
                    if (limited and self.servedOf(peer, &g) >= params.serve_limit) continue;

                    const place: GroupIndex = .{ g, idx };
                    const chunk = self.chunks.get(place) orelse {
                        const passed = hops > 0 and routeWant(self, peer, &node_id, g, idx, hops, now, catalog);
                        // Claimed, not stored: we are decoding. The first
                        // probe per asker and group is kept and answered
                        // once, when the chunk is stored, in place of a
                        // standing WANT of that index from the asker.
                        if (flagged and waiting == null) {
                            const kept = self.addProbeWaiting(peer, g, idx) catch false;
                            if (kept) {
                                _ = self.removeStanding(g, idx, peer);
                                _ = self.removeRoutedStanding(g, idx, peer);
                            }
                        } else if ((declared or want.standing) and !(waiting != null and waiting.? == idx) and
                            (hops == 0 or passed or in_our_interest))
                        {
                            self.addStanding(g, idx, peer) catch continue;
                            if (hops > 0) self.addRoutedStanding(g, idx, peer) catch {};
                        }
                        continue;
                    };
                    const id = chunk.cached_id;
                    // An id asked twice in one frame is answered and
                    // counted once; a probe of the cell through its other
                    // type takes its exemption on the answer already
                    // chosen (seacast.md 4.5).
                    if (self.frame_ids.containsKey(id)) {
                        if (flagged and self.pairs.hasRoom(pair)) {
                            if (self.addProbeAnswer(peer, chunk.group, chunk.index)) |_| {
                                self.pairs.setProbeServed(pair) catch unreachable;
                            } else |_| {}
                        }
                        continue;
                    }
                    if (!flagged and self.unwanted.containsKey(.{ peer, id })) continue;
                    const chunk_key = .{ node_id, id };
                    const sent = if (self.serve_count.get(chunk_key)) |times| times.* else 0;
                    if (sent >= self.config.gossip_retransmission) continue;
                    // An answer whose counts cannot be kept is not given:
                    // the limits would not hold.
                    if (answers.isFull() or !self.frame_ids.hasRoom(id)) continue;
                    if (flagged and !self.pairs.hasRoom(pair)) continue;
                    const counted = !flagged and !(self.pairs.offeredTo(pair) orelse Bitmap.empty).has(idx);
                    if (counted and self.servedNow(peer) >= self.config.max_served_per_heartbeat) continue;
                    const per_chunk = self.serve_count.getOrPut(chunk_key, 0) catch continue;
                    const per_group = if (limited)
                        self.serve_count.getOrPut(.{ node_id, groupServeKey(&g) }, 0) catch continue
                    else
                        null;
                    if (flagged) {
                        // The answer and its one pass of the write's filter
                        // together, or neither (rule R10).
                        _ = self.addProbeAnswer(peer, chunk.group, chunk.index) catch continue;
                        self.pairs.setProbeServed(pair) catch unreachable;
                    } else if (counted and !self.noteServed(peer)) continue;
                    per_chunk.* +|= 1;
                    if (per_group) |total| total.* +|= 1;
                    _ = self.frame_ids.put(id, answers.len) catch unreachable;
                    answers.push(place) catch unreachable;
                    answered.bits.set(idx);
                }
            }
            return answers;
        }

        const ServesIndex = struct {
            asker: PeerId,
            group: GroupId,
            index: u32,
            now: Timestamp,
            catalog: Catalog,

            fn accepts(want: *const ServesIndex, node: *const Self, q: PeerId) bool {
                if (q == want.asker) return false;
                const join = node.joinRecv(q, want.group.type_id) orelse return false;
                if (join.interest == .declared) return false;
                return node.interestOfPeer(q, &want.group, want.catalog).has(want.index) and
                    !node.parked(q, &want.group, want.now);
            }
        };

        const Forwards = struct {
            asker: PeerId,
            type_id: TypeId,

            fn accepts(want: *const Forwards, node: *const Self, q: PeerId) bool {
                if (q == want.asker) return false;
                const join = node.joinRecv(q, want.type_id) orelse return false;
                return join.duty == .forward;
            }
        };

        /// Passes a routed sample request this node cannot answer one step
        /// on: to a link that serves the index, or, where none does and
        /// steps are left, to a forwarding link (seacast.md 4.5
        /// `route_want`). Returns whether the next peer's queue took the
        /// request. An attempt counts against the asker's node's
        /// `FORWARD_LIMIT`, whatever comes of it: each costs a walk over
        /// the links.
        fn routeWant(
            self: *Self,
            peer: PeerId,
            node_id: *const NodeId,
            group: GroupId,
            index: u32,
            hops: u8,
            now: Timestamp,
            catalog: Catalog,
        ) bool {
            assert(hops > 0);
            const t = group.type_id;
            const params = D.params(catalog, t) orelse return false;
            const passed = self.forwarded.getOrPut(.{ node_id.*, t }, 0) catch return false;
            if (passed.* >= params.forward_limit) return false;
            passed.* += 1;
            var left: u8 = 0;
            const serves: ServesIndex = .{ .asker = peer, .group = group, .index = index, .now = now, .catalog = catalog };
            var pick = self.chooseOne(self.links(t), &serves, ServesIndex.accepts);
            if (pick == null and hops > 1) {
                const forwards: Forwards = .{ .asker = peer, .type_id = t };
                pick = self.chooseOne(self.links(t), &forwards, Forwards.accepts);
                left = hops - 1;
            }
            const next = pick orelse return false;
            var want: Want = .initStanding(group, .singleton(index));
            want.hops = left;
            return self.enqueue(next, .fromWant(want), false);
        }

        /// Whether the answer may be given `peer` now, which counts it:
        /// against its node's `SERVE_LIMIT` of the group and, unless it
        /// asked on our offer, against what its node is served in a
        /// heartbeat.
        fn countStanding(self: *Self, peer: PeerId, group: GroupId, index: u32, params: *const TypeParams) bool {
            const slot = self.slots.get(peer) orelse return false;
            const pair: PairKey = .{ peer, group };
            if (self.pairs.hasBits(pair).has(index)) return false;
            const limited = params.serve_limit != std.math.maxInt(usize);
            if (limited and self.servedOf(peer, &group) >= params.serve_limit) return false;
            const counted = !(self.pairs.offeredTo(pair) orelse Bitmap.empty).has(index);
            if (counted and self.servedNow(peer) >= self.config.max_served_per_heartbeat) return false;
            const per_group = if (limited)
                self.serve_count.getOrPut(.{ slot.node_id, groupServeKey(&group) }, 0) catch return false
            else
                null;
            if (counted and !self.noteServed(peer)) return false;
            if (per_group) |total| total.* +|= 1;
            return true;
        }

        fn sendAnswer(self: *Self, peer: PeerId, group: GroupId, index: u32, now: Timestamp, catalog: Catalog) void {
            const item: Queued = .{ .chunk = .{ .group = group, .index = index, .solicited = true } };
            if (!self.enqueue(peer, item, false)) {
                if (self.sends.oweAnswer(peer, group, index, self.singleChunk(&group))) |_| {} else |_| {}
            }
            // So that no offer follows it (seacast.md 4.4).
            self.notePush(peer, group, index, now, catalog);
        }

        fn clearStanding(self: *Self, group: GroupId, index: u32) void {
            for (0..self.slots.capacity()) |_| {
                var waiting = self.standing.iterator(.{ group, index });
                const q = waiting.next() orelse break;
                _ = self.removeStanding(group, index, q);
            }
            for (0..self.slots.capacity()) |_| {
                var routed = self.routed_standing.iterator(.{ group, index });
                const q = routed.next() orelse break;
                _ = self.removeRoutedStanding(group, index, q);
            }
        }

        /// Answers the standing requests for a chunk now held (seacast.md
        /// 4.5 `serve_standing`): `standing_burst` of them now, the rest at
        /// the heartbeat's upkeep (`serveStandingStep`).
        pub fn serveStanding(self: *Self, group: GroupId, index: u32, now: Timestamp, catalog: Catalog) void {
            const key: GroupIndex = .{ group, index };
            if (!self.standing.containsKey(key)) return;
            const params = D.params(catalog, group.type_id) orelse return;
            if (self.resolveChunk(&group, index) == null) {
                clearStanding(self, group, index);
                return;
            }
            for (0..standing_burst) |_| {
                var waiting = self.standing.iterator(key);
                const q = waiting.next() orelse break;
                _ = self.removeStanding(group, index, q);
                _ = self.removeRoutedStanding(group, index, q);
                if (!self.slots.contains(q)) continue;
                if (countStanding(self, q, group, index, params)) sendAnswer(self, q, group, index, now, catalog);
            }
        }

        /// The upkeep's part of `serveStanding`: the requests an arriving
        /// chunk left waiting are answered, a unit of `budget` an entry
        /// seen or an answer given. Returns whether every request was
        /// seen.
        pub fn serveStandingStep(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) bool {
            const Step = struct {
                node: *Self,
                budget: *u32,
                now: Timestamp,
                catalog: Catalog,

                fn keep(step: @This(), key: *const GroupIndex, row: []u64) bool {
                    const node = step.node;
                    const group = key[0];
                    const index = key[1];
                    const params = D.params(step.catalog, group.type_id) orelse return true;
                    if (node.resolveChunk(&group, index) == null) return true;
                    for (row, node.slots.live_words, 0..) |*word, live, w| {
                        var waiting = collections.wordBits(w, word.* & live);
                        word.* &= ~live;
                        while (waiting.next()) |q| {
                            node.accounts.release(q, .standing);
                            _ = node.removeRoutedStanding(group, index, q);
                            if (countStanding(node, q, group, index, params)) {
                                sendAnswer(node, q, group, index, step.now, step.catalog);
                            }
                            charge(step.budget, 1);
                        }
                    }
                    return true;
                }
            };
            const step: Step = .{ .node = self, .budget = budget, .now = now, .catalog = catalog };
            return self.standing.sweep(.periodic, budget, step, Step.keep);
        }

        /// As a claimant: answers the probes that waited for a chunk now
        /// stored, as `onWant` answers a probe, with its one exemption
        /// (seacast.md 4.6 `serve_waiting_probe`).
        pub fn serveWaitingProbe(self: *Self, group: GroupId, index: u32, now: Timestamp, catalog: Catalog) void {
            const key: GroupIndex = .{ group, index };
            if (!self.probe_waiting.containsKey(key)) return;
            const params = D.params(catalog, group.type_id) orelse return;
            const chunk = self.resolveChunk(&group, index) orelse return;
            const record = self.groups.get(&group) orelse return;
            for (0..self.slots.capacity()) |_| {
                var waiting = self.probe_waiting.iterator(key);
                const q = waiting.next() orelse break;
                const took = self.takeProbeWaiting(q, group);
                if (took == null) {
                    // Not on record by its asker: it goes all the same.
                    _ = self.probe_waiting.remove(key, q);
                    continue;
                }
                const pair: PairKey = .{ q, group };
                const slot = self.slots.get(q) orelse continue;
                if (self.pairs.probeServed(pair) or !self.pairs.claimSent(pair, record.generation)) continue;
                const limited = params.serve_limit != std.math.maxInt(usize);
                if (limited and self.servedOf(q, &group) >= params.serve_limit) continue;
                if (!self.pairs.hasRoom(pair)) continue;
                const per_group = if (limited)
                    self.serve_count.getOrPut(.{ slot.node_id, groupServeKey(&group) }, 0) catch continue
                else
                    null;
                _ = self.addProbeAnswer(q, chunk.group, chunk.index) catch continue;
                self.pairs.setProbeServed(pair) catch unreachable;
                if (per_group) |total| total.* +|= 1;
                sendAnswer(self, q, group, index, now, catalog);
            }
        }

        /// Whether `peer` may ask this node for `(group, index)`
        /// (`may_be_asked`).
        pub fn mayBeAsked(self: *const Self, peer: PeerId, group: *const GroupId, index: u32, catalog: Catalog) bool {
            const key: PairKey = .{ peer, group.* };
            if ((self.pairs.offered(key) orelse Bitmap.empty).has(index)) return true;
            if (self.interestOfPeer(peer, group, catalog).has(index)) return true;
            const entry = self.pairs.peerHas(key) orelse return false;
            return entry.claim_all;
        }

        /// Whether the chunks held of `group` and the indices asked for
        /// are as many as it takes to decode: a node that decodes at `K`
        /// computes the rest, and asks a slow link for no more. Not for a
        /// group that is not coded, nor for a node that does not decode at
        /// `K`. Before the group's first chunk `K` is taken as
        /// `slow_ask_pct` of what `peer` offers.
        fn asksReachShare(self: *const Self, group: *const GroupId, peer: PeerId, catalog: Catalog) bool {
            const record = self.groups.get(group) orelse return false;
            if (!D.decodeAtK(catalog, group)) return false;
            const pct = self.config.slow_ask_pct;
            var cap: u32 = undefined;
            if (record.hdr) |shape| {
                if (shape.k >= shape.n) return false;
                cap = types.share(shape.n, pct);
            } else {
                const offered = self.pairs.offered(.{ peer, group.* }) orelse Bitmap.empty;
                const count: u32 = if (offered.isUnbounded()) max_bitmap_bits else offered.popcount();
                cap = @max(1, types.share(count, pct));
            }
            const mine = self.groups.bits(group, .mine) orelse Bitmap.empty;
            const held: u32 = if (mine.isUnbounded()) cap else mine.popcount();
            return held +| record.asks_open >= cap;
        }

        /// Whether an ask for `ask` may be sent to `peer` now, which
        /// records it and arms its one retry (seacast-lite.md 6.1
        /// `may_ask(a, p)`). An ask that cannot be recorded, or whose retry
        /// has no timer, is not made: nothing would stop its repeat. The
        /// next heartbeat takes its group up again.
        pub fn mayAsk(self: *Self, ask: Ask, peer: PeerId, now: Timestamp, catalog: Catalog) bool {
            if (!self.slots.contains(peer) or self.ended(&ask.group)) return false;
            const window = self.config.scaledIwantWindow();
            const known = self.asked_at.get(ask);
            if (known) |asked| {
                if (now -| asked.at < window) return false;
            } else {
                if (!self.asked_at.hasRoom(ask) or !self.accounts.hasRoom(peer, .asked)) {
                    holdGroup(self, ask.group);
                    return false;
                }
                // Nor, of a peer on a slow link, one for an index past
                // what the node lacks to decode.
                if (self.linkSlow(peer) and asksReachShare(self, &ask.group, peer, catalog)) {
                    holdGroup(self, ask.group);
                    return false;
                }
            }
            if (!self.tried.hasRoom(&self.accounts, ask, peer)) {
                holdGroup(self, ask.group);
                return false;
            }
            self.armRetry(ask, now +| window +| self.config.retry_slack, now) catch {
                holdGroup(self, ask.group);
                return false;
            };
            self.tried.insert(&self.accounts, ask, peer, now) catch return false;
            self.noteAsked(ask, peer, now) catch {
                _ = self.tried.remove(&self.accounts, ask, peer);
                return false;
            };
            return true;
        }

        const AnnouncerIterator = struct {
            node: *const Self,
            ask: Ask,
            listed: Announcers,
            at: usize = 0,
            others: PeerBits,

            fn next(it: *AnnouncerIterator) ?PeerId {
                const listed = it.listed.constSlice();
                while (it.at < listed.len) {
                    const q = listed[it.at];
                    it.at += 1;
                    if (it.node.slots.contains(q)) return q;
                }
                while (it.others.next()) |q| {
                    if (!it.node.slots.contains(q) or it.listed.contains(q)) continue;
                    const offered = it.node.pairs.offered(.{ q, it.ask.group }) orelse continue;
                    if (offered.has(it.ask.index)) return q;
                }
                return null;
            }
        };

        /// The peers that offered `ask` and are still connected: its offer
        /// list, then every other peer whose offers of the group name the
        /// index (`announcers(a)`).
        fn announcers(self: *const Self, ask: Ask) AnnouncerIterator {
            const listed: Announcers = if (self.offers.get(ask)) |list| list.* else .{};
            return .{ .node = self, .ask = ask, .listed = listed, .others = self.pairs.offering(&ask.group) };
        }

        /// Where `q` stands among the announcers of `ask`, smaller first:
        /// the offer list in its order, then the others by HMAC-SHA-256 of
        /// the ask and peer under `order_key`, larger first
        /// (seacast-lite.md 6.1).
        fn announcerRank(self: *const Self, ask: Ask, q: PeerId) Rank {
            if (self.offers.get(ask)) |list| {
                if (list.position(q)) |at| return .{ 0, at, 0 };
            }
            var msg: [47]u8 = undefined;
            msg[0] = ask.group.type_id;
            msg[1..33].* = ask.group.key;
            std.mem.writeInt(u16, msg[33..35], ask.group.index, .little);
            std.mem.writeInt(u32, msg[35..39], ask.index, .little);
            std.mem.writeInt(u64, msg[39..47], q, .little);
            const Hmac = std.crypto.auth.hmac.sha2.HmacSha256;
            var mac: [Hmac.mac_length]u8 = undefined;
            Hmac.create(&mac, &msg, &self.config.order_key);
            const score = std.mem.readInt(u64, mac[0..8], .big);
            return .{ 1, ~score, ~q };
        }

        fn isFree(self: *const Self, ask: Ask, q: PeerId, free: Free, now: Timestamp) bool {
            if (self.tiedToRoot(q, ask)) return false;
            return switch (free) {
                .unparked => !self.parked(q, &ask.group, now),
                .unasked => !self.asked_parked.contains(.{ ask.group, ask.index }, q),
            };
        }

        fn anyFree(self: *const Self, ask: Ask, free: Free, now: Timestamp) bool {
            var offering = announcers(self, ask);
            while (offering.next()) |q| {
                if (isFree(self, ask, q, free, now)) return true;
            }
            return false;
        }

        /// The announcer of `ask` to ask among those free with no ask
        /// outstanding: one not tried yet, else the one tried longest ago;
        /// of several, the first in the announcers' order.
        fn pickAnnouncer(self: *const Self, ask: Ask, free: Free, now: Timestamp) ?PeerId {
            var best: ?PeerId = null;
            var best_tried: ?Timestamp = null;
            var best_rank: Rank = undefined;
            var offering = announcers(self, ask);
            while (offering.next()) |q| {
                if (!isFree(self, ask, q, free, now) or self.outstanding(q, ask)) continue;
                const tried = self.tried.get(ask, q);
                const rank = announcerRank(self, ask, q);
                const better = if (best == null)
                    true
                else if ((tried == null) != (best_tried == null))
                    tried == null
                else if (tried != null and tried.? != best_tried.?)
                    tried.? < best_tried.?
                else
                    rankBefore(rank, best_rank);
                if (!better) continue;
                best = q;
                best_tried = tried;
                best_rank = rank;
            }
            return best;
        }

        /// Whether `ask` is not to be asked for now: held, its group
        /// complete or ended, or asked within the window.
        fn settled(self: *const Self, ask: Ask) bool {
            return self.held(ask) or stopped(self, &ask.group) or self.ended(&ask.group);
        }

        /// Retries an ask after `IWANT_WINDOW` closes (seacast-lite.md 6.1
        /// `retry_offer(a)`). Its timer has fired and is no longer armed.
        pub fn retryOffer(self: *Self, ask: Ask, now: Timestamp, catalog: Catalog) void {
            if (settled(self, ask)) return;
            // Nothing is asked for before it can be authenticated
            // (seacast.md 4.2): the offers wait in the ledger, and the
            // gate's opening retries them.
            if (!D.authenticable(catalog, &ask.group)) return;
            const window = self.config.scaledIwantWindow();
            const again = window +| self.config.retry_slack;
            if (self.asked_at.get(ask)) |asked| {
                if (now -| asked.at < window) {
                    // The one retry follows the ask it waits on.
                    self.armRetry(ask, asked.at +| again, now) catch holdGroup(self, ask.group);
                    return;
                }
            }
            if (!anyFree(self, ask, .unparked, now)) {
                self.lastResort(ask, now, catalog);
                return;
            }
            const pick = pickAnnouncer(self, ask, .unparked, now) orelse {
                self.armRetry(ask, now +| again, now) catch holdGroup(self, ask.group);
                return;
            };
            if (self.mayAsk(ask, pick, now, catalog)) _ = self.enqueue(pick, .fromWant(.initPullAsk(ask)), false);
        }

        /// Records `peer`'s offer of `ask` (seacast-lite.md 6.1
        /// `add_offer(a, p)`). Nothing of a group that has ended.
        pub fn addOffer(self: *Self, ask: Ask, peer: PeerId, now: Timestamp) void {
            if (!self.slots.contains(peer) or self.ended(&ask.group)) return;
            const key: PairKey = .{ peer, ask.group };
            var offered = self.pairs.offered(key) orelse Bitmap.empty;
            if (!offered.setChecked(ask.index)) return;
            self.pairs.setOffered(key, offered) catch return;
            self.pairs.setOfferAt(key, now) catch {};
            _ = self.listOffer(ask, peer) catch {};
        }

        pub fn dropOffer(self: *Self, group: GroupId, index: u32, peer: PeerId) void {
            if (index >= max_bitmap_bits) return;
            self.dropOffers(group, &.singleton(index), peer);
        }

        /// Drops `peer`'s offers and its queued and promised asks of
        /// `bits` of `group` (seacast-lite.md 6.1 `drop_offer`).
        pub fn dropOffers(self: *Self, group: GroupId, bits: *const Bitmap, peer: PeerId) void {
            const dropped = bits.finite() orelse return;
            const key: PairKey = .{ peer, group };
            if (self.pairs.offered(key)) |offered| self.pairs.setOffered(key, offered.andNot(bits)) catch {};
            var indices = dropped.iterator();
            while (indices.next()) |index| {
                const ask: Ask = .init(group, index);
                _ = self.unlistOffer(ask, peer);
                if (self.promises.remove(&self.accounts, ask, peer)) |timer| _ = self.timers.cancel(timer);
            }
            self.sends.cancelAsks(peer, group, bits);
        }

        /// The asks of `group` with an offer on record (`ledger`).
        pub fn ledger(self: *const Self, group: *const GroupId) Asks {
            var asks: Asks = .{};
            var bits: Bitmap = .empty;
            var offering = self.pairs.offering(group);
            while (offering.next()) |q| {
                if (!self.slots.contains(q)) continue;
                if (self.pairs.offered(.{ q, group.* })) |offered| bits.bitOrAssign(&offered);
            }
            const mine = self.groups.bits(group, .mine) orelse Bitmap.empty;
            const open = bits.andNot(&mine).finite() orelse return asks;
            var indices = open.iterator();
            while (indices.next()) |index| asks.push(.init(group.*, index)) catch unreachable;
            return asks;
        }

        /// The promise of `ask` by `peer` ran out unanswered: its timer has
        /// fired and is the one on record, which this removes
        /// (`promise_due(a, p, at)`). The peer's node is parked for the
        /// group.
        pub fn promiseDue(self: *Self, ask: Ask, peer: PeerId, now: Timestamp, catalog: Catalog) void {
            _ = catalog;
            const slot = self.slots.get(peer) orelse return;
            if (self.promises.remove(&self.accounts, ask, peer) == null) return;
            const key = .{ slot.node_id, ask.group };
            if (!self.kept_parks.hasRoom(key)) return;
            _ = self.kept_parks.put(key, now +| self.config.park_ttl) catch unreachable;
        }

        /// Arms a doubling backoff retry when every announcer of `ask` is
        /// parked (`last_resort(a)`).
        pub fn lastResort(self: *Self, ask: Ask, now: Timestamp, catalog: Catalog) void {
            if (self.last_resort_armed.containsKey(ask) or anyFree(self, ask, .unparked, now)) return;
            if (!anyFree(self, ask, .unasked, now)) return;
            const params = D.params(catalog, ask.group.type_id) orelse return;
            const done = self.asked_parked.count(.{ ask.group, ask.index });
            const factor: u64 = if (done >= 63) std.math.maxInt(u64) else @as(u64, 1) << @intCast(done);
            const delay = params.promise *| factor;
            // With no timer free the next heartbeat takes the group up.
            self.armLastResort(ask, now +| delay, now) catch holdGroup(self, ask.group);
        }

        /// Asks a parked announcer once more (`ask_parked(a)`). Its timer
        /// has fired and is no longer armed.
        pub fn askParked(self: *Self, ask: Ask, now: Timestamp, catalog: Catalog) void {
            if (settled(self, ask)) return;
            const window = self.config.scaledIwantWindow();
            if (self.asked_at.get(ask)) |asked| {
                if (now -| asked.at < window) return;
            }
            // An announcer unparked meanwhile first, else one not asked
            // while parked.
            const free: Free = if (anyFree(self, ask, .unparked, now)) .unparked else .unasked;
            if (!anyFree(self, ask, free, now)) return;
            const pick = pickAnnouncer(self, ask, free, now) orelse {
                const again = now +| window +| self.config.retry_slack;
                self.armLastResort(ask, again, now) catch holdGroup(self, ask.group);
                return;
            };
            if (!self.mayAsk(ask, pick, now, catalog)) return;
            if (!self.enqueue(pick, .fromWant(.initPullAsk(ask)), false)) return;
            if (self.parked(pick, &ask.group, now)) {
                self.asked_parked.insert(.{ ask.group, ask.index }, pick) catch {};
            }
        }

        /// `group`'s count `n` is known now: the holdings, offers, asks,
        /// tries and promises of an index it has not go (seacast-lite.md
        /// 4.2 `drop_beyond`).
        pub fn dropBeyond(self: *Self, group: GroupId, n: u32) void {
            // A holding saved before the count was known keeps no index
            // past it: it would count toward the group being whole
            // elsewhere.
            const within: Bitmap = .allBits(n);
            var beyond: Bitmap = .empty;
            for (self.peers.constSlice()) |peer| {
                const key: PairKey = .{ peer, group };
                if (self.pairs.peerHas(key)) |held| {
                    if (!held.bits.andNot(&within).isEmpty()) {
                        var cut = held;
                        cut.bits = held.bits.bitAnd(&within);
                        self.pairs.setPeerHas(key, cut) catch {};
                    }
                }
                if (self.pairs.offered(key)) |offered| beyond.bitOrAssign(&offered.andNot(&within));
            }
            const past = beyond.finite() orelse return;
            if (past.isEmpty()) return;
            for (self.peers.constSlice()) |peer| {
                if (self.pairs.offered(.{ peer, group }) != null) self.dropOffers(group, &beyond, peer);
            }
            var indices = past.iterator();
            while (indices.next()) |index| self.closePromises(group, index, null);
        }

        /// Strips the standing requests, route marks and `want_p` bits at
        /// or past `group`'s count `n` (seacast.md 4.5
        /// `drop_wants_beyond`).
        pub fn dropWantsBeyond(self: *Self, group: GroupId, n: u32) void {
            for (@min(n, max_bitmap_bits)..max_bitmap_bits) |index| clearStanding(self, group, @intCast(index));
            const Within = struct {
                fn keep(count: u32, index: u32) bool {
                    return index < count;
                }
            };
            self.pairs.retainWantP(&group, self.peers.constSlice(), n, Within.keep);
        }

        /// Sweeps the standing requests and `want_p` bits that came before
        /// `group`'s gate opened and fall outside what this node serves
        /// (seacast.md 4.5 `drop_outside`).
        pub fn dropOutside(self: *Self, group: GroupId, catalog: Catalog) void {
            const params = D.params(catalog, group.type_id) orelse return;
            const count: ?u32 = if (self.groups.get(&group)) |record|
                if (record.hdr) |shape| shape.n else null
            else
                null;
            const indices = @min(count orelse params.max_indices, max_bitmap_bits);
            for (self.peers.constSlice()) |q| {
                const serving = servingOf(self, q, &group, catalog);
                const pair: PairKey = .{ q, group };
                const wanted = self.pairs.wantP(pair);
                var kept = wanted orelse Bitmap.empty;
                for (0..indices) |at| {
                    const index: u32 = @intCast(at);
                    const place: GroupIndex = .{ group, index };
                    const waits = self.standing.contains(place, q);
                    if (!waits and !kept.has(index)) continue;
                    const routed = self.routed_standing.contains(place, q);
                    if (!outside(self, &serving, &group, index, routed)) continue;
                    if (waits) _ = self.removeStanding(group, index, q);
                    _ = self.removeRoutedStanding(group, index, q);
                    kept.clear(index);
                }
                const before = wanted orelse continue;
                if (kept.isEmpty()) {
                    self.pairs.clearWantP(pair);
                } else if (!kept.eql(&before)) {
                    self.pairs.setWantP(pair, kept) catch {};
                }
            }
        }

        /// Closes the promises of `(group, index)`: every peer's, or all
        /// but `of_peer`'s own (`close_promises`). Every peer's: a chunk
        /// has filled the place, and the ask's offers, tries and timers go
        /// with them, but for the promise of our probe of a claimant,
        /// which only its own copy closes (seacast.md 4.6).
        pub fn closePromises(self: *Self, group: GroupId, index: u32, of_peer: ?PeerId) void {
            const ask: Ask = .init(group, index);
            const Cancel = struct {
                node: *Self,
                kept: ?PeerId,
                token: ?@FieldType(Self, "promises").Value = null,

                fn promise(cancel: *@This(), peer: PeerId, timer: @FieldType(Self, "promises").Value) void {
                    if (cancel.kept != null and cancel.kept.? == peer) {
                        cancel.token = timer;
                    } else _ = cancel.node.timers.cancel(timer);
                }

                fn tried(_: void, _: PeerId, _: Timestamp) void {}
            };
            if (of_peer) |peer| {
                if (self.promises.remove(&self.accounts, ask, peer)) |timer| _ = self.timers.cancel(timer);
                return;
            }
            self.tried.removeAsk(&self.accounts, ask, {}, Cancel.tried);
            var cancel: Cancel = .{ .node = self, .kept = self.probeClaimant(&group, index) };
            self.promises.removeAsk(&self.accounts, ask, &cancel, Cancel.promise);
            if (cancel.token) |timer| {
                self.promises.insert(&self.accounts, ask, cancel.kept.?, timer) catch {
                    _ = self.timers.cancel(timer);
                };
            }
            self.dropOfferList(ask);
            _ = self.dropAsked(ask);
            if (self.retry_armed.remove(ask)) |timer| _ = self.timers.cancel(timer);
            if (self.last_resort_armed.remove(ask)) |timer| _ = self.timers.cancel(timer);
            self.asked_parked.removeKey(.{ group, index });
            self.pairs.clearOffered(&group, index);
        }

        /// Closes every promise of the first `n` indices of `group`:
        /// nobody owes us chunks of it (`close_promises_of_group`).
        pub fn closeGroupPromises(self: *Self, group: GroupId, n: u32) void {
            const Cancel = struct {
                fn promise(node: *Self, _: PeerId, timer: @FieldType(Self, "promises").Value) void {
                    _ = node.timers.cancel(timer);
                }
            };
            for (0..@min(n, max_bitmap_bits)) |index| {
                self.promises.removeAsk(&self.accounts, .init(group, @intCast(index)), self, Cancel.promise);
            }
        }
    };
}

test {
    _ = @import("pull_test.zig");
}
