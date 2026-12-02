//! Pull: offers, asks, promises and parks (seacast.md 4.3 to 4.5, 4.10;
//! seacast-lite.md 6).
//!
//! An ask has one retry timer, one last-resort timer and, for each peer it
//! was written to, one promise timer (rule R2): arming one again keeps the
//! sooner, and an ask whose timer has no room is not made. What a peer has
//! this node keep or send for it is counted against its node, not its
//! connection (rules R10, R11).
//!
//! One ask of a `(group, index)` is out at a time (`state.Reservation`):
//! with one peer, charged to its node, with the bytes of its answer kept
//! free where answers wait for their verdict. A retry follows it: while it
//! waits unwritten within its window, or its promise is open, no other peer
//! is asked for the index; an ask that ran out unwritten is taken out of
//! its peer's queue before the index is another's. This is stricter than
//! seacast-lite.md 6.1, which moves on at `IWANT_WINDOW` with the promise
//! still open.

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
const ServeCredit = message.ServeCredit;
const Want = message.Want;
const rng_mod = @import("rng.zig");
const host = @import("host.zig");
const state = @import("state.zig");
const Group = state.Group;
const PairKey = state.PairKey;
const PeerSet = state.PeerSet;
const Reservation = state.Reservation;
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

/// The standing requests, and the probes that waited, one arriving chunk
/// answers at once. The rest are answered by `advance`, which is due at
/// once for them, within its budget.
pub const standing_burst: usize = 8;

/// The indices one call clears of standing requests past a group's count
/// before it leaves the rest to `advance`.
pub const beyond_burst: u32 = 64;

/// What a retry waits past `IWANT_WINDOW` before an offer first asked for
/// at `START_DELAY` is taken up.
const start_slack: Duration = 1000;

/// Which announcers of an ask may be asked.
const Free = enum {
    /// Those not parked.
    unparked,
    /// Those not parked that an ask of ours is not stuck with: one that
    /// waits in the peer's queue, unwritten, starts no promise, and nothing
    /// tells when it will be written.
    live,
    /// Those not yet asked while parked.
    unasked,
};

/// A count of answers served, made at zero if its key had none: `fresh`
/// then, and taken back if nothing is counted under it (rule R10).
const Count = struct { value: *u32, fresh: bool };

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

        /// The host tells that the link of the connection `handle` names
        /// is slow, or no longer is. Kept until the connection closes;
        /// read only under `link_adaptive`.
        pub fn setLinkSlow(self: *Self, handle: types.GenerationPeerId, slow: bool) void {
            const peer = self.slots.resolve(handle) orelse return;
            self.slots.getMut(peer).?.slow = slow;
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
            const kept = self.kept_parks.get(.{ slot.node_id, group.* }) orelse return false;
            return kept.state == .parked and now < kept.until;
        }

        /// The strikes on the record of the node whose account is in
        /// `slot`, as of `now` (`NodeConfig.unreliable_strikes`).
        fn strikesIn(self: *const Self, slot: u32, now: Timestamp) u8 {
            if (self.config.unreliable_strikes == 0) return 0;
            if (slot >= self.accounts.recs.cap or !self.accounts.recs.live[slot]) return 0;
            return self.accounts.recs.slots[slot].value.strikesAt(now, self.config.strike_decay);
        }

        /// Whether the node whose account is in `slot` is unreliable now:
        /// it was parked for `unreliable_strikes` groups and its record
        /// has not decayed.
        fn doubted(self: *const Self, slot: u32, now: Timestamp) bool {
            const threshold = self.config.unreliable_strikes;
            return threshold != 0 and strikesIn(self, slot, now) >= threshold;
        }

        /// The strikes on the record of `peer`'s node now.
        pub fn strikesOf(self: *const Self, peer: PeerId, now: Timestamp) u8 {
            if (!self.slots.contains(peer)) return 0;
            return strikesIn(self, self.accounts.bound(peer) orelse return 0, now);
        }

        /// Whether `peer`'s node is unreliable now.
        pub fn unreliable(self: *const Self, peer: PeerId, now: Timestamp) bool {
            if (!self.slots.contains(peer)) return false;
            return doubted(self, self.accounts.bound(peer) orelse return false, now);
        }

        /// `peer`'s node is parked for a group it was not parked for: a
        /// strike on its record. Never for a second promise of a group
        /// it is parked for already, so that a node that ended a group
        /// it was asked for whole has one strike of it.
        pub fn strike(self: *Self, peer: PeerId, now: Timestamp) void {
            const threshold = self.config.unreliable_strikes;
            const slot = self.accounts.bound(peer) orelse return;
            self.accounts.at(slot).strike(now, self.config.strike_decay, threshold *| 2);
        }

        fn stopped(self: *const Self, group: *const GroupId) bool {
            const record = self.groups.get(group) orelse return false;
            return record.stop_pull orelse false;
        }

        /// A group whose asks could not be made now is the next
        /// heartbeat's. With no room to say so the group's record says
        /// it, and the heartbeat's pass over the groups finds it there;
        /// with no record either the node says it, and the heartbeat
        /// looks the offers through for the groups that have none
        /// (`gossip.zig` `recoverHeld`).
        pub fn holdGroup(self: *Self, group: GroupId) void {
            _ = self.held_groups.insert(group) catch {
                if (self.groups.getMut(&group)) |record| {
                    record.asks_held = true;
                } else self.held_lost = true;
            };
        }

        /// The asks of `group`'s ledger are due: `advance` walks them
        /// from the first, in steps (rule R9). A walk under way is not
        /// begun again: it goes on to the last index, and another follows
        /// it, so that asks which fall due again and again keep neither
        /// the later indices nor the other groups waiting.
        pub fn retryGroup(self: *Self, group: GroupId, record: *Group) void {
            assert(self.groups.get(&group).? == record);
            if (record.asks_next == null) record.asks_next = 0 else record.asks_again = true;
            _ = self.busy.insert(group) catch {
                record.asks_next = null;
                record.asks_again = false;
                holdGroup(self, group);
            };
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
        pub fn onOffer(self: *Self, peer: PeerId, have: *const Have, now: Timestamp, catalog: Catalog) []const Ask {
            self.tick(now);
            const asks = &self.asks_scratch;
            asks.clear();
            const none: []const Ask = &.{};
            const g = have.group;
            const params = D.params(catalog, g.type_id) orelse return none;
            if (!self.slots.contains(peer) or self.ended(&g)) return none;
            // An offer naming an index the group does not have is ignored
            // and counts against its sender (seacast-lite.md 8.2).
            if (!self.validHave(have)) {
                self.penalise(peer, .invalid_have_bitmap);
                return none;
            }
            if (!self.admitGroup(peer, &g)) return none;

            const interest = self.groups.bits(&g, .interest) orelse D.ownInterest(catalog, &g);
            const mine = self.groups.bits(&g, .mine) orelse Bitmap.empty;
            const offered = have.bits.toBitmap();
            // Nothing is kept of an offer that names nothing this node
            // wants.
            const wanted = (offered.bitAnd(&interest).andNot(&mine).finite() orelse return none);
            if (wanted.isEmpty()) return none;
            const record = self.groups.rec(g) catch return none;
            if (record.known_at == null) record.known_at = now;
            const known_at = record.known_at.?;

            // Over the IHAVE limits the offer is recorded and nothing is
            // done per index: what it lets the node ask for is the next
            // heartbeat's (seacast-lite.md 4.4).
            const key: PairKey = .{ peer, g };
            if (self.overIhaveLimits(peer)) {
                const held = self.pairs.offered(key) orelse Bitmap.empty;
                self.pairs.setOffered(key, held.bitOr(&wanted.toBitmap())) catch return none;
                self.pairs.setOfferAt(key, now) catch {};
                holdGroup(self, g);
                return none;
            }

            if (now -| known_at < params.start_delay) {
                // Recorded, and first asked for once the delay has run
                // (seacast.md 4.3 `deferred_offers`).
                const due = known_at +| params.start_delay +| start_slack;
                var early = wanted.iterator();
                while (early.next()) |i| {
                    const ask: Ask = .init(g, i);
                    // A retry is armed for an offer its node is charged
                    // for, and no other (rule R10): the rest are the next
                    // heartbeat's.
                    if (self.addOffer(ask, peer, now)) {
                        self.armRetry(ask, due, now) catch holdGroup(self, g);
                    } else holdGroup(self, g);
                }
                return none;
            }

            const auth = D.authenticable(catalog, &g);
            const candidates = &self.candidates_scratch;
            candidates.clear();
            var indices = wanted.iterator();
            while (indices.next()) |i| {
                const ask: Ask = .init(g, i);
                _ = self.addOffer(ask, peer, now);
                if (!auth) record.asks_gated = true;
                if (self.gated(ask) or !auth) continue;
                if (self.tiedToRoot(peer, ask)) continue;
                if (self.parked(peer, &g, now)) {
                    self.lastResort(ask, now, catalog);
                    continue;
                }
                if (self.outstanding(peer, ask)) {
                    // Another request of ours for the chunk waits with
                    // the peer, which is no ask on record: the offer is
                    // taken up when the group's timer fires.
                    if (!self.reserved.containsKey(ask)) {
                        retryLater(self, ask, now +| self.config.scaledIwantWindow() +| self.config.retry_slack, now);
                    }
                    continue;
                }
                candidates.push(ask) catch unreachable;
            }

            rng_mod.shuffle(&self.rng, Ask, candidates.slice());
            for (candidates.constSlice()) |ask| {
                if (self.overIhaveLimits(peer)) {
                    const place: GroupIndex = .{ ask.group, ask.index };
                    if (self.held_back.hasRoom(place)) {
                        _ = self.held_back.put(place, ask) catch unreachable;
                    } else holdGroup(self, g);
                } else if (overShare(self, ask, peer, now, catalog)) {
                    // An unreliable node is given its share at first
                    // contact too, not all it offers: the rest are asked
                    // of it at its first chunk (`noteProven`), or of the
                    // next to offer.
                    record.asks_kept = true;
                    retryLater(self, ask, now +| self.config.scaledIwantWindow() +| self.config.retry_slack, now);
                } else if (self.mayAsk(ask, peer, now, catalog)) {
                    asks.push(ask) catch unreachable;
                    if (self.accounts.bound(peer)) |account| self.accounts.at(account).ihave_asked +|= 1;
                }
            }
            assert(asks.len <= candidates.len);
            return asks.constSlice();
        }

        /// Whether `peer`'s node is unreliable, has proved nothing of the
        /// ask's group and has its share of the group's asks, the ask
        /// not being its own already.
        fn overShare(self: *const Self, ask: Ask, peer: PeerId, now: Timestamp, catalog: Catalog) bool {
            if (!self.unreliable(peer, now) or providerClass(self, &ask.group, peer, now) == 0) return false;
            if (self.reserved.containsKey(ask)) return false;
            return spreadLoad(self, &ask.group, peer, now) >= unprovenShare(self, &ask.group, peer, catalog);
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

        fn countOf(self: *Self, key: @FieldType(Self, "serve_count").Key) ?Count {
            const fresh = !self.serve_count.containsKey(key);
            // A count the node had not is charged to it (rule R10).
            if (fresh) {
                if (!self.serve_count.hasRoom(key)) return null;
                self.accounts.chargeNode(key[0], .served) catch return null;
            }
            const value = self.serve_count.getOrPut(key, 0) catch unreachable;
            assert(!fresh or value.* == 0);
            return .{ .value = value, .fresh = fresh };
        }

        fn dropCount(self: *Self, key: @FieldType(Self, "serve_count").Key) void {
            if (self.serve_count.remove(key) == null) return;
            self.accounts.releaseNode(key[0], .served);
        }

        fn uncount(self: *Self, key: @FieldType(Self, "serve_count").Key, count: Count) void {
            if (count.fresh and count.value.* == 0) dropCount(self, key);
        }

        /// The frame has no more parts: an ask of a chunk its asker
        /// claimed, which no part of the frame probed with a probe its
        /// exemption was open to, counts against the asker (seacast.md
        /// 4.5). Not for a group whose probes were more than are kept
        /// between the parts: nothing of that group is held against the
        /// sender.
        pub fn settleFrameProbes(self: *Self, peer: PeerId, probes: *const host.FrameProbes) void {
            for (probes.suspect.constSlice()) |*suspect| {
                if (suspect.inconclusive) continue;
                var bits = suspect.bits;
                for (probes.probed.constSlice()) |*probed| {
                    if (!probed.group.eql(&suspect.group)) continue;
                    bits = bits.toBitmap().andNot(&probed.bits.toBitmap()).finite().?;
                }
                var asked = bits.iterator();
                while (asked.next()) |_| self.penalise(peer, .asked_for_claimed_chunk);
            }
        }

        /// The index of `want`, a probe, that the exemption of `peer`'s
        /// probe of the group is open to now: the first we claim, against
        /// a claim written to the peer under the group's record, while no
        /// probe of the group from it was answered and none of another
        /// index is kept (seacast.md 4.6 `probe_of_claim`; rule R11).
        fn openProbe(self: *const Self, peer: PeerId, want: *const Want) ?u32 {
            assert(want.probe);
            const pair: PairKey = .{ peer, want.group };
            const record = self.groups.get(&want.group) orelse return null;
            if (!self.pairs.claimSent(pair, record.generation) or self.pairs.probeServed(pair)) return null;
            const waiting: ?u32 = if (self.probe_waiting_of.get(pair)) |index| index.* else null;
            var indices = want.bits.iterator();
            while (indices.next()) |idx| {
                if (waiting != null and waiting.? != idx) continue;
                if (self.groups.hasBit(&want.group, .mine, idx)) return idx;
            }
            return null;
        }

        /// Whether the frame can keep an answer at every place in
        /// `filled`, of the chunk at `group`, for its later parts.
        fn remembers(probes: *const host.FrameProbes, group: *const GroupId, filled: *const host.Projected) bool {
            var fresh: usize = @intFromBool(!probes.keeps(.answered, group));
            for (filled.constSlice(), 0..) |*across, at| {
                if (across[0].eql(group) or probes.keeps(.answered, &across[0])) continue;
                const repeated = for (filled.constSlice()[0..at]) |*before| {
                    if (before[0].eql(&across[0])) break true;
                } else false;
                fresh += @intFromBool(!repeated);
            }
            return fresh <= probes.free(.answered);
        }

        fn uncountOne(self: *Self, key: @FieldType(Self, "serve_count").Key) void {
            const count = self.serve_count.getMut(key) orelse return;
            count.* -|= 1;
            if (count.* == 0) dropCount(self, key);
        }

        /// The answer to `peer` at `(group, index)` is not written: what
        /// it was counted for is given back, and the exemption of the
        /// probe it answered is open again (rule R11). `at_once`: no
        /// queue took it, in the call that counted it.
        pub fn refundAnswer(
            self: *Self,
            peer: PeerId,
            group: GroupId,
            index: u32,
            credit: ServeCredit,
            at_once: bool,
        ) void {
            if (!credit.any()) return;
            const slot = self.slots.get(peer) orelse return;
            const node_id = slot.node_id;
            if (credit.group) uncountOne(self, .{ node_id, groupServeKey(&group) });
            if (self.chunks.get(.{ group, index })) |chunk| {
                if (credit.chunk) uncountOne(self, .{ node_id, chunk.cached_id });
                if (credit.probe) {
                    if (self.takeProbeAnswer(peer, chunk.group, chunk.index)) |claim| {
                        self.pairs.clearProbeServed(.{ peer, claim.group });
                    }
                }
            }
            if (at_once and credit.beat) {
                if (self.accounts.bound(peer)) |account| {
                    const served = &self.accounts.at(account).served_now;
                    served.* -|= 1;
                }
            }
        }

        /// `peer`'s connection closes: the answers that wait for its
        /// writer are not written, and what they were counted for is given
        /// back to its node, which another connection of it may then be
        /// served (rule R11). One pass over the peer's lanes and its ring
        /// of single chunks, each of a fixed size. Before the connection's
        /// record goes.
        pub fn refundQueued(self: *Self, peer: PeerId) void {
            assert(self.slots.contains(peer));
            const q = self.sends.queue.get(peer) orelse return;
            assert(q.len() <= q.max_entries);
            var urgent = q.urgent.iterator();
            while (urgent.next()) |waiting| refundWaiting(self, peer, &waiting.item);
            for (q.normal.constSlice()) |*waiting| refundWaiting(self, peer, &waiting.item);
            var owed = q.owed_single_answers.iterator();
            while (owed.next()) |single| self.refundAnswer(peer, single.group, single.index, single.credit, false);
        }

        fn refundWaiting(self: *Self, peer: PeerId, item: *const Queued) void {
            switch (item.*) {
                .chunk => |queued| self.refundAnswer(peer, queued.group, queued.index, queued.credit, false),
                .control => {},
            }
        }

        /// Queues the answer to `peer` at `(group, index)`, or owes it,
        /// with what it was counted for: taken back at once if neither
        /// takes it, or if the answer is owed already (seacast.md 4.5;
        /// rule R11). Returns whether it waits to be written.
        pub fn giveAnswer(self: *Self, peer: PeerId, group: GroupId, index: u32, credit: ServeCredit) bool {
            if (self.resolveChunk(&group, index) == null) {
                self.refundAnswer(peer, group, index, credit, true);
                return false;
            }
            var kept = credit;
            kept.beat = false;
            const item: Queued = .{ .chunk = .{ .group = group, .index = index, .solicited = true, .credit = kept } };
            if (self.enqueue(peer, item, false)) return true;
            // One not owed is counted (`dropped_answers`).
            const owed = self.sends.oweAnswerFor(peer, group, index, self.singleChunk(&group), kept) catch {
                self.refundAnswer(peer, group, index, credit, true);
                return false;
            };
            switch (owed) {
                .kept => {},
                .merged => self.refundAnswer(peer, group, index, credit, true),
                .displaced => |old| {
                    if (self.sends.liveEpoch(&old.group, old.epoch)) {
                        self.refundAnswer(peer, old.group, old.index, old.credit, false);
                    }
                },
            }
            return true;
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
        ///
        /// `probes`: what the frame's parts probed and asked so far, which
        /// this part adds to (`Node.onFramePart`). A probe is answered
        /// past what its asker holds only against a claim written to it
        /// (rule R11); one from a peer no claim was written to is served
        /// as any ask is. An ask the frame marks as a probe is never held
        /// against its asker.
        pub fn onWant(
            self: *Self,
            peer: PeerId,
            wants: []const Want,
            probes: *host.FrameProbes,
            now: Timestamp,
            catalog: Catalog,
        ) []const GroupIndex {
            assert(wants.len <= max_entry_control);
            self.tick(now);
            const answers = &self.answers_scratch;
            answers.clear();
            const credits = &self.credits_scratch;
            credits.clear();
            const slot = self.slots.get(peer) orelse return answers.constSlice();
            const node_id = slot.node_id;
            assert(self.frame_ids.isEmpty());
            defer self.frame_ids.clear();
            // The indices answered in this frame, by group.
            const Taken = struct { group: GroupId, bits: Bitmap };
            var taken: InlineVec(Taken, max_entry_control) = .{};
            // A probe marks its chunk for the frame's other asks of it
            // only where its exemption is open: one a group.
            for (wants) |*want| {
                if (!want.probe or probes.any(.probed, &want.group)) continue;
                if (openProbe(self, peer, want)) |idx| probes.noteIndex(.probed, &want.group, idx);
            }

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
                    const marked = want.probe or probes.has(.probed, &g, idx);
                    const flagged = marked and
                        claim_sent and self.groups.hasBit(&g, .mine, idx) and
                        !self.pairs.probeServed(pair) and (waiting == null or waiting.? == idx);
                    if (flagged) probes.noteIndex(.probed, &g, idx);
                    if (peer_claimed and !flagged) {
                        // Held against the asker at the frame's end,
                        // unless a part of the frame probes the chunk
                        // with a probe its exemption is open to: a probe
                        // mark alone excuses nothing.
                        probes.noteIndex(.suspect, &g, idx);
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
                    const claim: types.GroupToken = .{
                        .group = g,
                        .generation = if (self.groups.get(&g)) |record| record.generation else 0,
                    };
                    const chosen: ?usize = if (self.frame_ids.get(id)) |at| at.* else null;
                    if (chosen != null or probes.has(.answered, &g, idx)) {
                        if (flagged and self.pairs.hasRoom(pair)) {
                            if (self.addProbeAnswer(peer, chunk.group, chunk.index, claim)) |_| {
                                self.pairs.setProbeServed(pair) catch unreachable;
                                if (chosen) |at| credits.slice()[at].probe = true;
                            } else |_| {}
                        }
                        continue;
                    }
                    if (!flagged and self.unwanted.containsKey(.{ peer, id })) continue;
                    const chunk_key = .{ node_id, id };
                    const group_key = .{ node_id, groupServeKey(&g) };
                    const sent = if (self.serve_count.get(chunk_key)) |times| times.* else 0;
                    if (sent >= self.config.gossip_retransmission) continue;
                    // An answer whose counts cannot be kept is not given:
                    // the limits would not hold. And no count is made
                    // for an answer that is not given (rule R10).
                    if (answers.isFull() or !self.frame_ids.hasRoom(id)) continue;
                    // Nor one the frame's later parts could not be told
                    // of: it would be given, and counted, again.
                    const filled = D.project(catalog, chunk);
                    if (probes.more and !remembers(probes, &g, &filled)) continue;
                    if (flagged and !self.pairs.hasRoom(pair)) continue;
                    const counted = !flagged and !(self.pairs.offeredTo(pair) orelse Bitmap.empty).has(idx);
                    if (counted and self.servedNow(peer) >= self.config.max_served_per_heartbeat) continue;
                    const per_chunk = countOf(self, chunk_key) orelse continue;
                    const per_group: ?Count = if (limited) countOf(self, group_key) orelse {
                        uncount(self, chunk_key, per_chunk);
                        continue;
                    } else null;
                    // The answer and its one pass of the write's filter
                    // together, or neither.
                    const taken_up = if (flagged)
                        if (self.addProbeAnswer(peer, chunk.group, chunk.index, claim)) |_| true else |_| false
                    else
                        !counted or self.noteServed(peer);
                    if (!taken_up) {
                        if (per_group) |total| uncount(self, group_key, total);
                        uncount(self, chunk_key, per_chunk);
                        continue;
                    }
                    if (flagged) self.pairs.setProbeServed(pair) catch unreachable;
                    per_chunk.value.* +|= 1;
                    if (per_group) |total| total.value.* +|= 1;
                    _ = self.frame_ids.put(id, answers.len) catch unreachable;
                    answers.push(place) catch unreachable;
                    credits.push(.{
                        .chunk = true,
                        .group = per_group != null,
                        .probe = flagged,
                        .beat = !flagged and counted,
                    }) catch unreachable;
                    answered.bits.set(idx);
                    // Answered once a frame, whichever of its parts and
                    // of the chunk's places asks for it again.
                    probes.noteIndex(.answered, &g, idx);
                    for (filled.constSlice()) |across| probes.noteIndex(.answered, &across[0], across[1]);
                }
            }
            // One answer an id, and one id an answer.
            assert(self.frame_ids.len() == answers.len and credits.len == answers.len);
            return answers.constSlice();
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
        fn countStanding(
            self: *Self,
            peer: PeerId,
            group: GroupId,
            index: u32,
            routed: bool,
            params: *const TypeParams,
            catalog: Catalog,
        ) ?ServeCredit {
            const slot = self.slots.get(peer) orelse return null;
            const pair: PairKey = .{ peer, group };
            if (self.pairs.hasBits(pair).has(index)) return null;
            // What this node serves is looked at when it serves: a request
            // from before the group's gate opened is not answered past it.
            const serving = servingOf(self, peer, &group, catalog);
            if (outside(self, &serving, &group, index, routed)) return null;
            const limited = params.serve_limit != std.math.maxInt(usize);
            if (limited and self.servedOf(peer, &group) >= params.serve_limit) return null;
            const counted = !(self.pairs.offeredTo(pair) orelse Bitmap.empty).has(index);
            if (counted and self.servedNow(peer) >= self.config.max_served_per_heartbeat) return null;
            const group_key = .{ slot.node_id, groupServeKey(&group) };
            const per_group: ?Count = if (limited) countOf(self, group_key) orelse return null else null;
            if (counted and !self.noteServed(peer)) {
                if (per_group) |total| uncount(self, group_key, total);
                return null;
            }
            if (per_group) |total| total.value.* +|= 1;
            return .{ .group = per_group != null, .beat = counted };
        }

        fn sendAnswer(
            self: *Self,
            peer: PeerId,
            group: GroupId,
            index: u32,
            credit: ServeCredit,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            _ = self.giveAnswer(peer, group, index, credit);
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
        /// 4.5 `serve_standing`): `standing_burst` of them now, the rest
        /// by `advance`, which is due at once for them (`runStanding`). A
        /// request whose asker's place for the group has run out is not
        /// answered.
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
                const waited = self.removeStanding(group, index, q);
                assert(waited and !self.standing.contains(key, q));
                const routed = self.removeRoutedStanding(group, index, q);
                if (!self.slots.contains(q) or self.wantLapsed(q, &group, now)) continue;
                if (countStanding(self, q, group, index, routed, params, catalog)) |credit| {
                    sendAnswer(self, q, group, index, credit, now, catalog);
                }
            }
            if (self.standing.containsKey(key)) self.standing_due +%= 1;
        }

        /// What an arriving chunk left of the standing requests and of the
        /// probes that waited for it is answered, while `budget` lasts.
        pub fn runStanding(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) void {
            if (self.standing_done == self.standing_due or budget.* == 0) return;
            if (self.standing_lap == null) {
                self.standing_lap = self.standing_due;
                self.standing_phase = 0;
            }
            assert(self.standing_lap.? != self.standing_done and self.standing_phase < 2);
            if (self.standing_phase == 0) {
                if (!self.serveStandingStep(.prompt, budget, now, catalog)) return;
                self.standing_phase = 1;
            }
            if (budget.* == 0) return;
            if (!serveProbesStep(self, budget, now, catalog)) return;
            self.standing_phase = 0;
            self.standing_done = self.standing_lap.?;
            self.standing_lap = null;
        }

        /// The requests an arriving chunk left waiting are answered, a
        /// unit of `budget` an entry seen or an answer given: by
        /// `advance` at once (`runStanding`), and by the heartbeat's
        /// upkeep. Returns whether every request was seen.
        pub fn serveStandingStep(self: *Self, which: collections.Pass, budget: *u32, now: Timestamp, catalog: Catalog) bool {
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
                    var served: u32 = 0;
                    for (row, node.slots.live_words, 0..) |*word, live, w| {
                        var waiting = collections.wordBits(w, word.* & live);
                        while (waiting.next()) |q| {
                            // The first is answered whatever is left of
                            // the budget: a call goes forward. The rest
                            // of the row is another pass's.
                            if (served > 0 and step.budget.* == 0) {
                                node.standing_due +%= 1;
                                return true;
                            }
                            served += 1;
                            word.* &= ~(@as(u64, 1) << @intCast(q % 64));
                            node.accounts.release(q, .standing);
                            const routed = node.removeRoutedStanding(group, index, q);
                            const lapsed = node.wantLapsed(q, &group, step.now);
                            if (!lapsed) {
                                if (countStanding(node, q, group, index, routed, params, step.catalog)) |credit| {
                                    sendAnswer(node, q, group, index, credit, step.now, step.catalog);
                                }
                            }
                            charge(step.budget, 1);
                        }
                    }
                    return true;
                }
            };
            const step: Step = .{ .node = self, .budget = budget, .now = now, .catalog = catalog };
            return self.standing.sweep(which, budget, step, Step.keep);
        }

        /// As a claimant: answers the probes that waited for a chunk now
        /// stored, as `onWant` answers a probe, with its one exemption
        /// (seacast.md 4.6 `serve_waiting_probe`): `standing_burst` of
        /// them now, the rest by `advance`, which is due at once for them.
        pub fn serveWaitingProbe(self: *Self, group: GroupId, index: u32, now: Timestamp, catalog: Catalog) void {
            const key: GroupIndex = .{ group, index };
            if (!self.probe_waiting.containsKey(key)) return;
            if (self.resolveChunk(&group, index) == null) return;
            for (0..standing_burst) |_| {
                var waiting = self.probe_waiting.iterator(key);
                const q = waiting.next() orelse break;
                if (self.takeProbeWaiting(q, group) == null) {
                    // Not on record by its asker: it goes all the same.
                    _ = self.probe_waiting.remove(key, q);
                    continue;
                }
                serveProbe(self, q, group, index, now, catalog);
            }
            if (self.probe_waiting.containsKey(key)) self.standing_due +%= 1;
        }

        /// The answer to `q`'s probe of our claim of `group`, which waited
        /// for the chunk at `index`: given once, against a claim written
        /// to it under the group's record of now.
        fn serveProbe(self: *Self, q: PeerId, group: GroupId, index: u32, now: Timestamp, catalog: Catalog) void {
            assert(!self.probe_waiting_of.containsKey(.{ q, group }));
            assert(!self.probe_waiting.contains(.{ group, index }, q));
            const params = D.params(catalog, group.type_id) orelse return;
            const chunk = self.resolveChunk(&group, index) orelse return;
            const record = self.groups.get(&group) orelse return;
            const pair: PairKey = .{ q, group };
            const slot = self.slots.get(q) orelse return;
            if (self.pairs.probeServed(pair) or !self.pairs.claimSent(pair, record.generation)) return;
            const limited = params.serve_limit != std.math.maxInt(usize);
            if (limited and self.servedOf(q, &group) >= params.serve_limit) return;
            if (!self.pairs.hasRoom(pair)) return;
            const group_key = .{ slot.node_id, groupServeKey(&group) };
            const per_group: ?Count = if (limited) countOf(self, group_key) orelse return else null;
            const claim: types.GroupToken = .{ .group = group, .generation = record.generation };
            _ = self.addProbeAnswer(q, chunk.group, chunk.index, claim) catch {
                if (per_group) |total| uncount(self, group_key, total);
                return;
            };
            self.pairs.setProbeServed(pair) catch unreachable;
            if (per_group) |total| total.value.* +|= 1;
            sendAnswer(self, q, group, index, .{ .group = per_group != null, .probe = true }, now, catalog);
        }

        /// `advance`'s part of `serveWaitingProbe`: the probes an arriving
        /// chunk left waiting are answered, a unit of `budget` an entry
        /// seen. Returns whether every one was seen.
        fn serveProbesStep(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) bool {
            const Step = struct {
                node: *Self,
                budget: *u32,
                now: Timestamp,
                catalog: Catalog,

                fn keep(step: @This(), key: *const GroupIndex, row: []u64) bool {
                    const node = step.node;
                    if (node.resolveChunk(&key[0], key[1]) == null) return true;
                    var served: u32 = 0;
                    for (row, 0..) |*word, w| {
                        var waiting = collections.wordBits(w, word.*);
                        while (waiting.next()) |q| {
                            if (served > 0 and step.budget.* == 0) {
                                node.standing_due +%= 1;
                                return true;
                            }
                            served += 1;
                            word.* &= ~(@as(u64, 1) << @intCast(q % 64));
                            const held = node.probe_waiting_of.remove(.{ q, key[0] });
                            if (held != null) node.accounts.release(q, .probe_waiting);
                            if (held != null and node.slots.contains(q)) {
                                serveProbe(node, q, key[0], key[1], step.now, step.catalog);
                            }
                            charge(step.budget, 1);
                        }
                    }
                    return true;
                }
            };
            const step: Step = .{ .node = self, .budget = budget, .now = now, .catalog = catalog };
            return self.probe_waiting.sweep(.prompt, budget, step, Step.keep);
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
                // Never below what a decode takes: the slow link may be
                // the last that can give it.
                cap = @max(shape.k, types.share(shape.n, pct));
            } else {
                const offered = self.pairs.offered(.{ peer, group.* }) orelse Bitmap.empty;
                const count: u32 = if (offered.isUnbounded()) max_bitmap_bits else offered.popcount();
                cap = @max(1, types.share(count, pct));
            }
            const mine = self.groups.bits(group, .mine) orelse Bitmap.empty;
            const held: u32 = if (mine.isUnbounded()) cap else mine.popcount();
            return held +| record.asks_open >= cap;
        }

        /// The bytes kept free for the answer to an ask of type `t`: the
        /// most a frame of the type takes, by its codec, or `chunk_bytes`
        /// where the codec gives none.
        fn replyBytes(self: *const Self, t: TypeId, catalog: Catalog) usize {
            const bound = D.maxFrameLen(catalog, t) orelse self.config.chunk_bytes;
            return std.math.clamp(bound, 1, Reservation.max_bytes);
        }

        /// When the one ask of `ask` that is out stops keeping its index
        /// from another peer: the end of its window while it waits
        /// unwritten or its promise has closed, and no sooner than its
        /// promise's end while that is open. Null: none keeps it. One
        /// that was written and ran out goes here, with its charge. One
        /// that ran out unwritten stays with its peer, whose writer has
        /// not taken it, until the index is asked of another (`askOut`).
        fn askUntil(self: *Self, ask: Ask, now: Timestamp, catalog: Catalog) ?Timestamp {
            const held = self.reserved.getMut(ask) orelse return null;
            if (held.held.state == .verifying) return now +| self.config.scaledIwantWindow();
            if (self.slots.resolve(held.peer)) |q| {
                if (held.held.state == .promised) {
                    if (self.promises.contains(ask, q)) return @max(held.deadline, now +| 1);
                    // Closed with the place empty: the answer has what
                    // is left of the ask's window from its write.
                    held.held.state = .written;
                    const waited = if (D.params(catalog, ask.group.type_id)) |params| params.promise else 0;
                    const written = held.deadline -| waited;
                    held.deadline = @min(held.deadline, written +| self.config.scaledIwantWindow());
                }
                if (now < held.deadline) return held.deadline;
                if (held.held.state == .queued and self.sends.askWaiting(q, ask)) return null;
            }
            const gone = self.releaseAsk(ask);
            assert(gone);
            return null;
        }

        /// `askUntil`, and an ask that ran out unwritten is taken out of
        /// its peer's queue and goes with its charge: before another is
        /// made, so that no index is asked of two (rule R10).
        fn askOut(self: *Self, ask: Ask, now: Timestamp, catalog: Catalog) ?Timestamp {
            if (askUntil(self, ask, now, catalog)) |until| return until;
            const held = self.reserved.get(ask) orelse return null;
            assert(held.held.state == .queued and now >= held.deadline);
            if (self.slots.resolve(held.peer)) |q| self.sends.cancelAsks(q, ask.group, &.singleton(ask.index));
            const gone = self.releaseAsk(ask);
            assert(gone and !self.reserved.containsKey(ask));
            return null;
        }

        /// Whether `peer` could be given an ask of `ask` now, as far as
        /// its node's shares, its link and the room its answer would wait
        /// in go.
        fn eligible(self: *const Self, ask: Ask, peer: PeerId, catalog: Catalog) bool {
            if (!self.accounts.hasRoom(peer, .asked) or !self.tried.hasRoom(&self.accounts, ask, peer)) return false;
            if (self.linkSlow(peer) and asksReachShare(self, &ask.group, peer, catalog)) return false;
            return verifyRoom(self, peer, replyBytes(self, ask.group.type_id, catalog));
        }

        /// Whether an ask for `ask` may be sent to `peer` now, which
        /// reserves it and arms its one retry (seacast-lite.md 6.1
        /// `may_ask(a, p)`). Not while an ask of the index is out, with
        /// whatever peer. An ask that cannot be reserved, or whose retry
        /// has no timer, is not made: nothing would stop its repeat. The
        /// next heartbeat takes its group up again.
        pub fn mayAsk(self: *Self, ask: Ask, peer: PeerId, now: Timestamp, catalog: Catalog) bool {
            if (!self.slots.contains(peer) or self.ended(&ask.group)) return false;
            if (askOut(self, ask, now, catalog) != null) return false;
            const window = self.config.scaledIwantWindow();
            const bytes = replyBytes(self, ask.group.type_id, catalog);
            if (!self.reserved.hasRoom(ask) or !self.accounts.hasRoom(peer, .asked)) {
                holdGroup(self, ask.group);
                return false;
            }
            // Nor, of a peer on a slow link, one for an index past what
            // the node lacks to decode.
            if (self.linkSlow(peer) and asksReachShare(self, &ask.group, peer, catalog)) {
                holdGroup(self, ask.group);
                return false;
            }
            if (!self.tried.hasRoom(&self.accounts, ask, peer)) {
                holdGroup(self, ask.group);
                return false;
            }
            // An ask past what may be outstanding, or to a node past those
            // the group's asks are spread over, is its group's retry's.
            const room = askRoom(self, &ask.group, bytes) and verifyRoom(self, peer, bytes);
            if (!room or !spreadTakes(self, &ask.group, peer, now)) {
                retryLater(self, ask, now +| window +| self.config.retry_slack, now);
                return false;
            }
            self.armRetry(ask, now +| window +| self.config.retry_slack, now) catch {
                holdGroup(self, ask.group);
                return false;
            };
            self.tried.insert(&self.accounts, ask, peer, now) catch {
                holdGroup(self, ask.group);
                return false;
            };
            self.reserveAsk(ask, peer, bytes, now +| window) catch {
                _ = self.tried.remove(&self.accounts, ask, peer);
                holdGroup(self, ask.group);
                return false;
            };
            assert(self.reservedFor(ask).? == peer and self.tried.get(ask, peer).? == now);
            assert(self.retry_armed.containsKey(ask));
            noteSpread(self, &ask.group, peer, now);
            return true;
        }

        /// An ask made of `peer` found no room in its queue: it is out no
        /// more, and its group's retry takes it up.
        fn unask(self: *Self, ask: Ask, peer: PeerId, now: Timestamp) void {
            _ = self.tried.remove(&self.accounts, ask, peer);
            if (self.reservedFor(ask)) |q| {
                if (q == peer and self.reserved.get(ask).?.held.state == .queued) _ = self.releaseAsk(ask);
            }
            retryLater(self, ask, now +| self.config.scaledIwantWindow() +| self.config.retry_slack, now);
        }

        /// `ask` is not made now and is due again at `at`. One that is
        /// out, which its node is charged for, has its own retry; any
        /// other waits on its group's one timer, so that the asks a peer's
        /// offers leave waiting take a timer a group and no more (rule
        /// R10). With no timer the heartbeat takes the group up.
        fn retryLater(self: *Self, ask: Ask, at: Timestamp, now: Timestamp) void {
            if (self.reserved.containsKey(ask)) {
                self.armRetry(ask, at, now) catch holdGroup(self, ask.group);
                return;
            }
            wakeGroup(self, ask.group, at, now);
        }

        /// Arms `group`'s one timer for the asks that are on no record of
        /// their own, at `at` or the sooner time it is armed for already
        /// (rule R2). With no timer the heartbeat takes the group up.
        fn wakeGroup(self: *Self, group: GroupId, at: Timestamp, now: Timestamp) void {
            const record = self.groups.getMut(&group) orelse return holdGroup(self, group);
            if (self.noTimeLeft(&group, at, now)) return holdGroup(self, group);
            const due = self.capAtExpiry(&group, at, now);
            if (record.asks_timer) |timer| {
                if (self.timers.deadlineOf(timer)) |armed| {
                    if (armed <= due) return;
                    _ = self.timers.cancel(timer);
                }
            }
            record.asks_timer = self.timers.arm(due, .{ .retry_group = group }) catch null;
            if (record.asks_timer == null) holdGroup(self, group);
        }

        /// Whether one more ask of `group`, its answer taken as `bytes`,
        /// may be out: the answers to those that are stay within
        /// `max_ask_bytes_per_group` and `max_ask_bytes`.
        fn askRoom(self: *const Self, group: *const GroupId, bytes: usize) bool {
            assert(bytes > 0);
            if (bytes > self.config.max_ask_bytes -| self.reserved_bytes) return false;
            const record = self.groups.get(group) orelse return true;
            return record.asks_open < self.config.max_ask_bytes_per_group / bytes;
        }

        /// Whether one more answer of `peer`'s node would have room to wait
        /// for its verdict, where proofs are checked off the chunk path:
        /// beside what waits there now, of its node and of all, and what
        /// is kept free for the answers to the asks that are out (rule
        /// R10). An answer refused for want of that room is lost, and
        /// still counts against what its sender serves of the chunk
        /// (seacast.md 4.5).
        fn verifyRoom(self: *const Self, peer: PeerId, bytes: usize) bool {
            if (!self.proofs_async) return true;
            return self.accounts.answerRoom(peer, bytes, .{ .count = self.reserved.len(), .bytes = self.reserved_bytes });
        }

        fn spreadWidth(self: *const Self) usize {
            return std.math.clamp(self.config.ask_spread, 1, state.max_ask_spread);
        }

        /// The place of `peer`'s node among those `group`'s asks are spread
        /// over, if it was given one within the window.
        fn spreadOf(self: *const Self, record: *const Group, peer: PeerId, now: Timestamp) ?usize {
            const account = self.accounts.bound(peer) orelse return null;
            const window = self.config.scaledIwantWindow();
            for (record.spread[0..spreadWidth(self)], 0..) |*entry, at| {
                if (entry.account == account and entry.count > 0 and now -| entry.at < window) return at;
            }
            return null;
        }

        /// A place for `peer`'s node, which `group`'s asks are not spread
        /// over yet: one never used, or whose node had its window. A
        /// node that is not unreliable is not kept waiting by the place
        /// of one that is: it takes it, and the asks made of the other
        /// stay that one's, each index with one node.
        fn spreadFree(self: *const Self, record: *const Group, peer: PeerId, now: Timestamp) ?usize {
            const window = self.config.scaledIwantWindow();
            const places = record.spread[0..spreadWidth(self)];
            for (places, 0..) |*entry, at| {
                if (entry.count == 0 or now -| entry.at >= window) return at;
            }
            if (self.unreliable(peer, now)) return null;
            for (places, 0..) |*entry, at| {
                if (doubted(self, entry.account, now)) return at;
            }
            return null;
        }

        /// Whether an ask of `group` may go to `peer`'s node: it is one of
        /// the `ask_spread` nodes the group's asks are spread over, or
        /// there is a place for one more.
        fn spreadTakes(self: *const Self, group: *const GroupId, peer: PeerId, now: Timestamp) bool {
            const record = self.groups.get(group) orelse return true;
            return spreadOf(self, record, peer, now) != null or spreadFree(self, record, peer, now) != null;
        }

        /// The asks of `group` given to `peer`'s node within the window.
        fn spreadLoad(self: *const Self, group: *const GroupId, peer: PeerId, now: Timestamp) u16 {
            const record = self.groups.get(group) orelse return 0;
            const at = spreadOf(self, record, peer, now) orelse return 0;
            return record.spread[at].count;
        }

        fn noteSpread(self: *Self, group: *const GroupId, peer: PeerId, now: Timestamp) void {
            const record = self.groups.getMut(group) orelse return;
            const account = self.accounts.bound(peer) orelse return;
            if (spreadOf(self, record, peer, now)) |at| {
                record.spread[at].count +|= 1;
                record.spread[at].at = now;
                record.spread[at].peer = peer;
                return;
            }
            const at = spreadFree(self, record, peer, now) orelse return;
            record.spread[at] = .{ .account = account, .peer = peer, .count = 1, .at = now };
        }

        /// An ask of `group` was written to `peer`: the window of its
        /// node's place counts from the write, not from when the ask was
        /// queued.
        fn spreadWritten(self: *Self, group: *const GroupId, peer: PeerId, now: Timestamp) void {
            const record = self.groups.getMut(group) orelse return;
            const account = self.accounts.bound(peer) orelse return;
            for (record.spread[0..spreadWidth(self)]) |*entry| {
                if (entry.account != account or entry.count == 0) continue;
                assert(entry.at <= now);
                entry.at = now;
                return;
            }
            const at = spreadFree(self, record, peer, now) orelse return;
            record.spread[at] = .{ .account = account, .peer = peer, .count = 1, .at = now };
        }

        /// The asks of `group` that may be out at one time with `q`, a
        /// node that has proved nothing of the group. An ask keeps its
        /// index from every other peer while its promise is open, which
        /// is longer than the window a node's place lasts: were such a
        /// node given all it offers, the nodes tried in the windows that
        /// follow would have nothing left to be asked for, and one honest
        /// provider among many that answer nothing would be found a
        /// promise at a time, not a window at a time. So each is given
        /// its part of what it offers: one in `ask_spread` times the
        /// windows a promise lasts.
        fn unprovenShare(self: *const Self, group: *const GroupId, q: PeerId, catalog: Catalog) u16 {
            const offered = self.pairs.offered(.{ q, group.* }) orelse return 1;
            const mine = self.groups.bits(group, .mine) orelse Bitmap.empty;
            const open = offered.andNot(&mine);
            const count: u64 = if (open.isUnbounded()) max_bitmap_bits else open.popcount();
            const window = @max(1, self.config.scaledIwantWindow());
            const promise = if (D.params(catalog, group.type_id)) |params| params.promise else 0;
            const rounds = std.math.clamp(std.math.divCeil(u64, promise, window) catch unreachable, 1, max_bitmap_bits);
            const parts = rounds * spreadWidth(self);
            const share = std.math.divCeil(u64, count, parts) catch unreachable;
            assert(share <= max_bitmap_bits);
            return @intCast(@max(1, share));
        }

        /// How `peer`'s node did with the asks of `group` written to it:
        /// proven first, then one not asked yet, then one asked.
        fn providerClass(self: *const Self, group: *const GroupId, peer: PeerId, now: Timestamp) u8 {
            const slot = self.slots.get(peer) orelse return 2;
            if (self.groups.get(group)) |record| {
                if (record.provider) |node_id| {
                    if (std.mem.eql(u8, &node_id, &slot.node_id)) return 0;
                }
            }
            const kept = self.kept_parks.get(.{ slot.node_id, group.* }) orelse return 1;
            if (now >= kept.until) return 1;
            return if (kept.state == .proven) 0 else 2;
        }

        /// A copy of the chunk at `ask` waits for the host's verdict under
        /// the job numbered `job`: the one ask of the index that is out
        /// keeps it until the job is done with, so that no other peer is
        /// asked for a chunk this node is verifying, however long the
        /// host takes. Returns the place of the reservation, which the
        /// job gives back (`endVerifying`). Null: no ask of the index is
        /// out, or one is kept so already.
        pub fn holdVerifying(self: *Self, ask: Ask, job: u64) ?u32 {
            const slot: u32 = @intCast(self.reserved.slotOf(ask) orelse return null);
            const held = &self.reserved.atSlot(slot).value;
            if (held.held.state == .verifying) return null;
            held.held.state = .verifying;
            held.deadline = job;
            return slot;
        }

        /// The job numbered `job` is done with, by a verdict or cancelled:
        /// the ask in the place `slot` of `reserved`, if it is the one
        /// the job kept, keeps its index no more. One whose promise is
        /// open still goes on as promised; any other goes, and its retry
        /// asks again where the chunk was not stored.
        pub fn endVerifying(self: *Self, slot: u32, job: u64) void {
            if (slot >= self.reserved.cap or !self.reserved.live[slot]) return;
            const entry = self.reserved.atSlot(slot);
            const held = &entry.value;
            if (held.held.state != .verifying or held.deadline != job) return;
            const ask = entry.key;
            if (self.slots.resolve(held.peer)) |q| {
                if (self.promises.get(ask, q)) |timer| {
                    held.held.state = .promised;
                    held.deadline = self.timers.deadlineOf(timer) orelse self.clock;
                    return;
                }
            }
            const gone = self.releaseAsk(ask);
            assert(gone);
        }

        /// Whether `want`'s ask of `ask` may be written to `peer`: an
        /// offer's ask is, while it is the one reserved for the peer and
        /// not yet written. One taken back, or made of another since, is
        /// not (rule R10).
        pub fn askQueuedFor(self: *const Self, peer: PeerId, want: *const Want, ask: Ask) bool {
            if (!want.track_promise or want.probe or want.sample or want.standing) return true;
            const held = self.reserved.get(ask) orelse return false;
            const q = self.slots.resolve(held.peer) orelse return false;
            return q == peer and held.held.state == .queued;
        }

        /// An ask of `ask` was written to `peer`, its promise open until
        /// `due`: the ask's reservation is the promise's from now, the
        /// place of the peer's node among those the group's asks are
        /// spread over counts its window from now, and the node is on
        /// record as asked, until a chunk of its proves it or its promise
        /// runs out.
        pub fn noteWritten(self: *Self, peer: PeerId, ask: Ask, due: Timestamp, now: Timestamp) void {
            const slot = self.slots.get(peer) orelse return;
            const group = &ask.group;
            if (self.reserved.getMut(ask)) |held| {
                if (self.slots.resolve(held.peer) == peer and held.held.state == .queued) {
                    held.held.state = .promised;
                    held.deadline = due;
                    spreadWritten(self, group, peer, now);
                }
            }
            const key = .{ slot.node_id, group.* };
            const fresh: state.Provider = .{ .state = .asked, .until = now +| self.config.park_ttl };
            if (self.kept_parks.getMut(key)) |kept| {
                if (now >= kept.until) kept.* = fresh;
                return;
            }
            _ = self.putPark(key, fresh);
        }

        /// A chunk of `group` from `peer` passed its proof: its node is the
        /// group's provider, asked first from now on. The first time, the
        /// asks of the group that wait unwritten in the queues of the
        /// other nodes its asks are spread over are taken back and made of
        /// a provider: none of them was promised, so no index is asked of
        /// two.
        pub fn noteProven(self: *Self, peer: PeerId, group: GroupId, now: Timestamp, catalog: Catalog) void {
            const slot = self.slots.get(peer) orelse return;
            const key = .{ slot.node_id, group };
            const until = now +| self.config.park_ttl;
            const record = self.groups.getMut(&group) orelse return;
            const was = providerClass(self, &group, peer, now) == 0;
            if (self.kept_parks.getMut(key)) |kept| {
                // A park stands: its node answers, and is asked again
                // when the park runs out.
                if (kept.state == .parked and now < kept.until) return;
                kept.* = .{ .state = .proven, .until = until };
            } else _ = self.putPark(key, .{ .state = .proven, .until = until });
            record.provider = slot.node_id;
            if (was or stopped(self, &group)) return;
            const spread = record.spread;
            for (spread[0..spreadWidth(self)]) |entry| {
                if (entry.count == 0 or entry.peer == peer or !self.slots.contains(entry.peer)) continue;
                if (providerClass(self, &group, entry.peer, now) == 0) continue;
                const taken = self.sends.takeAsks(entry.peer, group);
                var indices = taken.iterator();
                while (indices.next()) |index| {
                    const ask: Ask = .init(group, index);
                    _ = self.tried.remove(&self.accounts, ask, entry.peer);
                    if (self.held(ask)) continue;
                    if (self.reserved.get(ask)) |kept| {
                        const ours = kept.held.state == .queued and self.slots.resolve(kept.peer) == entry.peer;
                        if (ours) _ = self.releaseAsk(ask);
                    }
                    self.retryOffer(ask, now, catalog);
                }
            }
            // What was kept from the node while it had proved nothing is
            // asked of it now.
            if (!record.asks_kept) return;
            record.asks_kept = false;
            self.retryGroup(group, record);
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
                .live => !self.parked(q, &ask.group, now) and
                    (self.promises.contains(ask, q) or !self.sends.askWaiting(q, ask)),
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

        const Pick = struct {
            peer: ?PeerId = null,
            tried: ?Timestamp = null,
            rank: Rank = undefined,
            order: Order = undefined,

            /// A provider of the group first; then by the strikes on a
            /// node's record, fewest first; then one not asked yet before
            /// one asked; then the one given fewest asks.
            const Order = struct { u8, u8, u8, u16 };

            fn offer(best: *Pick, q: PeerId, tried: ?Timestamp, rank: Rank, order: Order) void {
                const better = if (best.peer == null)
                    true
                else if (order[0] != best.order[0])
                    order[0] < best.order[0]
                else if (order[1] != best.order[1])
                    order[1] < best.order[1]
                else if (order[2] != best.order[2])
                    order[2] < best.order[2]
                else if (order[3] != best.order[3])
                    order[3] < best.order[3]
                else if ((tried == null) != (best.tried == null))
                    tried == null
                else if (tried != null and tried.? != best.tried.?)
                    tried.? < best.tried.?
                else
                    rankBefore(rank, best.rank);
                if (!better) return;
                best.* = .{ .peer = q, .tried = tried, .rank = rank, .order = order };
            }
        };

        /// The announcer of `ask` to ask among those free with no ask
        /// outstanding that could be asked now: one not tried yet, else
        /// the one tried longest ago; of several, the first in the
        /// announcers' order. With more of them than the group's asks are
        /// spread over, one that has proved nothing is given no more than
        /// its share (`unprovenShare`): the rest are for the nodes of the
        /// windows that follow. Of those that have proved nothing of the
        /// group, a node comes after every one with fewer strikes on its
        /// record, and an unreliable one is given no more than its share
        /// however few the announcers are.
        fn pickAnnouncer(self: *Self, ask: Ask, free: Free, now: Timestamp, catalog: Catalog) ?PeerId {
            var any: Pick = .{};
            var within: Pick = .{};
            var count: usize = 0;
            var kept = false;
            var offering = announcers(self, ask);
            while (offering.next()) |q| {
                if (!isFree(self, ask, q, free, now) or self.outstanding(q, ask)) continue;
                // One that could not be asked takes no better one's place.
                if (!eligible(self, ask, q, catalog)) continue;
                count += 1;
                if (!spreadTakes(self, &ask.group, q, now)) continue;
                const tried = self.tried.get(ask, q);
                const rank = announcerRank(self, ask, q);
                const class = providerClass(self, &ask.group, q, now);
                const lapsed = class != 0 and self.unreliable(q, now);
                // A provider is asked whatever it has been given; among
                // the others the asks go to the one given fewest.
                const load: u16 = if (class == 0) 0 else spreadLoad(self, &ask.group, q, now);
                const strikes: u8 = if (class == 0) 0 else self.strikesOf(q, now);
                const order: Pick.Order = .{ @intFromBool(class != 0), strikes, class, load };
                const over = class != 0 and load >= unprovenShare(self, &ask.group, q, catalog);
                if (lapsed and over) kept = true else any.offer(q, tried, rank, order);
                if (over) continue;
                within.offer(q, tried, rank, order);
            }
            if (count <= spreadWidth(self)) {
                if (any.peer == null and kept) {
                    if (self.groups.getMut(&ask.group)) |record| record.asks_kept = true;
                }
                return any.peer;
            }
            if (within.peer == null) {
                // Kept from nodes that have proved nothing: asked of the
                // first that proves itself, at its first chunk.
                if (self.groups.getMut(&ask.group)) |record| record.asks_kept = true;
            }
            return within.peer;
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
            const again = self.config.scaledIwantWindow() +| self.config.retry_slack;
            // The one retry follows the ask it waits on: while that is
            // out, unwritten within its window or promised, no other peer
            // is asked for the index.
            if (askUntil(self, ask, now, catalog)) |until| {
                self.armRetry(ask, until +| self.config.retry_slack, now) catch holdGroup(self, ask.group);
                return;
            }
            // An announcer that an unwritten ask of ours is stuck with
            // keeps no parked one waiting.
            if (!anyFree(self, ask, .live, now)) {
                self.lastResort(ask, now, catalog);
                if (!anyFree(self, ask, .unparked, now)) return;
            }
            const pick = pickAnnouncer(self, ask, .unparked, now, catalog) orelse {
                retryLater(self, ask, now +| again, now);
                return;
            };
            if (!self.mayAsk(ask, pick, now, catalog)) return;
            if (!self.enqueue(pick, .fromWant(.initPullAsk(ask)), false)) unask(self, ask, pick, now);
        }

        /// Records `peer`'s offer of `ask` (seacast-lite.md 6.1
        /// `add_offer(a, p)`). Nothing of a group that has ended. Returns
        /// whether the peer is listed for the ask, its node charged for
        /// it.
        pub fn addOffer(self: *Self, ask: Ask, peer: PeerId, now: Timestamp) bool {
            if (!self.slots.contains(peer) or self.ended(&ask.group)) return false;
            const key: PairKey = .{ peer, ask.group };
            var offered = self.pairs.offered(key) orelse Bitmap.empty;
            if (!offered.setChecked(ask.index)) return false;
            self.pairs.setOffered(key, offered) catch return false;
            self.pairs.setOfferAt(key, now) catch {};
            _ = self.listOffer(ask, peer) catch return false;
            assert(self.pairs.offered(key).?.has(ask.index));
            assert(self.offers.get(ask).?.contains(peer));
            return true;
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
            var cancelled = bits.*;
            var indices = dropped.iterator();
            while (indices.next()) |index| {
                const ask: Ask = .init(group, index);
                _ = self.unlistOffer(ask, peer);
                // Our probe of the peer's claim is no ask of an offer: its
                // promise and its place in the queue are the claim's, and
                // stay whatever becomes of the offer (seacast.md 4.6).
                if (self.probeClaimant(&group, index)) |claimant| {
                    if (claimant == peer) {
                        cancelled.clear(index);
                        continue;
                    }
                }
                if (self.promises.remove(&self.accounts, ask, peer)) |timer| _ = self.timers.cancel(timer);
            }
            self.sends.cancelAsks(peer, group, &cancelled);
        }

        /// The indices of `group` with an offer on record that this node
        /// does not hold (`ledger`).
        pub fn ledger(self: *const Self, group: *const GroupId) bitmap.FiniteBitmap {
            var bits: Bitmap = .empty;
            var offering = self.pairs.offering(group);
            while (offering.next()) |q| {
                if (!self.slots.contains(q)) continue;
                if (self.pairs.offered(.{ q, group.* })) |offered| bits.bitOrAssign(&offered);
            }
            const mine = self.groups.bits(group, .mine) orelse Bitmap.empty;
            return bits.andNot(&mine).finite() orelse .empty;
        }

        /// Retries the asks of `group`'s ledger from index `next` on, a
        /// unit of `budget` each. Returns whether the last was reached.
        pub fn retryLedgerStep(
            self: *Self,
            group: GroupId,
            next: *u32,
            budget: *u32,
            now: Timestamp,
            catalog: Catalog,
        ) bool {
            // The first is done whatever is left of the budget: a call
            // goes forward.
            const open = ledger(self, &group);
            var done: u32 = 0;
            var indices = open.iterator();
            while (indices.next()) |index| {
                if (index < next.*) continue;
                if (done > 0 and budget.* == 0) return false;
                // Charged before it is done, with the announcers a retry
                // looks through: no more of them than peers.
                charge(budget, 1 + self.peers.len / 16);
                done += 1;
                next.* = index + 1;
                self.retryOffer(.init(group, index), now, catalog);
            }
            return true;
        }

        /// The promise of `ask` by `peer` ran out unanswered: its timer has
        /// fired and is the one on record, which this removes
        /// (`promise_due(a, p, at)`). The peer's node is parked for the
        /// group, if the peer had the promise's whole wait from the ask's
        /// write, which ends at `due`, within the group's life: a timer
        /// the group's end cut short parks nobody, whether it is served
        /// before `due` or, late, after it (`Node.ended`).
        pub fn promiseDue(self: *Self, ask: Ask, peer: PeerId, due: Timestamp, now: Timestamp, catalog: Catalog) void {
            _ = catalog;
            const slot = self.slots.get(peer) orelse return;
            assert(!self.expired(&ask.group));
            if (self.promises.remove(&self.accounts, ask, peer) == null) return;
            assert(!self.promises.contains(ask, peer));
            if (now < due or self.ended(&ask.group)) return;
            // Our probe of a claim has its verdict from the group's duty,
            // once, which parks the claimant where it fails
            // (`reconsider`).
            if (self.probeClaimant(&ask.group, ask.index)) |claimant| {
                if (claimant == peer) return;
            }
            const already = self.parked(peer, &ask.group, now);
            const key = .{ slot.node_id, ask.group };
            if (self.groups.getMut(&ask.group)) |record| {
                if (record.provider) |node_id| {
                    if (std.mem.eql(u8, &node_id, &slot.node_id)) record.provider = null;
                }
            }
            if (!self.putPark(key, .{ .state = .parked, .until = now +| self.config.park_ttl })) return;
            if (!already) self.strike(peer, now);
            assert(self.parked(peer, &ask.group, now) or self.config.park_ttl == 0);
        }

        /// Arms a doubling backoff retry when every announcer of `ask` is
        /// parked, or stuck with an ask of ours it has not been written
        /// (`last_resort(a)`).
        pub fn lastResort(self: *Self, ask: Ask, now: Timestamp, catalog: Catalog) void {
            if (self.last_resort_armed.containsKey(ask) or anyFree(self, ask, .live, now)) return;
            if (!anyFree(self, ask, .unasked, now)) return parkWake(self, ask, now);
            const params = D.params(catalog, ask.group.type_id) orelse return;
            const done = self.asked_parked.count(.{ ask.group, ask.index });
            const factor: u64 = if (done >= 63) std.math.maxInt(u64) else @as(u64, 1) << @intCast(done);
            const delay = params.promise *| factor;
            // With no timer free the next heartbeat takes the group up.
            self.armLastResort(ask, now +| delay, now) catch holdGroup(self, ask.group);
        }

        /// Every announcer of `ask` is parked and was asked its once more:
        /// the group's one timer is kept at the soonest end of a park of
        /// theirs, when the ask is taken up again. Without it a live
        /// offer would wait on whatever else came to wake it.
        fn parkWake(self: *Self, ask: Ask, now: Timestamp) void {
            var soonest: ?Timestamp = null;
            var offering = announcers(self, ask);
            while (offering.next()) |q| {
                const slot = self.slots.get(q) orelse continue;
                const kept = self.kept_parks.get(.{ slot.node_id, ask.group }) orelse continue;
                if (kept.state != .parked or now >= kept.until) continue;
                soonest = @min(soonest orelse kept.until, kept.until);
            }
            if (soonest) |at| wakeGroup(self, ask.group, at, now);
        }

        /// Asks a parked announcer once more (`ask_parked(a)`). Its timer
        /// has fired and is no longer armed.
        pub fn askParked(self: *Self, ask: Ask, now: Timestamp, catalog: Catalog) void {
            assert(!self.last_resort_armed.containsKey(ask));
            if (settled(self, ask)) return;
            const window = self.config.scaledIwantWindow();
            // Someone was asked meanwhile: its retry goes on from there.
            if (askUntil(self, ask, now, catalog) != null) return;
            // An announcer unparked meanwhile first, else one not asked
            // while parked.
            const free: Free = if (anyFree(self, ask, .live, now)) .unparked else .unasked;
            if (!anyFree(self, ask, free, now)) return parkWake(self, ask, now);
            const pick = pickAnnouncer(self, ask, free, now, catalog) orelse {
                const again = now +| window +| self.config.retry_slack;
                self.armLastResort(ask, again, now) catch holdGroup(self, ask.group);
                return;
            };
            if (!self.mayAsk(ask, pick, now, catalog)) return;
            if (!self.enqueue(pick, .fromWant(.initPullAsk(ask)), false)) return unask(self, ask, pick, now);
            if (self.parked(pick, &ask.group, now)) {
                self.asked_parked.insert(.{ ask.group, ask.index }, pick) catch {};
            }
        }

        /// `group`'s count `n` is known now: the holdings, offers, asks,
        /// tries and promises of an index it has not go (seacast-lite.md
        /// 4.2 `drop_beyond`).
        pub fn dropBeyond(self: *Self, group: GroupId, n: u32) void {
            assert(n <= max_bitmap_bits);
            assert(self.groups.get(&group).?.hdr.?.n == n);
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
        /// `beyond_burst` indices are cleared of their standing requests
        /// here, and the rest by `advance` (`beyondStep`): none of them
        /// is answered meanwhile, no chunk being kept past the count.
        pub fn dropWantsBeyond(self: *Self, group: GroupId, record: *Group, n: u32) void {
            assert(self.groups.get(&group).? == record);
            const Within = struct {
                fn keep(count: u32, index: u32) bool {
                    return index < count;
                }
            };
            self.pairs.retainWantP(&group, self.peers.constSlice(), n, Within.keep);
            // With no standing request on record there is none to clear.
            if (n >= max_bitmap_bits or self.standing.isEmpty()) return;
            record.beyond_next = n;
            var burst: u32 = beyond_burst;
            if (self.beyondStep(group, record, &burst)) return;
            _ = self.busy.insert(group) catch {
                var whole: u32 = std.math.maxInt(u32);
                const done = self.beyondStep(group, record, &whole);
                assert(done);
            };
        }

        /// Clears the standing requests of the indices from
        /// `record.beyond_next` on, a unit of `budget` each. Returns
        /// whether the last was reached.
        pub fn beyondStep(self: *Self, group: GroupId, record: *Group, budget: *u32) bool {
            var index = record.beyond_next orelse return true;
            assert(record.hdr != null and index >= record.hdr.?.n);
            const from = index;
            while (index < max_bitmap_bits) : (index += 1) {
                // The first is done whatever is left of the budget: a
                // call goes forward.
                if (index > from and budget.* == 0) {
                    record.beyond_next = index;
                    return false;
                }
                charge(budget, 1);
                clearStanding(self, group, index);
            }
            record.beyond_next = null;
            return true;
        }

        /// Sweeps the standing requests and `want_p` bits that came before
        /// `group`'s gate opened and fall outside what this node serves
        /// (seacast.md 4.5 `drop_outside`), from index `next` on, a unit of
        /// `budget` an index. Returns whether the last was reached. What
        /// is left meanwhile is not answered where it should not be:
        /// `onWant` and the standing requests' answers look at what this
        /// node serves each time.
        pub fn dropOutsideStep(self: *Self, group: GroupId, next: *u32, budget: *u32, catalog: Catalog) bool {
            const params = D.params(catalog, group.type_id) orelse return true;
            const count: ?u32 = if (self.groups.get(&group)) |record|
                if (record.hdr) |shape| shape.n else null
            else
                null;
            const indices = @min(count orelse params.max_indices, max_bitmap_bits);
            if (next.* == 0) {
                // The interest bits of every peer, in one pass over the
                // peers: a bitmap each.
                charge(budget, 1 + self.peers.len / 8);
                for (self.peers.constSlice()) |q| dropOutsideWants(self, q, group, indices, catalog);
            }
            const from = next.*;
            while (next.* < indices) : (next.* += 1) {
                // The first is done whatever is left of the budget: a
                // call goes forward.
                if (next.* > from and budget.* == 0) return false;
                charge(budget, 1);
                const place: GroupIndex = .{ group, next.* };
                if (!self.standing.containsKey(place)) continue;
                for (0..self.slots.capacity()) |_| {
                    var waiting = self.peersOf(.{ .standing = place });
                    const q = outsider: while (waiting.next()) |q| {
                        const serving = servingOf(self, q, &group, catalog);
                        const routed = self.routed_standing.contains(place, q);
                        if (outside(self, &serving, &group, next.*, routed)) break :outsider q;
                    } else break;
                    _ = self.removeStanding(group, next.*, q);
                    _ = self.removeRoutedStanding(group, next.*, q);
                }
            }
            return true;
        }

        /// `q`'s declared interest in `group` is cut to what this node
        /// serves it.
        fn dropOutsideWants(self: *Self, q: PeerId, group: GroupId, indices: u32, catalog: Catalog) void {
            const pair: PairKey = .{ q, group };
            const wanted = self.pairs.wantP(pair) orelse return;
            const serving = servingOf(self, q, &group, catalog);
            var kept = wanted;
            const named = wanted.bitAnd(&Bitmap.allBits(indices)).finite() orelse return;
            var bits = named.iterator();
            while (bits.next()) |index| {
                const routed = self.routed_standing.contains(.{ group, index }, q);
                if (outside(self, &serving, &group, index, routed)) kept.clear(index);
            }
            if (kept.isEmpty()) {
                self.pairs.clearWantP(pair);
            } else if (!kept.eql(&wanted)) {
                self.pairs.setWantP(pair, kept) catch {};
            }
        }

        /// `dropOutsideStep` to its end.
        pub fn dropOutside(self: *Self, group: GroupId, catalog: Catalog) void {
            var next: u32 = 0;
            var whole: u32 = std.math.maxInt(u32);
            const done = self.dropOutsideStep(group, &next, &whole, catalog);
            assert(done);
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
            _ = self.releaseAsk(ask);
            if (self.retry_armed.remove(ask)) |timer| _ = self.timers.cancel(timer);
            if (self.last_resort_armed.remove(ask)) |timer| _ = self.timers.cancel(timer);
            self.asked_parked.removeKey(.{ group, index });
            self.pairs.clearOffered(&group, index);
            assert(!self.offers.containsKey(ask) and !self.reserved.containsKey(ask));
            assert(!self.retry_armed.containsKey(ask) and !self.last_resort_armed.containsKey(ask));
            var tried_left = self.tried.peersOf(ask);
            assert(tried_left.next() == null);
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
