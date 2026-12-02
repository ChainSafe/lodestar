//! Holdings, claims, probes, repair and sampling (seacast.md 4.6, 4.10).
//!
//! A delayed repair duty is discharged by evidence this node verified: its
//! own decode, a claimant's verified answer to a probe, or a verified
//! sample (rule R12). What peers say they hold may put the duty off once,
//! and no more. A verdict this node could not reach for want of its own
//! room is no verdict: nobody is penalised for it, and the repair is this
//! node's (rule R10).

const std = @import("std");
const assert = std.debug.assert;

const bitmap = @import("bitmap.zig");
const Bitmap = bitmap.Bitmap;
const max_bitmap_bits = bitmap.max_bitmap_bits;
const collections = @import("collections.zig");
const InlineVec = collections.InlineVec;
const message = @import("message.zig");
const node_mod = @import("node.zig");
const Have = message.Have;
const Queued = message.Queued;
const Want = message.Want;
const rng_mod = @import("rng.zig");
const state = @import("state.zig");
const PairKey = state.PairKey;
const PeerSet = state.PeerSet;
const ProbeOutcome = state.ProbeOutcome;
const Token = @import("timers.zig").Token;
const types = @import("types.zig");
const Ask = types.Ask;
const GenerationPeerId = types.GenerationPeerId;
const GroupId = types.GroupId;
const GroupIndex = types.GroupIndex;
const PeerId = types.PeerId;
const RepairVerdict = types.RepairVerdict;
const Timestamp = types.Timestamp;
const TypeId = types.TypeId;
const TypeParams = types.TypeParams;

/// A place a rebuilt chunk fills, with the index it was rebuilt at.
pub const Rebuilt = struct {
    group: GroupId,
    index: u32,
    source: u32,
};

pub const IndexPair = struct { index: u32, source: u32 };

/// The samples held back that one sample's timer has asked before it
/// leaves the rest to `advance`, which is due at once for them.
pub const sample_burst: u32 = 8;

/// The one wait of a sample: its timer, the connection asked, and the
/// scope whose second-phase asks it is counted among. `written_at`: when
/// the ask left for the peer, which answers for it from then on, a whole
/// wait from then (seacast.md 4.10). `inconclusive`: its answer came and
/// got no verdict here, which is not the peer's to answer for (rule R10).
pub const SampleWait = struct {
    token: Token,
    peer: ?GenerationPeerId = null,
    flight: ?GroupId = null,
    written_at: ?Timestamp = null,
    inconclusive: bool = false,
};

/// The node's part of repair. `Self` is a `Node`.
pub fn Methods(comptime Self: type) type {
    return struct {
        const Catalog = Self.Catalog;
        const D = Self.D;

        /// The probe's verdict, once, or none. Settled, the probe's ask is
        /// gated again (seacast.md 4.6 `settle_probe`).
        pub fn settleProbe(self: *Self, group: GroupId, verdict: ProbeOutcome) void {
            const record = self.groups.getMut(&group) orelse return;
            assert(record.deferred == true);
            record.probe_ok = verdict;
            if (record.probe) |index| _ = self.probe_asks.remove(.init(group, index));
            assert(self.probeClaimant(&group, record.probe orelse 0) == null);
        }

        /// Whether `want`'s ask of `index` to `peer` is our probe of it,
        /// not yet answered or judged: written even if another peer's copy
        /// came first (`probe_waits`).
        pub fn probeWaits(self: *const Self, peer: PeerId, want: *const Want, index: u32) bool {
            if (!want.probe) return false;
            const claimant = self.probeClaimant(&want.group, index) orelse return false;
            return claimant == peer;
        }

        /// The claimant our probe of `(group, index)` waits on, if the
        /// probe is open: neither answered nor judged, and its connection
        /// the one probed.
        pub fn probeClaimant(self: *const Self, group: *const GroupId, index: u32) ?PeerId {
            const record = self.groups.get(group) orelse return null;
            if (record.deferred != true or record.probe_ok != null) return null;
            if (record.probe == null or record.probe.? != index) return null;
            return self.slots.resolve(record.probed orelse return null);
        }

        /// `peer`'s copy of `chunk` passed the checks that read no data and
        /// got no verdict here yet: where it is the answer to our probe,
        /// our sample or our ask, the peer has answered, and what this
        /// node could not decide is not held against it (rule R10). The
        /// probe gets no verdict, the sample's wait parks nobody, and the
        /// ask's promise is closed.
        pub fn noteProbeArrival(self: *Self, peer: PeerId, chunk: anytype, catalog: Catalog) void {
            const projected = D.project(catalog, chunk);
            for (projected.constSlice()) |place| {
                const ask: Ask = .init(place[0], place[1]);
                if (self.sample_armed.getMut(ask)) |wait| {
                    if (sampleOf(self, wait, peer)) wait.inconclusive = true;
                }
                if (self.probeClaimant(&place[0], place[1])) |claimant| {
                    if (claimant == peer) self.groups.getMut(&place[0]).?.probe_inconclusive = true;
                }
                if (self.promises.remove(&self.accounts, ask, peer)) |timer| _ = self.timers.cancel(timer);
            }
        }

        fn sampleOf(self: *const Self, wait: *const SampleWait, peer: PeerId) bool {
            const asked = wait.peer orelse return false;
            return asked.value == self.slots.stamp(peer).value;
        }

        /// Whether a chunk at `(group, index)` from `peer` would answer a
        /// probe, a sample or an ask of ours that is open: by its own
        /// place or by one it fills on another axis. Such a chunk is read
        /// though its own group has ended.
        pub fn awaitsReply(self: *const Self, peer: PeerId, group: *const GroupId, index: u32, catalog: Catalog) bool {
            const crossed = D.cross(catalog, group, index);
            for (crossed.constSlice()) |across| {
                const ask: Ask = .init(across[0], across[1]);
                if (self.probeClaimant(&across[0], across[1])) |claimant| {
                    if (claimant == peer) return true;
                }
                if (self.sample_armed.get(ask)) |wait| {
                    if (sampleOf(self, wait, peer)) return true;
                }
                if (self.promises.contains(ask, peer)) return true;
            }
            return false;
        }

        /// A peer's holding, of a type the node has joined (seacast.md 4.6
        /// `on_holding`).
        pub fn onHolding(self: *Self, peer: PeerId, have: Have, now: Timestamp, catalog: Catalog) void {
            self.tick(now);
            const group = have.group;
            if (!self.slots.contains(peer) or !D.joined(catalog, group.type_id)) return;
            if (self.ended(&group)) {
                // Past the domain's window nothing is kept of the group;
                // the room of what was written to the peer is free.
                var named = have.bits.iterator();
                while (named.next()) |index| _ = self.sends.windowRelease(peer, group, index, &self.timers);
                return;
            }
            const params = D.params(catalog, group.type_id).?;
            if (!have.bits.allBelow(@min(params.max_indices, max_bitmap_bits))) return;
            if (!self.validHave(&have)) {
                self.penalise(peer, .invalid_have_bitmap);
                return;
            }
            if (!self.admitGroup(peer, &group)) return;
            const key: PairKey = .{ peer, group };
            var entry = self.pairs.peerHas(key) orelse types.HaveEntry{};
            const told = have.bits.toBitmap();
            const newly = told.andNot(&entry.bits);
            entry.bits.bitOrAssign(&told);
            entry.ttl = self.config.have_ttl;
            entry.claim_all = entry.claim_all or have.claim_all;
            entry.complete = entry.complete or have.complete;
            self.pairs.setPeerHas(key, entry) catch {};
            // The holders follow the holding as it is kept: an index the
            // pair's record has no room for names no holder.
            const kept = self.pairs.hasBits(key);

            // A group this node has not opened has no claim to act on and
            // no holders to count: both are taken from the holding when it
            // opens. A peer is a claimant only on a link that joined the
            // type (seacast.md 4.3).
            const open = if (self.groups.get(&group)) |record| record.isOpen() else false;
            if (open) {
                const claims = (self.pairs.peerHas(key) orelse types.HaveEntry{}).claim_all;
                if (have.claim_all and claims and self.isLinked(peer, group.type_id)) {
                    self.noteClaim(peer, group, now, catalog);
                }
                if (newly.finite()) |fresh| {
                    var indices = fresh.iterator();
                    while (indices.next()) |i| {
                        if (kept.has(i)) self.holders.insert(.{ group, i }, peer) catch {};
                    }
                }
            }
            // A bit held already frees room too: a copy written since, as
            // a probe's answer (seacast.md 4.3).
            self.holdingReleases(peer, group, &have.bits, catalog);
        }

        /// The claimant's own copy of the probed index, verified, passes
        /// the probe and closes its promise (seacast.md 4.6
        /// `probe_answer`).
        pub fn probeAnswer(self: *Self, group: GroupId, index: u32, sender: PeerId) void {
            const claimant = self.probeClaimant(&group, index) orelse return;
            if (claimant != sender) return;
            self.settleProbe(group, .passed);
            if (self.promises.remove(&self.accounts, .init(group, index), sender)) |timer| {
                _ = self.timers.cancel(timer);
            }
            assert(self.groups.get(&group).?.probe_ok == .passed);
            assert(!self.probe_asks.contains(.init(group, index)));
        }

        fn countOfGroup(self: *const Self, group: *const GroupId) ?u32 {
            const record = self.groups.get(group) orelse return null;
            const shape = record.hdr orelse return null;
            return shape.n;
        }

        fn heldBits(self: *const Self, group: *const GroupId) Bitmap {
            const received = self.groups.bits(group, .received) orelse Bitmap.empty;
            const rebuilt = self.groups.bits(group, .rebuilt) orelse Bitmap.empty;
            return received.bitOr(&rebuilt);
        }

        /// Our holdings with those of our relation peers that have not
        /// claimed the group whole (`known_in_scope(g)`). What the peers
        /// hold is what they said: it discharges no duty (rule R12).
        pub fn knownInScope(self: *const Self, group: *const GroupId, catalog: Catalog) Bitmap {
            var known = self.groups.bits(group, .mine) orelse Bitmap.empty;
            var scope = self.peersOf(self.suppressionScope(group, catalog));
            while (scope.next()) |q| {
                if (self.inSet(.{ .claims = group.* }, q)) continue;
                known.bitOrAssign(&self.pairs.hasBits(.{ q, group.* }));
            }
            return known;
        }

        /// Our holdings with what our relation peers on the other axis
        /// hold of the chunks of `group` (`known_across(g)`).
        pub fn knownAcross(self: *const Self, group: *const GroupId, catalog: Catalog) Bitmap {
            var known = self.groups.bits(group, .mine) orelse Bitmap.empty;
            const n = countOfGroup(self, group) orelse return known;
            // By the holders of each chunk, a row of peers a place: no
            // walk over the peers (rule R9). Holders are counted for the
            // groups this node has open.
            const width = self.linked.width();
            for (0..@min(n, max_bitmap_bits)) |at| {
                const i: u32 = @intCast(at);
                if (known.has(i)) continue;
                const crossed = D.cross(catalog, group, i);
                held: for (crossed.constSlice()) |across| {
                    const scope = self.suppressionScope(&across[0], catalog);
                    for (0..width) |w| {
                        if (self.holders.word(across, w) & self.setWord(scope, w) == 0) continue;
                        known.set(i);
                        break :held;
                    }
                }
            }
            return known;
        }

        /// Whether a chunk of `group` that is in our own interest on the
        /// other axis is not held (`owed_missing(g)`).
        pub fn owedMissing(self: *const Self, group: *const GroupId, catalog: Catalog) bool {
            const n = countOfGroup(self, group) orelse return false;
            const have = heldBits(self, group);
            for (0..@min(n, max_bitmap_bits)) |at| {
                const i: u32 = @intCast(at);
                if (have.has(i)) continue;
                const crossed = D.cross(catalog, group, i);
                for (crossed.constSlice()) |across| {
                    const interest = self.groups.bits(&across[0], .interest) orelse
                        D.ownInterest(catalog, &across[0]);
                    if (interest.has(across[1])) return true;
                }
            }
            return false;
        }

        /// Whether `group` needs this node's repair (seacast.md 4.6
        /// `repair_verdict`), by a sample of what it lacks, asked of the
        /// custodians and verified as it comes. Only verified evidence
        /// says it does not (rule R12): a sample that could not be asked
        /// or kept for want of room is none, and the verdict is then
        /// `not_repaired`, which has this node rebuild.
        pub fn repairVerdict(self: *Self, group: GroupId, now: Timestamp, catalog: Catalog) RepairVerdict {
            const params = D.params(catalog, group.type_id) orelse return .not_repaired;
            const steps = params.repair_sample orelse return .not_repaired;
            const record = self.groups.getMut(&group) orelse return .not_repaired;
            const n = @min(countOfGroup(self, &group) orelse return .not_repaired, max_bitmap_bits);
            if (steps.len == 0) return .not_repaired;
            const k = record.rsample_step orelse 0;
            const have = heldBits(self, &group);
            var lacking: usize = 0;
            for (0..n) |i| lacking += @intFromBool(!have.has(@intCast(i)));
            // Nothing is lacking: held here, and verified as it came.
            if (lacking == 0) return .repaired;

            if (k > 0) {
                assert(k <= steps.len);
                const sampled = self.rsamples.get(group) orelse return .not_repaired;
                const lost = &self.index_scratch;
                lost.clear();
                for (sampled.constSlice()) |i| {
                    if (!have.has(i)) lost.push(i) catch unreachable;
                }
                const step = steps[k - 1];
                // A sample smaller than the step asks for tells of the
                // group only if nothing else is lacking.
                const whole = sampled.len >= step[0] or lacking == lost.len;
                if (whole and lost.len <= step[1]) return .repaired;
                if (k == steps.len and (record.rsample_final orelse false)) return .not_repaired;
                var reasked = false;
                if (params.repair_reask) {
                    for (lost.constSlice()) |i| {
                        if (self.askCustodian(group, i, now, catalog)) reasked = true;
                    }
                }
                if (k == steps.len) {
                    if (!reasked) return .not_repaired;
                    record.rsample_final = true;
                    return .asked;
                }
            }

            assert(k < steps.len);
            // No room to keep a sample of this group: none is asked for.
            if (!self.rsamples.hasRoom(group)) return .not_repaired;
            const existing = self.rsamples.get(group);
            var want = steps[k][0] -| (if (existing) |sampled| sampled.len else 0);
            const pool = &self.pool_scratch;
            pool.clear();
            for (0..n) |at| {
                const i: u32 = @intCast(at);
                const sampled_before = if (existing) |sampled| sampled.contains(i) else false;
                if (!have.has(i) and !sampled_before) pool.push(i) catch unreachable;
            }
            rng_mod.shuffle(&self.rng, u32, pool.slice());
            for (pool.constSlice()) |i| {
                if (want == 0) break;
                if (!self.askCustodian(group, i, now, catalog)) continue;
                const kept = self.rsamples.getOrAdd(group) catch unreachable;
                if (kept.fresh) kept.value.len = 0;
                kept.value.push(i) catch break;
                want -= 1;
            }
            record.rsample_step = k + 1;
            const asked = if (self.rsamples.get(group)) |sampled| !sampled.isEmpty() else false;
            return if (asked) .asked else .not_repaired;
        }

        const Custodian = struct {
            group: GroupId,
            index: u32,
            across: GroupIndex,
            catalog: Catalog,

            fn accepts(ask: *const Custodian, node: *const Self, q: PeerId) bool {
                if (node.inSet(.{ .claims = ask.group }, q)) return false;
                if (node.rsample_asked.contains(.{ ask.group, ask.index, q })) return false;
                return node.interestOfPeer(q, &ask.across[0], ask.catalog).has(ask.across[1]);
            }
        };

        /// Asks a custodian of the other axis for the chunk at `(group,
        /// index)`: one that has not claimed the group whole and was not
        /// asked for it before (`ask_custodian(g, i)`). `false`: nobody
        /// was asked.
        pub fn askCustodian(self: *Self, group: GroupId, index: u32, now: Timestamp, catalog: Catalog) bool {
            _ = now;
            const crossed = D.cross(catalog, &group, index);
            if (crossed.isEmpty()) return false;
            const across = crossed.constSlice()[0];
            if (self.ended(&across[0])) return false;
            const ask: Custodian = .{ .group = group, .index = index, .across = across, .catalog = catalog };
            const q = self.chooseOne(self.links(across[0].type_id), &ask, Custodian.accepts) orelse return false;
            const asked = .{ group, index, q };
            if (!self.rsample_asked.hasRoom(asked)) return false;
            if (!self.enqueue(q, .fromWant(.initDirect(across[0], .singleton(across[1]))), false)) return false;
            _ = self.rsample_asked.insert(asked) catch unreachable;
            assert(self.isLinked(q, across[0].type_id) and !self.inSet(.{ .claims = group }, q));
            return true;
        }

        /// The delayed decode duty of `group` is due (`reconsider(g, at)`).
        /// Its timer has fired and is no longer armed.
        pub fn reconsider(self: *Self, group: GroupId, now: Timestamp, catalog: Catalog) void {
            const record = self.groups.getMut(&group) orelse return;
            assert(record.reconsider_timer == null);
            record.reconsider_at = null;
            if (record.state != .complete or self.ended(&group)) return;
            const t = group.type_id;
            const params = D.params(catalog, t) orelse return;

            // The probe's verdict, once: only the claimant's own copy
            // passes it, whichever peer brought the chunk. It fails where
            // the probe was written, a whole `DEFER_WINDOW` has run since
            // (a wait the group's end cut short is no verdict) and no copy
            // of its answer waits on this node (seacast.md 4.6; rule R10).
            // A probe that failed proves nothing of its claimant, which
            // may have ended the group since it claimed it, as this node
            // cannot see: it is held against nobody. The claimant is no
            // claimant of the group here any more, its node is parked for
            // the group's asks, and our own repair goes on below.
            if (record.deferred == true and record.probe_ok == null) {
                const waited = if (record.probe_written_at) |at| now -| at >= params.defer_window else false;
                assert(!record.probe_sent or record.probe_written_at != null);
                if (record.probe_sent and waited and !record.probe_inconclusive) {
                    const claimant = if (record.probed) |stamp| self.slots.resolve(stamp) else null;
                    self.settleProbe(group, .failed);
                    if (claimant) |q| {
                        _ = self.claims.remove(group, q);
                        const already = self.parked(q, &group, now);
                        const park = .{ self.slots.get(q).?.node_id, group };
                        const kept = self.putPark(park, .{ .state = .parked, .until = now +| self.config.park_ttl });
                        if (kept and !already) self.strike(q, now);
                        assert(!self.inSet(.{ .claims = group }, q));
                    }
                } else self.settleProbe(group, .none);
            }
            const shape = record.hdr orelse return;
            const n = shape.n;
            const deferred = record.deferred orelse false;
            // A wait is taken only where it leaves a window for this
            // node's own repair before the group's end (seacast.md 4.6).
            const room = self.roomToWait(record, params, now);

            // The claim held, on a group we take part in, and its repair
            // reached us.
            if (deferred and record.probe_ok == .passed and
                D.wantsFamily(catalog, t, D.family(catalog, &group)) and !self.owedMissing(&group, catalog))
            {
                if (params.repair_sample == null) return;
                switch (self.repairVerdict(group, now, catalog)) {
                    .repaired => return,
                    .asked => {
                        self.armWait(group, record, now +| params.sample_wait, params, now) catch {};
                        return;
                    },
                    .not_repaired => {},
                }
            }

            // Held around us by what peers say: on its way, so wait once.
            // A false holding costs one window.
            if (room and !(record.waited orelse false) and !deferred) {
                const around = self.knownInScope(&group, catalog).bitOr(&self.knownAcross(&group, catalog));
                if (around.isUnbounded() or around.popcount() >= n) {
                    record.waited = true;
                    self.armWait(group, record, now +| params.defer_window, params, now) catch {};
                    return;
                }
            }

            if (room and !deferred and reliableClaim(self, &group, now)) {
                self.deferOnClaim(group, now, catalog);
                return;
            }

            // The late decode claim, as at K.
            // With no room for the claim or the job the duty stays due,
            // and is taken up as soon as there is room (`retryReady`), or
            // by the next upkeep: it does not wait out a heartbeat past
            // the cutoff.
            const whole: Bitmap = .allBits(n);
            if (!self.groups.canRecord(&group)) {
                record.reconsider_at = now;
                return;
            }
            self.startDecode(group) catch {
                record.reconsider_at = now;
                record.ready = true;
                _ = self.ready_groups.insert(group) catch {};
                return;
            };
            record.ready = false;
            record.state = .decoding;
            self.groups.putBits(group, .mine, whole) catch unreachable;
            assert(record.decode_job != 0 and record.reconsider_timer == null);
            assert(self.decodingUnder(.{
                .node = self.instance,
                .group = group,
                .generation = record.generation,
                .job = record.decode_job,
            }) != null);
            self.tell(group, catalog);
        }

        /// Whether a wait of one `DEFER_WINDOW` from `now` leaves another
        /// before the group's deadline, for this node's own decode and
        /// what it pushes of it: a wait on what peers say is never taken
        /// out of the time the fallback needs.
        pub fn roomToWait(self: *const Self, record: *const state.Group, params: *const TypeParams, now: Timestamp) bool {
            const cutoff = self.repairCutoff(record, params) orelse return true;
            return now +| params.defer_window <= cutoff;
        }

        /// When this node's own repair of the group starts at the latest,
        /// whatever it waits for from peers: one `DEFER_WINDOW` before the
        /// group's end (`Node.expiryOf`), the domain's deadline or the end
        /// of its idle time, which the decode and what is pushed of it
        /// take (seacast.md 4.6). No wait on a peer is armed past it.
        pub fn repairCutoff(self: *const Self, record: *const state.Group, params: *const TypeParams) ?Timestamp {
            const end = self.expiryOf(record) orelse return null;
            return end -| params.defer_window;
        }

        /// Arms the group's duty at `at`, cut to `repairCutoff`: the
        /// duty's own delay and every wait on a peer are armed so.
        pub fn armWait(
            self: *Self,
            group: GroupId,
            record: *state.Group,
            at: Timestamp,
            params: *const TypeParams,
            now: Timestamp,
        ) collections.Error!void {
            var cut = at;
            if (self.repairCutoff(record, params)) |cutoff| cut = @min(cut, @max(cutoff, now));
            return self.armRecord(group, record, cut, now);
        }

        /// `peer` claims `group` whole (seacast.md 4.6 `note_claim`): our
        /// own decode, if one is armed, is put off for a probe of the
        /// claim.
        pub fn noteClaim(self: *Self, peer: PeerId, group: GroupId, now: Timestamp, catalog: Catalog) void {
            if (!self.slots.contains(peer) or self.ended(&group)) return;
            self.claims.insert(group, peer) catch return;
            const record = self.groups.get(&group) orelse return;
            if (record.reconsider_at == null or record.state != .complete or (record.deferred orelse false)) return;
            const params = D.params(catalog, group.type_id) orelse return;
            if (!self.roomToWait(record, params, now)) return;
            const shape = record.hdr orelse return;
            const mine = self.groups.bits(&group, .mine) orelse Bitmap.empty;
            if (mine.isUnbounded() or mine.popcount() >= shape.n) return;
            if (reliableClaim(self, &group, now)) self.deferOnClaim(group, now, catalog);
        }

        const Reliable = struct {
            fn accepts(now: Timestamp, node: *const Self, q: PeerId) bool {
                return !node.unreliable(q, now);
            }
        };

        /// Whether a node that is not unreliable claims `group` whole: our
        /// own repair is put off for the claim of no other.
        fn reliableClaim(self: *const Self, group: *const GroupId, now: Timestamp) bool {
            var claimants = self.peersOf(.{ .claims = group.* });
            while (claimants.next()) |q| {
                if (Reliable.accepts(now, self, q)) return true;
            }
            return false;
        }

        /// Puts our decode off once for a claim, and verifies the claim by
        /// one ask of an index we lack (seacast.md 4.6 `defer_on_claim`).
        /// A probe that cannot be made has no verdict, and our own repair
        /// is reconsidered at the duty's own time.
        pub fn deferOnClaim(self: *Self, group: GroupId, now: Timestamp, catalog: Catalog) void {
            const record = self.groups.getMut(&group) orelse return;
            assert(record.state == .complete and !(record.deferred orelse false));
            const shape = record.hdr orelse return;
            const params = D.params(catalog, group.type_id) orelse return;
            const mine = self.groups.bits(&group, .mine) orelse Bitmap.empty;
            const n = @min(shape.n, max_bitmap_bits);
            var lacked: u32 = 0;
            for (0..n) |i| lacked += @intFromBool(!mine.has(@intCast(i)));
            if (lacked == 0) return;
            // An index we lack, at random: the claimant cannot tell which.
            var skip = rng_mod.below(&self.rng, lacked);
            const probe: u32 = for (0..n) |at| {
                const i: u32 = @intCast(at);
                if (mine.has(i)) continue;
                if (skip == 0) break i;
                skip -= 1;
            } else unreachable;
            const q = self.chooseOne(.{ .claims = group }, now, Reliable.accepts) orelse return;
            const ask: Ask = .init(group, probe);
            const duty_at = record.reconsider_at orelse now;
            record.deferred = true;
            record.duty_at = duty_at;
            record.probe_sent = false;
            record.probe_written_at = null;
            record.probe_inconclusive = false;
            record.probe_ok = null;

            // No probe without its promise, its exemption from the gate
            // and its place in the queue.
            const sent = made: {
                if (!self.promises.hasRoom(&self.accounts, ask, q) or self.timers.isFull()) break :made false;
                if (!self.probe_asks.hasRoom(ask)) break :made false;
                record.probe = probe;
                record.probed = self.slots.stamp(q);
                _ = self.addOffer(ask, q, now);
                self.tried.insert(&self.accounts, ask, q, now) catch {};
                _ = self.probe_asks.insert(ask) catch unreachable;
                // Its promise starts at its write (`promiseAsks`).
                break :made self.enqueue(q, .fromWant(.initProbe(group, .singleton(probe))), false);
            };
            if (!sent) {
                self.settleProbe(group, .none);
                self.armRecord(group, record, @max(now, duty_at), now) catch {};
                return;
            }
            assert(self.probe_asks.contains(ask) and self.probeClaimant(&group, probe).? == q);
            assert(!record.probe_sent and record.probe_written_at == null);
            self.armWait(group, record, @max(duty_at, now +| params.defer_window), params, now) catch {};
        }

        /// The peers a rebuilt chunk of `group` may be repaired to, into
        /// the node's peer scratch (`REPAIR_TO`): the policy's, or those
        /// we push the family and those with an interest of their own.
        fn repairCandidates(self: *Self, group: *const GroupId, params: *const TypeParams, catalog: Catalog) void {
            self.peer_scratch.clear();
            if (D.repairTo(catalog, group)) |custom| {
                for (custom.constSlice()) |q| {
                    if (q >= self.slots.capacity() or !self.slots.contains(q)) continue;
                    if (self.peer_scratch.contains(q)) continue;
                    self.peer_scratch.push(q) catch unreachable;
                }
                return;
            }
            const t = group.type_id;
            const fam = D.family(catalog, group);
            const colours = @max(1, params.m);
            for (self.peers.constSlice()) |q| {
                // A peer that takes every index is repaired through the
                // relation only; one with an interest of its own, a
                // custodian, wherever it is.
                const w: usize = @intCast(q / 64);
                const related = self.linked.word(t, w) & self.push_out.familyWord(t, fam, colours, w);
                const in_relation = related & (@as(u64, 1) << @intCast(q % 64)) != 0;
                const join = self.joinRecv(q, t);
                const takes_all = if (join) |theirs| theirs.interest == .all else false;
                if (in_relation or (!takes_all and !self.interestOfPeer(q, group, catalog).isEmpty())) {
                    self.peer_scratch.push(q) catch unreachable;
                }
            }
        }

        /// Pushes or offers the chunks a decode of `group` rebuilt, over
        /// each group they fill (seacast.md 4.6 `push_rebuilt`): the
        /// places of `rebuilt_scratch`, each one a place the chunk was
        /// kept at (rule R7).
        pub fn pushRebuilt(self: *Self, group: GroupId, now: Timestamp, catalog: Catalog) void {
            const items = &self.rebuilt_scratch;
            assert(items.len <= max_bitmap_bits * collections.max_projected);
            for (items.constSlice()) |*item| {
                assert(self.chunks.containsKey(.{ item.group, item.index }));
                assert(self.chunks.containsKey(.{ group, item.source }));
            }
            for (items.constSlice(), 0..) |*first, at| {
                const across = first.group;
                const seen = for (items.constSlice()[0..at]) |*before| {
                    if (before.group.eql(&across)) break true;
                } else false;
                if (seen or self.ended(&across) or self.dropped(&across)) continue;
                const params = D.params(catalog, across.type_id) orelse continue;
                const shape = (if (self.groups.get(&across)) |record| record.hdr else null) orelse
                    D.shapeByGroup(catalog, &across) orelse continue;
                if (params.repair_budget and params.eager) {
                    pushAsSource(self, group, across, params, items.constSlice()[at..], now, catalog);
                } else {
                    pushToRepair(self, group, across, shape.k, params, items.constSlice()[at..], now, catalog);
                }
            }
        }

        fn pushToRepair(
            self: *Self,
            group: GroupId,
            across: GroupId,
            k: u32,
            params: *const TypeParams,
            items: []const Rebuilt,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            assert(items.len > 0 and items[0].group.eql(&across));
            assert(self.groups.get(&group).?.state == .complete);
            repairCandidates(self, &across, params, catalog);
            rng_mod.shuffle(&self.rng, PeerId, self.peer_scratch.slice());
            for (self.peer_scratch.constSlice()) |q| {
                const key: PairKey = .{ q, across };
                if (self.pairs.peerHas(key)) |entry| {
                    if (entry.complete) continue;
                }
                const known = self.pairs.hasBits(key).bitOr(&self.pairs.pushedBits(key));
                if (known.isUnbounded() or known.popcount() >= k) continue;
                const short = k - known.popcount();
                const wanted = self.interestOfPeer(q, &across, catalog);
                const lacks = &self.lack_scratch;
                lacks.clear();
                for (items) |*item| {
                    if (!item.group.eql(&across) or known.has(item.index) or !wanted.has(item.index)) continue;
                    lacks.push(.{ .index = item.index, .source = item.source }) catch break;
                }
                rng_mod.shuffle(&self.rng, IndexPair, lacks.slice());
                for (lacks.constSlice()[0..@min(short, lacks.len)]) |lack| {
                    if (!params.eager) {
                        self.announce(q, across, .singleton(lack.index), catalog);
                        continue;
                    }
                    if (!self.chunks.containsKey(.{ group, lack.source })) continue;
                    const item: Queued = .{ .chunk = .{ .group = group, .index = lack.source, .solicited = false } };
                    if (self.enqueue(q, item, false)) {
                        self.notePush(q, across, lack.index, now, catalog);
                    } else {
                        self.owe(q, across, .singleton(lack.index)) catch {};
                    }
                }
            }
        }

        /// Pushes each rebuilt chunk to `R_NODE` peers lacking it and
        /// offers it to the rest (seacast.md 4.6 `push_rebuilt_as_source`,
        /// `REPAIR_BUDGET`).
        fn pushAsSource(
            self: *Self,
            group: GroupId,
            across: GroupId,
            params: *const TypeParams,
            items: []const Rebuilt,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            assert(items.len > 0 and items[0].group.eql(&across));
            assert(params.repair_budget and params.eager);
            repairCandidates(self, &across, params, catalog);
            const budget = self.config.rNode();
            for (items) |*item| {
                if (!item.group.eql(&across) or !self.chunks.containsKey(.{ group, item.source })) continue;
                const entry: Queued = .{ .chunk = .{ .group = group, .index = item.source, .solicited = false } };
                // Each chunk in an order of its own, from the same start.
                self.shuffle_scratch.clear();
                for (self.peer_scratch.constSlice()) |q| self.shuffle_scratch.push(q) catch unreachable;
                rng_mod.shuffle(&self.rng, PeerId, self.shuffle_scratch.slice());
                var pushed: usize = 0;
                for (self.shuffle_scratch.constSlice()) |q| {
                    const key: PairKey = .{ q, across };
                    const complete = if (self.pairs.peerHas(key)) |held| held.complete else false;
                    const known = self.pairs.hasBits(key).bitOr(&self.pairs.pushedBits(key));
                    if (complete or known.has(item.index)) continue;
                    if (!self.interestOfPeer(q, &across, catalog).has(item.index)) continue;
                    if (pushed >= budget) {
                        self.announce(q, across, .singleton(item.index), catalog);
                        continue;
                    }
                    pushed += 1;
                    if (self.enqueue(q, entry, false)) {
                        self.notePush(q, across, item.index, now, catalog);
                    } else {
                        self.owe(q, across, .singleton(item.index)) catch {};
                    }
                }
            }
        }

        /// Asks for `bits` of `group` as a sampler (seacast.md 4.10
        /// `sample`): every index at once, one peer each. `bits` is
        /// finite.
        pub fn sample(self: *Self, group: GroupId, bits: Bitmap, now: Timestamp, catalog: Catalog) void {
            self.tick(now);
            const declared = bits.finite() orelse return;
            if (declared.isEmpty() or self.ended(&group) or !D.joined(catalog, group.type_id)) return;
            const interest = (self.groups.bits(&group, .interest) orelse Bitmap.empty).bitOr(&bits);
            self.groups.putBits(group, .interest, interest) catch return;
            const record = self.groups.getMut(&group).?;
            if (record.known_at == null) record.known_at = now;
            var indices = declared.iterator();
            while (indices.next()) |i| askSample(self, group, i, true, now, catalog);
        }

        fn unreachableSample(self: *Self, group: GroupId, index: u32) void {
            self.unreachables.pushBack(.{ .group = group, .bits = .singleton(index) }) catch {};
        }

        /// Whom a sample may be asked of.
        const Class = enum(u2) {
            /// A peer that serves the index.
            serves,
            /// One that passes the request on.
            routes,
            /// One of high custody that serves it.
            high,
        };

        const Sampled = struct {
            group: GroupId,
            scope: GroupId,
            index: u32,
            now: Timestamp,
            of: Class,
            catalog: Catalog,

            fn class(ask: *const Sampled, node: *const Self, q: PeerId) ?Class {
                if (node.sampled_from.containsKey(.{ ask.scope, q })) return null;
                if (node.parked(q, &ask.group, ask.now)) return null;
                const t = ask.group.type_id;
                const join = node.joinRecv(q, t) orelse return null;
                const serves = join.interest != .declared and
                    node.interestOfPeer(q, &ask.group, ask.catalog).has(ask.index);
                if (!serves) return if (join.duty == .forward) .routes else null;
                return if (D.highCustody(ask.catalog, t, join)) .high else .serves;
            }

            fn accepts(ask: *const Sampled, node: *const Self, q: PeerId) bool {
                const of = ask.class(node, q) orelse return false;
                return of == ask.of;
            }
        };

        /// Arms the one wait of a sample. `false`: no timer or no record of
        /// it has room, or the group's life has no time left to wait in,
        /// and nothing is armed.
        fn armSample(
            self: *Self,
            ask: Ask,
            wait: types.Duration,
            peer: ?GenerationPeerId,
            first: bool,
            flight: ?GroupId,
            now: Timestamp,
        ) bool {
            if (!self.sample_armed.hasRoom(ask) or self.timers.isFull()) return false;
            if (self.noTimeLeft(&ask.group, now +| wait, now)) return false;
            assert(!self.sample_armed.containsKey(ask));
            const event: types.TimerEvent = .{
                .resample = .{ .group = ask.group, .index = ask.index, .peer = peer, .first = first },
            };
            const token = self.timers.arm(self.capAtExpiry(&ask.group, now +| wait, now), event) catch unreachable;
            _ = self.sample_armed.put(ask, .{ .token = token, .peer = peer, .flight = flight }) catch unreachable;
            return true;
        }

        /// A sample's wait is over, by its timer or with its group: the
        /// place it held among its scope's second-phase asks is free, and
        /// the samples of the scope held back are asked by `advance`.
        /// The count is the scope's waits', not the scope's record's: it
        /// is kept while one of them is armed, whatever becomes of a group
        /// that has the scope's id, so that a wait gives back the place it
        /// took and no other.
        pub fn endSampleFlight(self: *Self, wait: *const SampleWait) void {
            const scope = wait.flight orelse return;
            self.samples_wake = true;
            const count = self.samples_in_flight.getMut(scope).?;
            assert(count.* > 0);
            count.* -= 1;
            if (count.* == 0) _ = self.samples_in_flight.remove(scope);
        }

        /// The ask of the sample `ask` leaves for `peer` now: from here on
        /// the peer answers for it, and has the sample's whole `wait` from
        /// here to do so (`resample`). The sample's one timer is armed
        /// again for it, in the place it had.
        pub fn sampleWritten(self: *Self, peer: PeerId, ask: Ask, params: *const TypeParams, now: Timestamp) void {
            const armed = self.sample_armed.getMut(ask) orelse return;
            if (!sampleOf(self, armed, peer) or armed.written_at != null) return;
            armed.written_at = now;
            if (!self.timers.cancel(armed.token)) return;
            const event: types.TimerEvent = .{
                .resample = .{ .group = ask.group, .index = ask.index, .peer = armed.peer, .first = armed.flight == null },
            };
            const wait = sampleWindow(params, armed.flight == null);
            armed.token = self.timers.arm(self.capAtExpiry(&ask.group, now +| wait, now), event) catch unreachable;
        }

        /// The wait a sample's ask is given: the first phase's, or the
        /// second's.
        fn sampleWindow(params: *const TypeParams, first: bool) types.Duration {
            return if (first) params.sample_retry else params.sample_retry2;
        }

        /// Holds a second-phase sample back until its scope has room, in a
        /// place the reclaim pass left vacant if the line is full.
        fn holdSample(self: *Self, held: node_mod.HeldSample) bool {
            if (self.held_samples.pushBack(held)) |_| return true else |_| {}
            if (self.held_vacant == 0) return false;
            for (0..self.held_samples.len) |at| {
                const item = self.held_samples.getMut(at).?;
                if (item.* != null) continue;
                item.* = held;
                self.held_vacant -= 1;
                return true;
            }
            unreachable;
        }

        /// One sample to one peer, never one asked for another sample of
        /// the scope: a link of ordinary custody that serves it, else a
        /// routed request through a forwarding link, else, after the first
        /// phase, a link of high custody (`ask_sample`). A sample that
        /// cannot be asked, or whose wait cannot be kept, is told the host
        /// as out of reach. The peer chosen is marked for its scope at
        /// once, so that no other sample of the scope goes to it, and
        /// answers for the sample only once the ask is written to it.
        fn askSample(self: *Self, group: GroupId, index: u32, first: bool, now: Timestamp, catalog: Catalog) void {
            if (self.groups.hasBit(&group, .mine, index) or self.ended(&group)) return;
            const t = group.type_id;
            const params = D.params(catalog, t) orelse return;
            const ask: Ask = .init(group, index);
            // One wait a sample: it is asked again when that runs out.
            if (self.sample_armed.containsKey(ask)) return;
            const scope = D.sampleScope(catalog, &group);
            const in_flight = if (self.samples_in_flight.get(scope)) |count| count.* else 0;
            if (!first and in_flight >= @max(1, self.config.sample_outstanding)) {
                // Asked when a second-phase ask ends.
                if (!holdSample(self, .{ .scope = scope, .group = group, .index = index })) {
                    unreachableSample(self, group, index);
                }
                return;
            }
            var asked: Sampled = .{
                .group = group,
                .scope = scope,
                .index = index,
                .now = now,
                .of = .serves,
                .catalog = catalog,
            };
            var counts: [3]usize = @splat(0);
            var linked = self.peersOf(self.links(t));
            while (linked.next()) |q| {
                if (asked.class(self, q)) |of| counts[@intFromEnum(of)] += 1;
            }
            var hops: u8 = 0;
            if (counts[@intFromEnum(Class.serves)] > 0) {
                asked.of = .serves;
            } else if (counts[@intFromEnum(Class.routes)] > 0) {
                asked.of = .routes;
                hops = params.route_hops;
            } else if (!first and counts[@intFromEnum(Class.high)] > 0) {
                asked.of = .high;
            } else if (first) {
                // Only high custody serves it, or nobody yet: the second
                // phase.
                if (!armSample(self, ask, params.sample_retry, null, true, null, now)) {
                    unreachableSample(self, group, index);
                }
                return;
            } else {
                // Nobody left to ask: missing, for the application's
                // verdict.
                unreachableSample(self, group, index);
                return;
            }
            const q = self.chooseOne(self.links(t), &asked, Sampled.accepts) orelse return;
            const flight_room = first or in_flight > 0 or self.samples_in_flight.hasRoom(scope);
            if (!self.sampled_from.hasRoom(.{ scope, q }) or !flight_room) {
                unreachableSample(self, group, index);
                return;
            }
            // No promise timer: the waits are the WANT's own (seacast.md
            // 4.5).
            var want: Want = .initStanding(group, .singleton(index));
            want.hops = hops;
            want.sample = true;
            const queued = self.sends.hasQueueRoom(q);
            const wait = sampleWindow(params, first);
            const flight: ?GroupId = if (first) null else scope;
            // A peer whose queue has no room is not asked, and answers for
            // nothing: the wait then ends for another peer.
            if (!armSample(self, ask, wait, if (queued) self.slots.stamp(q) else null, first, flight, now)) {
                unreachableSample(self, group, index);
                return;
            }
            if (!first) {
                const count = self.samples_in_flight.getOrPut(scope, 0) catch unreachable;
                count.* += 1;
            }
            if (!queued) return;
            _ = self.sampled_from.put(.{ scope, q }, now +| self.config.group_ttl) catch unreachable;
            const sent = self.enqueue(q, .fromWant(want), false);
            assert(sent);
        }

        /// A sampler's wait on `peer` ran out (`resample(g, i, q, first)`):
        /// a sample still missing goes to another peer, with the short
        /// wait, and the asks held back take the place freed. `timer` is
        /// the one that fired: stale unless it is the one the sample has
        /// on record. The peer is parked only if the ask was written to
        /// it, a whole wait has run since, and no answer of its came that
        /// this node could not decide on.
        pub fn resample(
            self: *Self,
            group: GroupId,
            index: u32,
            peer: ?GenerationPeerId,
            first: bool,
            timer: Token,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            const ask: Ask = .init(group, index);
            const armed = self.sample_armed.get(ask) orelse return;
            if (!armed.token.eql(timer)) return;
            const wait = self.sample_armed.remove(ask).?;
            assert(first == (wait.flight == null));
            _ = peer;
            self.endSampleFlight(&wait);
            const params = D.params(catalog, group.type_id) orelse return;
            if (!self.groups.hasBit(&group, .mine, index) and !self.ended(&group)) {
                // It held or should have held it; a first hop may have had
                // no route. Not a connection closed since: another may
                // have its peer id.
                if (wait.peer) |stamp| {
                    if (self.slots.resolve(stamp)) |q| {
                        const park = .{ self.slots.get(q).?.node_id, group };
                        const waited = if (wait.written_at) |at| now -| at >= sampleWindow(params, first) else false;
                        if (waited and !wait.inconclusive) {
                            const until = now +| self.config.park_ttl;
                            _ = self.putPark(park, .{ .state = .parked, .until = until });
                        }
                    }
                }
                askSample(self, group, index, false, now, catalog);
            }
            // Room left in flight goes to the samples held back, also when
            // this group has ended: they may be of another group of the
            // scope (seacast.md 4.10).
            var burst: u32 = sample_burst;
            self.wakeSamples(&burst, now, catalog);
        }

        /// The samples held back whose scope has room in flight are asked,
        /// a unit of `budget` each one seen. A pass sees each that waited
        /// when it began, from where the call before left it, and then
        /// gives up the places left vacant at the head of the line, a
        /// unit each: one that cannot be asked yet keeps none behind it
        /// waiting, whatever the budget.
        pub fn wakeSamples(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) void {
            const Step = struct {
                node: *Self,
                now: Timestamp,
                catalog: Catalog,

                fn visit(step: @This(), item: *?node_mod.HeldSample) void {
                    const node = step.node;
                    const held = item.* orelse return;
                    const most = @max(1, node.config.sample_outstanding);
                    const in_flight = if (node.samples_in_flight.get(held.scope)) |count| count.* else 0;
                    if (in_flight >= most) return;
                    item.* = null;
                    node.held_vacant += 1;
                    askSample(node, held.group, held.index, false, step.now, step.catalog);
                }
            };
            const pass = &self.samples_pass;
            for (0..2) |_| {
                if (!pass.running and !self.samples_trim) {
                    if (!self.samples_wake) return;
                    self.samples_wake = false;
                }
                if (!self.samples_trim) {
                    const step: Step = .{ .node = self, .now = now, .catalog = catalog };
                    if (!pass.step(&self.held_samples, budget, step, Step.visit)) return;
                    self.samples_trim = true;
                }
                for (0..self.held_samples.len) |_| {
                    const head = self.held_samples.front() orelse break;
                    if (head.* != null) break;
                    if (budget.* == 0) return;
                    budget.* -= 1;
                    _ = self.held_samples.popFront();
                    self.held_vacant -= 1;
                }
                self.samples_trim = false;
                assert(self.held_vacant <= self.held_samples.len);
                assert(self.held_samples.isEmpty() or self.held_samples.front().?.* != null);
            }
        }
    };
}

test {
    _ = @import("repair_test.zig");
}
