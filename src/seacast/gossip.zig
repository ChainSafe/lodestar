//! The heartbeat, its upkeep and its gossip (seacast.md 4.8,
//! seacast-lite.md 6.4).
//!
//! The heartbeat's timer does one thing: it begins a pass of the upkeep.
//! `advance` then runs the pass in steps, within its budget, each step with
//! its place in the table it walks (rule R9). A heartbeat that fires while a
//! pass runs is followed by another pass, so under load the passes are
//! fewer than the heartbeats and what lives in heartbeats lives longer.

const std = @import("std");
const assert = std.debug.assert;

const Bitmap = @import("bitmap.zig").Bitmap;
const max_bitmap_bits = @import("bitmap.zig").max_bitmap_bits;
const collections = @import("collections.zig");
const InlineVec = collections.InlineVec;
const charge = collections.charge;
const rng_mod = @import("rng.zig");
const state = @import("state.zig");
const Group = state.Group;
const GroupBitmap = state.GroupBitmap;
const PairKey = state.PairKey;
const Tie = @import("groups.zig").Tie;
const TieKey = @import("groups.zig").TieKey;
const Pairs = state.Pairs;
const RelationSet = state.RelationSet;
const types = @import("types.zig");
const Ask = types.Ask;
const Colour = types.Colour;
const GroupId = types.GroupId;
const GroupIndex = types.GroupIndex;
const PeerId = types.PeerId;
const Timestamp = types.Timestamp;

/// A pass of the heartbeat's upkeep, and where it is.
pub const Upkeep = struct {
    /// The passes begun: what lives in heartbeats is kept with the pass it
    /// lapses at.
    beat: u32 = 0,
    active: bool = false,
    /// A heartbeat fired while the pass ran.
    due: bool = false,
    step: Step = .counters,
    /// Whether the step has begun: set with what it counts from.
    entered: bool = false,
    /// The entries the step may still take.
    left: usize = 0,
    ttl_table: usize = 0,
    /// Where `expireGroups` is: the deferred chunks, the groups, the
    /// tombstones.
    groups_phase: u8 = 0,
    type_index: usize = 0,
    family_index: usize = 0,
    colour: Colour = 0,
    /// A tie's indices were more than the budget had: the step that drops
    /// the stale ties sees it again.
    cut: bool = false,
    /// This pass looks the offers through for the groups whose asks found
    /// no place to wait in (`Node.held_lost`).
    recover: bool = false,

    pub const Step = enum {
        counters,
        held_back,
        held_groups,
        standing,
        groups,
        ttls,
        ties,
        duties,
        backoff,
        relations,
        gossip,
        gossip_send,
    };

    const step_count = @typeInfo(Step).@"enum".fields.len;
    const ttl_tables: usize = 8;
};

/// The node's part of the heartbeat. `Self` is a `Node`.
pub fn Methods(comptime Self: type) type {
    return struct {
        const Catalog = Self.Catalog;
        const D = Self.D;

        /// The heartbeat fired (seacast.md 4.8 `on_heartbeat`): its upkeep
        /// begins, or follows the pass still running. The next heartbeat is
        /// armed already.
        pub fn onHeartbeat(self: *Self) void {
            if (self.upkeep.active) {
                self.upkeep.due = true;
                return;
            }
            begin(self);
        }

        fn begin(self: *Self) void {
            const pass = &self.upkeep;
            assert(!pass.active and pass.ttl_table == 0);
            pass.beat +|= 1;
            pass.active = true;
            pass.due = false;
            pass.step = .counters;
            pass.entered = false;
            // The heartbeat's gossip, taken as the pass begins, in the
            // place of the pass three before.
            const at = pass.beat % self.gossip_batches.len;
            self.gossip_history.gossipGroupBits(&self.gossip_batches.buf[at]);
            self.gossip_beats[at] = pass.beat;
            self.gossip_history.shift();
        }

        /// Runs the upkeep while `budget` lasts, a unit a table entry seen
        /// or a message made.
        pub fn runUpkeep(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) void {
            const pass = &self.upkeep;
            for (0..2 * Upkeep.step_count) |_| {
                if (!pass.active or budget.* == 0) return;
                if (!runStep(self, pass.step, budget, now, catalog)) return;
                pass.entered = false;
                const next = @intFromEnum(pass.step) + 1;
                if (next < Upkeep.step_count) {
                    pass.step = @enumFromInt(next);
                    continue;
                }
                pass.active = false;
                if (pass.due) begin(self);
            }
        }

        /// One step of the pass. `true` when it has seen all it walks.
        fn runStep(self: *Self, step: Upkeep.Step, budget: *u32, now: Timestamp, catalog: Catalog) bool {
            switch (step) {
                .counters => {
                    wakeJoins(self);
                    charge(budget, 1 + self.accounts.recs.capacity() / 8);
                    // What a node may be served, may say and may have
                    // asked of it in a heartbeat is its account's: a new
                    // connection renews none of it.
                    self.accounts.resetBeat();
                    return true;
                },
                .held_back => return retryHeldBack(self, budget, now, catalog),
                .held_groups => return retryHeldGroups(self, budget) and recoverHeld(self, budget),
                .standing => return self.serveStandingStep(.periodic, budget, now, catalog),
                .groups => return self.expireGroups(now, budget),
                .ttls => return self.expireHeartbeatTtls(now, budget, catalog),
                .ties => return dropStaleTies(self, budget, now, catalog),
                .duties => return rearmDuties(self, budget, now, catalog),
                .backoff => {
                    const Step = struct {
                        fn keep(at: Timestamp, _: *const @FieldType(Self, "backoff").Key, until: *Timestamp) bool {
                            return until.* > at;
                        }
                    };
                    return self.backoff.sweep(.periodic, budget, now, Step.keep);
                },
                .relations => return maintain(self, budget, now, catalog),
                .gossip => {
                    pickGossip(self, budget, now);
                    return true;
                },
                .gossip_send => return sendPicked(self, budget, now, catalog),
            }
        }

        /// The room a step's sweep is given: no more entries than `batch`
        /// holds, nor than the step may still take.
        fn batchRoom(budget: *const u32, batch: usize, left: usize) u32 {
            return @intCast(@min(budget.*, batch, left));
        }

        /// Every ask held back is retried. One that is held back again
        /// waits for the next heartbeat: at most as many are taken as were
        /// waiting.
        fn retryHeldBack(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) bool {
            const pass = &self.upkeep;
            if (!pass.entered) {
                pass.entered = true;
                pass.left = self.held_back.len();
            }
            const Batch = InlineVec(Ask, 32);
            const Take = struct {
                batch: Batch = .{},

                fn keep(take: *@This(), _: *const GroupIndex, ask: *Ask) bool {
                    take.batch.push(ask.*) catch return true;
                    return false;
                }
            };
            const rounds = budget.*;
            for (0..rounds) |_| {
                if (pass.left == 0) return true;
                if (budget.* == 0) return false;
                var take: Take = .{};
                var room = batchRoom(budget, Batch.capacity, pass.left);
                const given = room;
                const lapped = self.held_back.sweep(.periodic, &room, &take, Take.keep);
                budget.* -= given - room;
                pass.left -= take.batch.len;
                for (take.batch.constSlice()) |ask| self.retryOffer(ask, now, catalog);
                charge(budget, take.batch.len);
                if (lapped) return true;
            }
            return pass.left == 0;
        }

        /// Offers taken in over the IHAVE limits, and groups whose asks
        /// had no room when they were due: each group's ledger is given to
        /// `advance` to walk (`retryGroup`). A group held again by a retry
        /// waits for the next heartbeat.
        fn retryHeldGroups(self: *Self, budget: *u32) bool {
            const pass = &self.upkeep;
            if (!pass.entered) {
                pass.entered = true;
                pass.left = self.held_groups.len();
                pass.recover = self.held_lost;
                self.held_lost = false;
            }
            const Batch = InlineVec(GroupId, 8);
            const Take = struct {
                batch: Batch = .{},

                fn keep(take: *@This(), group: *const GroupId) bool {
                    take.batch.push(group.*) catch return true;
                    return false;
                }
            };
            const rounds = budget.*;
            for (0..rounds) |_| {
                if (pass.left == 0) return true;
                if (budget.* == 0) return false;
                var take: Take = .{};
                var room = batchRoom(budget, Batch.capacity, pass.left);
                const given = room;
                const lapped = self.held_groups.sweep(.periodic, &room, &take, Take.keep);
                budget.* -= given - room;
                pass.left -= take.batch.len;
                // Each group's ledger is walked by `advance`, in steps,
                // from where its walk is (`retryGroup`): a visit here is
                // a unit, however much the group was offered.
                for (take.batch.constSlice()) |group| {
                    charge(budget, 1);
                    if (self.ended(&group)) continue;
                    // A group offered and not yet opened has no record:
                    // it is given one for its walk, or waits again.
                    const record = self.groups.getMut(&group) orelse made: {
                        if (self.ledger(&group).isEmpty()) continue;
                        break :made self.groups.rec(group) catch {
                            self.holdGroup(group);
                            continue;
                        };
                    };
                    self.retryGroup(group, record);
                }
                if (lapped) return true;
            }
            return pass.left == 0;
        }

        /// A group's asks were due with no place to wait in and no record
        /// to say so (`holdGroup`): every group that has an offer listed
        /// and no record is held again, for the next heartbeat. One that
        /// finds no place again has the node say so again.
        fn recoverHeld(self: *Self, budget: *u32) bool {
            if (!self.upkeep.recover) return true;
            const Step = struct {
                fn keep(node: *Self, ask: *const Ask, _: *@FieldType(Self, "offers").Value) bool {
                    if (node.groups.get(&ask.group) == null and !node.ended(&ask.group)) node.holdGroup(ask.group);
                    return true;
                }
            };
            if (!self.offers.sweep(.periodic, budget, self, Step.keep)) return false;
            self.upkeep.recover = false;
            return true;
        }

        /// Drops the ties on a group that has no state and that its sender
        /// no longer names: one the domain never told of (seacast-lite.md
        /// 4.2 `drop_stale_waits`). A tie on a group with state goes at its
        /// expiry. An index a unit of `budget` (`dropTie`): a tie the
        /// budget cut short is seen again.
        fn dropStaleTies(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) bool {
            const Step = struct {
                node: *Self,
                budget: *u32,
                now: Timestamp,
                catalog: Catalog,

                fn keep(step: *const @This(), key: *const TieKey, held: *Tie) bool {
                    const node = step.node;
                    if (node.named.containsKey(.{ key[0], key[1] }) or node.groups.get(&key[1]) != null) return true;
                    // What a closed peer or an ended group left is the
                    // reclaim pass's.
                    if (!node.slots.contains(key[0]) or node.expired(&key[1])) return true;
                    if (!node.dropTie(key, held, false, step.budget, step.now, step.catalog)) {
                        node.upkeep.cut = true;
                        return true;
                    }
                    node.tieLapsed(key, held, step.now);
                    node.endTie(key);
                    return false;
                }
            };
            const step: Step = .{ .node = self, .budget = budget, .now = now, .catalog = catalog };
            if (!self.tied.sweep(.periodic, budget, &step, Step.keep)) return false;
            const done = !self.upkeep.cut;
            self.upkeep.cut = false;
            return done;
        }

        /// A delayed decode duty whose time is on record and whose timer is
        /// not, the timers having had no room when it was armed, is armed
        /// again; and so is the pace of the gossip.
        /// A group at `K` whose claim had no room is taken up again.
        fn rearmDuties(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) bool {
            const Step = struct {
                node: *Self,
                now: Timestamp,
                catalog: Catalog,

                fn visit(step: @This(), group: *const GroupId, record: *Group) void {
                    const node = step.node;
                    // Work that had no table to wait in is taken up.
                    if (record.asks_held and record.ended_until == null) {
                        record.asks_held = false;
                        node.retryGroup(group.*, record);
                    }
                    if (record.import_next != null and record.ended_until == null) _ = node.busy.insert(group.*) catch {};
                    if (record.ready) step.node.checkCompletion(group.*, step.now, step.catalog);
                    const at = record.reconsider_at orelse return;
                    if (record.reconsider_timer != null or record.ended_until != null) return;
                    step.node.armRecord(group.*, record, at, step.now) catch {};
                }
            };
            const step: Step = .{ .node = self, .now = now, .catalog = catalog };
            if (!self.groups.sweep(.periodic, budget, step, Step.visit)) return false;
            armPace(self, now);
            return true;
        }

        /// `maintain_relations` for every type whose relations the node
        /// keeps, a family and colour a unit.
        fn maintain(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) bool {
            const pass = &self.upkeep;
            if (!pass.entered) {
                pass.entered = true;
                pass.type_index = 0;
                pass.family_index = 0;
                pass.colour = 0;
                assertRelationKeys(self, catalog);
            }
            const joined = D.joinedTypes(catalog);
            const rounds = budget.*;
            for (0..rounds) |_| {
                if (pass.type_index >= joined.len) return true;
                if (budget.* == 0) return false;
                const t = joined[pass.type_index];
                const params = D.params(catalog, t).?;
                const families = D.familiesWithDuty(catalog, t);
                if (!self.keepsRelations(t, catalog) or pass.family_index >= families.len or pass.colour >= params.m) {
                    pass.type_index += 1;
                    pass.family_index = 0;
                    pass.colour = 0;
                    charge(budget, 1);
                    continue;
                }
                self.maintainRelation(t, families.constSlice()[pass.family_index], pass.colour, now, catalog);
                charge(budget, 1 + self.peers.len);
                pass.colour += 1;
                if (pass.colour < params.m) continue;
                pass.colour = 0;
                pass.family_index += 1;
            }
            return pass.type_index >= joined.len;
        }

        /// The relations a direction may hold are within its table: the
        /// host's part of what bounds a walk over them (rule R9). Asserted
        /// when a peer connects, before any frame of its is taken, and at
        /// every upkeep: no peer's frame is the first to find it out.
        pub fn assertRelationKeys(self: *const Self, catalog: Catalog) void {
            var keys: usize = 0;
            for (D.joinedTypes(catalog)) |t| {
                const params = D.params(catalog, t).?;
                keys +|= D.families(catalog, t).len *| @as(usize, params.m);
            }
            assert(keys <= self.config.capacities.max_relation_keys);
        }

        /// Tells the peers that entered a relation since the last pass what
        /// this node holds of the family's groups, in the relation's colour
        /// (seacast-lite.md 5.4 `on_mesh_join`). A pass of its own, which
        /// `advance` is due at once for and runs in steps: a peer that
        /// enters is told without waiting for the heartbeat, and those
        /// that enter while a pass runs are told by the next.
        ///
        /// A peer whose queue and owed offers had no room for an offer of
        /// the pass stays on record for its relation (`joins_unserved`,
        /// a bit a peer and relation), and is told what it was not once
        /// its writer has taken everything it had (`joinsDrained`).
        pub fn announceJoins(self: *Self, budget: *u32, catalog: Catalog) void {
            if (budget.* == 0) return;
            if (!self.joins_pass) {
                if (!rescanJoins(self, budget)) return;
                if (!requeueJoins(self, budget)) return;
                if (self.joins_pending.isEmpty()) return;
                assert(self.joins_announcing.isEmpty());
                std.mem.swap(@TypeOf(self.joins_pending), &self.joins_pending, &self.joins_announcing);
                self.joins_pass = true;
            }
            if (!announceStep(self, budget, catalog)) return;
            self.joins_pass = false;
            var open = self.slots.iterator();
            while (open.next()) |entry| entry.slot.joins_retold = false;
        }

        /// A table of the join announcements had no room for `peer`: it
        /// is on record with the peer, not with the table that refused
        /// it, and the heartbeat has it looked for again.
        pub fn joinRefused(self: *Self, peer: PeerId) void {
            const slot = self.slots.getMut(peer) orelse return;
            slot.joins_dirty = true;
            slot.joins_refused = true;
            self.joins_dirty = true;
        }

        /// The heartbeat's part: the peers a join table refused are
        /// looked for by the next pass of `advance`.
        fn wakeJoins(self: *Self) void {
            if (self.joins_dirty) self.joins_rescan = true;
        }

        /// Puts the peers a join table refused among those the next pass
        /// tells, for every relation we push in that they are in, a unit
        /// of `budget` a relation. A peer the tables refuse again stays on
        /// record for the heartbeat after. `false`: the budget ran out.
        fn rescanJoins(self: *Self, budget: *u32) bool {
            if (!self.joins_rescan) return true;
            const Step = struct {
                fn keep(node: *Self, set: *const RelationSet, row: []u64) bool {
                    for (row, 0..) |word, w| {
                        var held = collections.wordBits(w, word);
                        while (held.next()) |peer| {
                            const slot = node.slots.getMut(peer) orelse continue;
                            if (!slot.joins_dirty) continue;
                            node.joins_pending.insert(set.*, peer) catch {
                                slot.joins_refused = true;
                            };
                        }
                    }
                    return true;
                }
            };
            if (!self.joins_scanning) {
                self.joins_scanning = true;
                var open = self.slots.iterator();
                while (open.next()) |entry| entry.slot.joins_refused = false;
            }
            if (!self.push_out.sets.sweep(.prompt, budget, self, Step.keep)) return false;
            self.joins_scanning = false;
            self.joins_rescan = false;
            self.joins_dirty = false;
            var open = self.slots.iterator();
            while (open.next()) |entry| {
                entry.slot.joins_dirty = entry.slot.joins_refused;
                entry.slot.joins_refused = false;
                self.joins_dirty = self.joins_dirty or entry.slot.joins_dirty;
            }
            return true;
        }

        /// `peer`'s writer has taken everything it had: what a join's
        /// announcement could not offer it has room now.
        pub fn joinsDrained(self: *Self, peer: PeerId) void {
            const slot = self.slots.getMut(peer) orelse return;
            if (!slot.joins_unserved) return;
            slot.joins_unserved = false;
            slot.joins_drained = true;
            self.joins_retry = true;
        }

        /// Puts the peers whose writers drained back among those the next
        /// pass tells, in steps. `false`: the budget ran out.
        fn requeueJoins(self: *Self, budget: *u32) bool {
            if (!self.joins_moving) {
                if (!self.joins_retry) return true;
                self.joins_retry = false;
                self.joins_moving = true;
                var open = self.slots.iterator();
                while (open.next()) |entry| {
                    if (!entry.slot.joins_drained) continue;
                    entry.slot.joins_drained = false;
                    entry.slot.joins_retold = true;
                }
            }
            const Step = struct {
                fn keep(node: *Self, set: *const RelationSet, row: []u64) bool {
                    var left = false;
                    for (row, 0..) |*word, w| {
                        var held = collections.wordBits(w, word.*);
                        while (held.next()) |peer| {
                            const slot = node.slots.get(peer) orelse continue;
                            if (!slot.joins_retold) continue;
                            node.joins_pending.insert(set.*, peer) catch {
                                node.joinRefused(peer);
                                continue;
                            };
                            word.* &= ~(@as(u64, 1) << @intCast(peer % 64));
                        }
                        left = left or word.* != 0;
                    }
                    return left;
                }
            };
            if (!self.joins_unserved.sweep(.prompt, budget, self, Step.keep)) return false;
            self.joins_moving = false;
            return true;
        }

        fn announceStep(self: *Self, budget: *u32, catalog: Catalog) bool {
            if (self.joins_announcing.isEmpty()) return true;
            const Step = struct {
                node: *Self,
                budget: *u32,
                catalog: Catalog,

                fn visit(step: @This(), group: *const GroupId, record: *Group) void {
                    const node = step.node;
                    if (!record.isOpen() or record.state == .invalid or node.expired(group)) return;
                    const t = group.type_id;
                    const params = D.params(step.catalog, t) orelse return;
                    const mine = (node.groups.bits(group, .mine) orelse return).finite() orelse return;
                    const fam = D.family(step.catalog, group);
                    const colours: u32 = @max(1, params.m);
                    var cost: usize = 0;
                    for (0..@min(colours, max_bitmap_bits)) |c| {
                        const set: RelationSet = .{ t, fam, @intCast(c) };
                        if (!node.joins_announcing.containsKey(set)) continue;
                        var held: Bitmap = .empty;
                        var index: u32 = @intCast(c);
                        while (index < max_bitmap_bits) : (index += colours) {
                            if (mine.has(index) and node.chunks.containsKey(.{ group.*, index })) held.set(index);
                        }
                        cost += max_bitmap_bits / colours / 8;
                        if (held.isEmpty()) continue;
                        var entered = node.joins_announcing.iterator(set);
                        while (entered.next()) |peer| {
                            cost += 1;
                            if (!node.inSet(.{ .out = set }, peer)) continue;
                            const slot = node.slots.getMut(peer) orelse continue;
                            var bits = held;
                            if (slot.joins_retold) {
                                const told = node.pairs.offeredTo(.{ peer, group.* }) orelse Bitmap.empty;
                                bits = bits.andNot(&told);
                            }
                            if (node.announceServed(peer, group.*, bits, step.catalog)) continue;
                            node.joins_unserved.insert(set, peer) catch {
                                node.joinRefused(peer);
                                continue;
                            };
                            slot.joins_unserved = true;
                        }
                    }
                    charge(step.budget, cost);
                }
            };
            const step: Step = .{ .node = self, .budget = budget, .catalog = catalog };
            if (!self.groups.sweep(.prompt, budget, step, Step.visit)) return false;
            const None = struct {
                fn keep(_: void, _: *const RelationSet) bool {
                    return false;
                }
            };
            self.joins_announcing.retainKeys({}, None.keep);
            return true;
        }

        /// Picks who is told the heartbeat's gossip: of the links in no
        /// relation with this node, `D_LAZY` or the gossip factor's share,
        /// whichever is more (seacast.md 4.8).
        fn pickGossip(self: *Self, budget: *u32, now: Timestamp) void {
            const pass = &self.upkeep;
            charge(budget, 1 + self.slots.capacity() / 8);
            if (self.gossip_batches.buf[pass.beat % self.gossip_batches.len].isEmpty()) return;
            self.peer_scratch.clear();
            for (0..self.linked.width()) |w| {
                var joined: u64 = 0;
                var types_linked = self.linked.keys();
                while (types_linked.next()) |t| joined |= self.linked.word(t.*, w);
                const related = self.relatedWord(w);
                var eligible = collections.wordBits(w, joined & ~related & self.slots.live_words[w]);
                while (eligible.next()) |q| self.peer_scratch.push(q) catch unreachable;
            }
            const eligible = self.peer_scratch.slice();
            const share = eligible.len * self.config.gossip_factor_percent / 100;
            const told = @min(eligible.len, @max(self.config.d_lazy, share));
            rng_mod.sampleInPlace(&self.rng, PeerId, eligible, told);
            for (eligible[0..told]) |q| {
                const stamp = self.slots.stamp(q);
                self.pace_queue.pushBack(.{ .peer = stamp, .beat = pass.beat, .at = now }) catch break;
            }
            if (self.config.paced_gossip) armPace(self, now);
        }

        /// Without a pace the gossip leaves within the pass.
        fn sendPicked(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) bool {
            if (self.config.paced_gossip) return true;
            const bound = self.pace_queue.len;
            for (0..bound) |_| {
                if (budget.* == 0) return false;
                _ = sendNext(self, now, catalog);
                charge(budget, 1 + state.max_gossip_groups / 8);
            }
            return true;
        }

        /// Sends the gossip of the peer at the head of the line, if its
        /// connection is still open, the gossip no older than a heartbeat
        /// and its pass's batch still kept. Returns whether it was sent.
        fn sendNext(self: *Self, now: Timestamp, catalog: Catalog) bool {
            const paced = self.pace_queue.popFront() orelse return false;
            const peer = self.slots.resolve(paced.peer) orelse return false;
            if (now -| paced.at >= self.config.heartbeat) return false;
            const at = paced.beat % self.gossip_batches.len;
            if (self.gossip_beats[at] != paced.beat) return false;
            self.sendGossip(peer, self.gossip_batches.buf[at].constSlice(), catalog);
            return true;
        }

        fn armPace(self: *Self, now: Timestamp) void {
            if (!self.config.paced_gossip or self.pace_queue.isEmpty() or self.pace_timer != null) return;
            self.pace_timer = self.timers.armReserved(now +| self.config.heartbeat / 16, .pace_tick);
        }

        /// Sends one peer's paced gossip (seacast-lite.md 6.4
        /// `on_pace_tick`). The tick's timer has fired and `pace_timer` is
        /// null.
        pub fn onPaceTick(self: *Self, now: Timestamp, catalog: Catalog) void {
            assert(self.pace_timer == null);
            const bound = self.pace_queue.len;
            for (0..bound) |_| {
                if (sendNext(self, now, catalog)) break;
            }
            armPace(self, now);
        }

        /// Offers `group_bits` to `peer`, of the types whose chunks are
        /// gossiped (`send_gossip(q, ids)`).
        pub fn sendGossip(self: *Self, peer: PeerId, group_bits: []const GroupBitmap, catalog: Catalog) void {
            assert(group_bits.len <= state.max_gossip_groups);
            for (group_bits) |*item| {
                if (self.expired(&item.group)) continue;
                const params = D.params(catalog, item.group.type_id) orelse continue;
                if (params.announce_extra == .sample) self.announce(peer, item.group, item.bits, catalog);
            }
        }

        /// Counts down what lives in heartbeats and drops what ran out of
        /// them or of its time, within `budget`: holdings, pushes and
        /// offers of a pair, sample asks, named and wanted groups, tries,
        /// asks, parks and unwanted ids (seacast-lite.md 8.1). Returns
        /// whether every table was seen.
        pub fn expireHeartbeatTtls(self: *Self, now: Timestamp, budget: *u32, catalog: Catalog) bool {
            const pass = &self.upkeep;
            for (0..Upkeep.ttl_tables) |_| {
                if (pass.ttl_table == Upkeep.ttl_tables) break;
                if (budget.* == 0) return false;
                if (!expireTable(self, pass.ttl_table, now, budget, catalog)) return false;
                pass.ttl_table += 1;
            }
            assert(pass.ttl_table == Upkeep.ttl_tables);
            pass.ttl_table = 0;
            return true;
        }

        fn expireTable(self: *Self, table: usize, now: Timestamp, budget: *u32, catalog: Catalog) bool {
            const Context = struct {
                node: *Self,
                now: Timestamp,
                budget: *u32,
                catalog: Catalog,
            };
            const context: Context = .{ .node = self, .now = now, .budget = budget, .catalog = catalog };
            switch (table) {
                0 => return expirePairs(self, now, budget),
                1 => {
                    const Step = struct {
                        fn keep(at: Timestamp, _: *const @FieldType(Self, "sampled_from").Key, until: *Timestamp) bool {
                            return until.* > at;
                        }
                    };
                    return self.sampled_from.sweep(.periodic, budget, now, Step.keep);
                },
                2 => {
                    // Groups a peer named and has not named since.
                    const Step = struct {
                        fn keep(ctx: Context, key: *const PairKey, until: *u32) bool {
                            if (until.* > ctx.node.upkeep.beat) return true;
                            ctx.node.releaseNamed(key[0], &key[1]);
                            return false;
                        }
                    };
                    return self.named.sweep(.periodic, budget, context, Step.keep);
                },
                3 => {
                    // A WANT place past its lifetime goes with the asker's
                    // standing requests, route marks and interest bits for
                    // the group (seacast.md 4.5 `release_wanted_groups`).
                    const Step = struct {
                        fn keep(ctx: Context, key: *const PairKey, until: *Timestamp) bool {
                            if (until.* > ctx.now) return true;
                            const node = ctx.node;
                            const peer = key[0];
                            const group = key[1];
                            node.accounts.release(peer, .wanted);
                            node.pairs.clearWantP(key.*);
                            const indices: u32 = if (D.params(ctx.catalog, group.type_id)) |params|
                                @min(params.max_indices, max_bitmap_bits)
                            else
                                max_bitmap_bits;
                            for (0..indices) |index| {
                                _ = node.removeStanding(group, @intCast(index), peer);
                                _ = node.removeRoutedStanding(group, @intCast(index), peer);
                            }
                            charge(ctx.budget, indices / 8);
                            return false;
                        }
                    };
                    return self.wanted_groups.sweep(.periodic, budget, context, Step.keep);
                },
                4 => {
                    // `tried`, and `asked_parked` with it, live as long as
                    // an offer does.
                    const Step = struct {
                        fn keep(ctx: Context, ask: Ask, peer: PeerId, at: *Timestamp) bool {
                            if (at.* >= ctx.now -| ctx.node.config.offer_ttl) return true;
                            _ = ctx.node.asked_parked.remove(.{ ask.group, ask.index }, peer);
                            return false;
                        }
                    };
                    return self.tried.sweep(&self.accounts, .periodic, budget, context, Step.keep);
                },
                5 => {
                    // An ask's reservation lives to its deadline, and
                    // while its promise is open: no charge is given back
                    // under an ask that is written and not yet answered
                    // for. One never written goes from its peer's queue
                    // with it.
                    const Step = struct {
                        fn keep(ctx: Context, ask: *const Ask, held: *state.Reservation) bool {
                            const node = ctx.node;
                            if (held.held.state == .verifying or ctx.now < held.deadline) return true;
                            if (node.slots.resolve(held.peer)) |q| {
                                if (held.held.state == .promised and node.promises.contains(ask.*, q)) return true;
                                if (held.held.state == .queued) {
                                    node.sends.cancelAsks(q, ask.group, &.singleton(ask.index));
                                }
                            }
                            node.unchargeAsk(&ask.group, held);
                            return false;
                        }
                    };
                    return self.reserved.sweep(.periodic, budget, context, Step.keep);
                },
                6 => {
                    const Step = struct {
                        fn keep(ctx: Context, key: *const @FieldType(Self, "kept_parks").Key, kept: *state.Provider) bool {
                            if (ctx.now < kept.until) return true;
                            ctx.node.accounts.releaseNode(key[0], .parks);
                            return false;
                        }
                    };
                    return self.kept_parks.sweep(.periodic, budget, context, Step.keep);
                },
                7 => {
                    const Step = struct {
                        fn keep(ctx: Context, key: *const @FieldType(Self, "unwanted").Key, until: *u32) bool {
                            if (until.* > ctx.node.upkeep.beat) return true;
                            ctx.node.accounts.release(key[0], .unwanted);
                            return false;
                        }
                    };
                    return self.unwanted.sweep(.periodic, budget, context, Step.keep);
                },
                else => unreachable,
            }
        }

        /// `HAVE_TTL` and `PUSH_TTL` count down, and offers `OFFER_TTL`
        /// after the announcer's last of the group go. A holding that
        /// lapses takes the peer out of the holders of what it held and
        /// out of the group's claimants.
        fn expirePairs(self: *Self, now: Timestamp, budget: *u32) bool {
            const Lapsed = struct { peer: PeerId, group: GroupId, bits: Bitmap };
            const Batch = InlineVec(Lapsed, 16);
            const Take = struct {
                node: *Self,
                batch: Batch = .{},

                fn expired(take: *@This(), peer: PeerId, group: GroupId, what: Pairs.Expired) void {
                    switch (what) {
                        .holding => |bits| {
                            // The claim goes with the holding that made it.
                            _ = take.node.claims.remove(group, peer);
                            const held = bits.finite() orelse return;
                            var indices = held.iterator();
                            while (indices.next()) |index| _ = take.node.holders.remove(.{ group, index }, peer);
                        },
                        .offers => |bits| {
                            take.batch.push(.{ .peer = peer, .group = group, .bits = bits }) catch unreachable;
                        },
                    }
                }
            };
            const cutoff = now -| self.config.offer_ttl;
            const rounds = budget.*;
            for (0..rounds) |_| {
                if (budget.* == 0) return false;
                var take: Take = .{ .node = self };
                var room = batchRoom(budget, Batch.capacity, Batch.capacity);
                const given = room;
                const lapped = self.pairs.heartbeat(self.upkeep.beat, cutoff, &room, &take, Take.expired);
                budget.* -= given - room;
                // Outside the pass over the pairs, which an offer's end
                // writes to.
                for (take.batch.constSlice()) |*lapsed| self.dropOffers(lapsed.group, &lapsed.bits, lapsed.peer);
                charge(budget, take.batch.len);
                if (lapped) return true;
            }
            return false;
        }
    };
}

test {
    _ = @import("gossip_test.zig");
}
