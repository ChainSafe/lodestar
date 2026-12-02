//! Chunks, groups and their lifetimes (seacast.md 4.2, 4.6;
//! seacast-lite.md 4.2, 8.1).
//!
//! A chunk is taken in three steps of rising cost (level 1): the codec's
//! checks that read no data, the domain's word on the group, asked once a
//! group, then the proof. Nothing is known of a chunk, by its id or by its
//! sender, before the first has passed (rule R6).
//!
//! A chunk that passed is kept at every place it fills, or at none (rule
//! R7): the places, their receipt bits, its id and its buffer are reserved
//! first, and what follows from a place is done only once all are.

const std = @import("std");
const assert = std.debug.assert;

const bitmap = @import("bitmap.zig");
const Bitmap = bitmap.Bitmap;
const max_bitmap_bits = bitmap.max_bitmap_bits;
const collections = @import("collections.zig");
const Error = collections.Error;
const InlineVec = collections.InlineVec;
const charge = collections.charge;
const host = @import("host.zig");
const node_mod = @import("node.zig");
const state = @import("state.zig");
const Group = state.Group;
const PairKey = state.PairKey;
const types = @import("types.zig");
const Ask = types.Ask;
const Authority = types.Authority;
const ChunkId = types.ChunkId;
const GenerationPeerId = types.GenerationPeerId;
const GroupId = types.GroupId;
const GroupIndex = types.GroupIndex;
const DecodeToken = types.DecodeToken;
const GroupToken = types.GroupToken;
const JobToken = types.JobToken;
const PeerId = types.PeerId;
const Shape = types.Shape;
const Timestamp = types.Timestamp;
const Validated = types.Validated;
const ValidationResult = types.ValidationResult;

/// What `onDecoded` took of a result. `taken`: it was the result of the job
/// its token names, and the first. `object`: the node kept the buffer of
/// `decoded`. `chunks`: the places of `rebuilt` whose chunk's buffer the
/// node kept. Every other buffer is the host's still.
pub const Decoded = struct {
    taken: bool = false,
    object: bool = false,
    chunks: Bitmap = .empty,
};

/// `Malformed`: the result is not one a decode of the job gives.
pub const DecodeError = Error || error{Malformed};

pub const Places = InlineVec(GroupIndex, collections.max_projected);

/// What chunks and ties wait for, once the host says it is known: a group
/// the domain can tell of (`onGroupsAuthenticated`), or an authority a
/// copy's type named (`onAuthorityInstalled`).
pub const Waited = union(enum) {
    group: GroupId,
    authority: Authority,
};

/// A group the domain can tell of since `onGroupsAuthenticated`, or an
/// authority installed since `onAuthorityInstalled`, while its
/// chunks and ties are taken up: the pass of `runAuth` they are done after,
/// and where the group's own work is.
pub const Authing = struct {
    lap: u64,
    outside_next: ?u32 = 0,
    retry_next: ?u32 = 0,
};

/// The pass that takes up what waited for the domain's word, in steps.
pub const AuthPass = struct {
    lap: u64 = 0,
    step: u8 = 0,
    active: bool = false,
    /// A group's own work was cut short in this lap of the last step.
    unfinished: bool = false,

    pub fn doom(self: *AuthPass) u64 {
        if (self.active) return self.lap + 2;
        self.active = true;
        return self.lap + 1;
    }
};

/// The units of work `onGroupsAuthenticated` does before it leaves the rest
/// to `advance`.
pub const auth_burst: u32 = 256;

/// What the first chunk kept of a group counts at once of what peers said
/// they hold of it: the rest is `advance`'s (`importStep`).
pub const import_burst: u32 = 64;

/// A group the domain told of whose first chunk is with the host for its
/// proof. It has no open place: it is given one when a chunk of it passes,
/// and its record then takes `generation`, which its jobs name. `account`
/// is charged for it; `jobs` are those the host or the line has under
/// `generation`, and with the last of them it goes.
pub const Provisional = struct {
    generation: u64,
    account: u32,
    deadline: ?Timestamp,
    known_at: Timestamp,
    jobs: u32 = 0,
};

/// An id whose proof failed: the generation of the record or of the
/// provisional place it was kept under, zero if its group had neither,
/// when it lapses, and the account of the node that sent it, which is
/// charged for it.
pub const Rejected = struct {
    owner: u64,
    until: Timestamp,
    account: u32,
};

/// A sender, the group of a copy it sent that waits, and what the copy
/// waits for: the authority its type named, or with none the domain's word
/// on the group.
pub const TieKey = struct { PeerId, GroupId, ?Authority };

/// The indices a sender is tied at for one thing waited for. `proven`: a
/// copy of the sender's that waited for the tie's authority passed its
/// type's check when it was taken up again, so the authority commits the
/// group. `again`: one waited for the same authority again, the host having
/// said it was installed before its catalog answered so.
pub const Tie = struct {
    bits: Bitmap = .empty,
    proven: bool = false,
    again: bool = false,
};

/// The things one sender's copies of one group may wait for at one time:
/// the domain's word and the authorities of forks. A copy that would be
/// tied to one more is not tied.
pub const max_pair_ties: usize = 4;

/// No tie: a free place among a pair's.
pub const no_tie: u32 = std.math.maxInt(u32);

/// The ties of one sender on one group, each by its place in `Node.tied`:
/// what `tiedToRoot` reads, so that a tie that ends takes no index another
/// still holds.
pub const PairTies = struct {
    slots: [max_pair_ties]u32 = @splat(no_tie),
};

/// What the host handed over that had no room when it came, taken up by
/// `advance` in the order it came (`Node.installs`).
pub const Install = union(enum) {
    waited: Waited,
    end: struct { group: GroupId, until: Timestamp },
};

/// The domain's yes on a group that has no open place yet: kept with the
/// group's record once a chunk of it is kept.
pub const Auth = struct {
    deadline: ?Timestamp,
};

const Plan = enum {
    /// The place is not filled, now or later: its group ended or was
    /// dropped, or has no such index.
    skip,
    /// The place holds a chunk: its sender is told.
    ack,
    store,
};

/// What the group's record was before the place was reserved.
const Prior = enum { open, named, none };

pub const Axis = struct {
    group: GroupId,
    index: u32,
    plan: Plan = .skip,
    shape: ?Shape = null,
    prior: Prior = .open,
    opened: bool = false,
    took_row: bool = false,
    placed: bool = false,
};

const Axes = InlineVec(Axis, collections.max_projected);

const Admitted = struct {
    /// A table had no room: nothing was kept or marked, and the chunk may
    /// come again.
    refused: bool = false,
    /// The node kept the chunk's buffer.
    kept: bool = false,
    stored: u32 = 0,
};

fn narrow(bits: *const Bitmap) bool {
    return std.mem.allEqual(u64, bits.words[1..], 0);
}

/// The node's part of chunks and groups. `Self` is a `Node`.
pub fn Methods(comptime Self: type) type {
    return struct {
        const Buffer = Self.Buffer;
        const Catalog = Self.Catalog;
        const Chunk = Self.Chunk;
        const D = Self.D;
        const Deferred = Self.Deferred;

        /// Whether `peer` has a copy of `ask` waiting for the domain's word
        /// on its group (`tied_to_root(p, a)`).
        pub fn tiedToRoot(self: *const Self, peer: PeerId, ask: Ask) bool {
            const held = self.tied_of.get(.{ peer, ask.group }) orelse return false;
            for (held.slots) |slot| {
                const kept = pairTie(self, slot, peer, &ask.group) orelse continue;
                if (kept.bits.has(ask.index)) return true;
            }
            return false;
        }

        /// The tie in the place `slot` of `tied`, if it is one of `peer`'s
        /// on `group`: a place the reclaim pass cleared since is none.
        fn pairTie(self: *const Self, slot: u32, peer: PeerId, group: *const GroupId) ?*const Tie {
            if (slot == no_tie or !self.tied.live[slot]) return null;
            const entry = &self.tied.slots[slot];
            if (entry.key[0] != peer or !entry.key[1].eql(group)) return null;
            return &entry.value;
        }

        /// Arms the one timer of `group`'s delayed decode duty at `at`
        /// (`arm(g, at)`), in place of one armed before. `error.Full`: the
        /// group has no record and can have none, or no timer is free; the
        /// duty then has its time and no timer.
        pub fn arm(self: *Self, group: GroupId, at: Timestamp, now: Timestamp) Error!void {
            const record = try self.groups.rec(group);
            return self.armRecord(group, record, at, now);
        }

        /// The tie `key`, which its caller takes off `tied`, goes: its
        /// charge, and its place among its pair's. What another tie of the
        /// pair holds is tied still.
        pub fn endTie(self: *Self, key: *const TieKey) void {
            const slot = self.tied.slotOf(key.*).?;
            self.accounts.release(key[0], .ties);
            const pair: PairKey = .{ key[0], key[1] };
            const held = self.tied_of.getMut(pair) orelse return;
            var left = false;
            for (&held.slots) |*kept| {
                if (kept.* == slot or pairTie(self, kept.*, key[0], &key[1]) == null) {
                    kept.* = no_tie;
                } else left = true;
            }
            if (!left) _ = self.tied_of.remove(pair);
        }

        /// The tie `key` goes with its group, or as one nobody names any
        /// more, and what its copies waited for never came. A tie on an
        /// authority excused its sender's promise on this node's word
        /// that it could not tell yet (rule R10): the authority was not
        /// installed while the group lived, so the excuse is called in.
        /// The sender's node has a strike on its record, one a group
        /// whatever authorities it named (`NodeConfig.unreliable_strikes`):
        /// no penalty, and nothing for a tie on the domain's word, which
        /// is this node's own to get.
        pub fn tieLapsed(self: *Self, key: *const TieKey, held: *const Tie, now: Timestamp) void {
            if (key[2] == null or held.proven) return;
            const slot = self.slots.get(key[0]) orelse return;
            if (self.parked(key[0], &key[1], now)) return;
            const park = .{ slot.node_id, key[1] };
            if (!self.putPark(park, .{ .state = .parked, .until = now +| self.config.park_ttl })) return;
            self.strike(key[0], now);
        }

        /// `arm` for the record of `group`.
        pub fn armRecord(self: *Self, group: GroupId, record: *Group, at: Timestamp, now: Timestamp) Error!void {
            assert(self.groups.get(&group).? == record);
            if (record.reconsider_timer) |timer| _ = self.timers.cancel(timer);
            record.reconsider_timer = null;
            record.reconsider_at = at;
            var deadline = @max(at, now);
            if (self.expiryOf(record)) |end| {
                // No time is left to wait in: the duty has its time and no
                // timer, and is not armed over and over at this instant.
                if (at > now and end <= now) return error.Full;
                deadline = @min(deadline, @max(end, now));
            }
            record.reconsider_timer = try self.timers.arm(deadline, .{ .reconsider = group });
            assert(self.timers.isArmed(record.reconsider_timer.?));
        }

        /// A chunk from `peer`, of a type the node has joined (seacast.md
        /// 4.2 `on_chunk`): the node's own step of `onFramePart`, which is
        /// the host's way in and names the connection by its handle. `chunk.cached_id` is the binding's, from the
        /// frame's bytes (rule R6): one that does not begin with the
        /// chunk's group is of no chunk, and nothing is kept of it.
        /// Returns whether the node kept the chunk's buffer.
        pub fn onChunk(self: *Self, peer: PeerId, chunk: Chunk, now: Timestamp, catalog: Catalog) bool {
            self.tick(now);
            if (!self.slots.contains(peer)) return false;
            return takeUp(self, peer, chunk, now, catalog);
        }

        /// The head of a chunk, before its body is read: `false` if the
        /// body is not wanted, with what a duplicate does already done.
        /// For a host that checks the proof itself before `onChunk`: a
        /// chunk kept at `(group, index)` then passed it, and the group's
        /// id binds its content, so another copy at that place is the same
        /// chunk. The copy that answers this node's probe is read: a
        /// claimant must not pass with a head. `id`, which a head gives
        /// before any byte of the frame is checked, is not taken on trust
        /// (rule R6): a copy of a chunk that waits for the domain's word
        /// is read.
        pub fn onChunkHead(
            self: *Self,
            handle: GenerationPeerId,
            group: *const GroupId,
            index: u32,
            id: ?*const ChunkId,
            now: Timestamp,
            catalog: Catalog,
        ) bool {
            _ = id;
            self.tick(now);
            const peer = self.slots.resolve(handle) orelse return false;
            if (index >= max_bitmap_bits or !D.joined(catalog, group.type_id)) return false;
            // The body of a chunk of an ended group is read where it may
            // answer what this node asked on another axis: `takeUp` then
            // notes the answer, which gets no verdict (rule R10).
            if (self.ended(group)) return self.awaitsReply(peer, group, index, catalog);
            const ask: Ask = .init(group.*, index);
            if (self.accepted(group, index)) {
                // Our probe's answer may be named by the chunk's other
                // group.
                if (self.probe_asks.contains(ask)) return true;
                const crossed = D.cross(catalog, group, index);
                for (crossed.constSlice()) |across| {
                    if (self.probe_asks.contains(.init(across[0], across[1]))) return true;
                }
                self.sendHave(peer, group.*, catalog);
                return false;
            }
            return !self.tiedToRoot(peer, ask);
        }

        /// Level 1 of a chunk and what follows it. Nothing is read of the
        /// tables by the chunk's id, and nothing written under it, until
        /// the codec's check has passed for this frame.
        ///
        /// Where the chunk is `peer`'s answer to our probe and this node
        /// reaches no verdict on it, for a reason that is not the chunk's,
        /// the probe is noted as answered without one (`noteProbeArrival`,
        /// rule R10).
        fn takeUp(self: *Self, peer: PeerId, chunk: Chunk, now: Timestamp, catalog: Catalog) bool {
            assert(self.slots.contains(peer));
            assert(self.clock == now);
            const group = chunk.group;
            if (chunk.index >= max_bitmap_bits or !D.joined(catalog, group.type_id)) return false;
            if (!GroupId.ofChunkId(&chunk.cached_id).eql(&group)) return false;
            // Nothing is done for a group past its lifetime or the domain's
            // window (rule R5): but a chunk of it may answer a probe of
            // another group it fills.
            if (self.ended(&group)) {
                if (self.awaitsReply(peer, &group, chunk.index, catalog) and D.check(catalog, &chunk) == .accept) {
                    self.noteProbeArrival(peer, &chunk, catalog);
                }
                return false;
            }
            const checked = D.check(catalog, &chunk);
            if (checked == .reject) {
                if (authentic(self, &group)) self.penalise(peer, .invalid_chunk_level1);
                return false;
            }

            const id = chunk.cached_id;
            if (self.acceptedId(&id, &group, chunk.index)) {
                // The claimant's copy passes its probe, a duplicate too
                // (seacast.md 4.6). A group at `K` whose decode had no
                // room is taken up by a duplicate as by any chunk.
                const projected = D.project(catalog, &chunk);
                for (projected.constSlice()) |place| self.probeAnswer(place[0], place[1], peer);
                self.sendHave(peer, group, catalog);
                for (projected.constSlice()) |place| self.checkCompletion(place[0], now, catalog);
                return false;
            }
            if (self.pending.get(id)) |waiting| {
                // One past its time waits for nothing: the upkeep drops it.
                if (now <= waiting.until and undecided(self, &group, waiting.authority)) {
                    self.tie(peer, group, chunk.index, waiting.authority);
                    self.noteProbeArrival(peer, &chunk, catalog);
                }
                return false;
            }
            if (self.verifying.get(id)) |slot| {
                if (!self.jobGivesWay(slot.*)) {
                    noteVerifyingClaimant(self, peer, &chunk, catalog);
                    answered(self, peer, &chunk, catalog);
                    return false;
                }
            }
            if (self.seen_ids.contains(id) or rejected(self, &id, &group, now)) return false;
            // A copy is decided by the authority it names, whatever is
            // known of its group (seacast-lite.md 4.2).
            switch (checked) {
                .accept => {},
                .reject => unreachable,
                .@"defer" => |authority| return self.deferChunk(peer, chunk, authority, now, catalog),
            }

            var auth: ?Auth = null;
            if (!authentic(self, &group)) {
                const context = D.context(catalog, &chunk);
                const header_id = D.headerId(catalog, &chunk);
                switch (D.authenticate(catalog, &group, &header_id, context)) {
                    .accept => {},
                    .@"defer" => return self.deferChunk(peer, chunk, null, now, catalog),
                    .reject => {
                        // The domain's no is the sender's (seacast.md 4.2).
                        // Nothing is kept of the id: the group is not one
                        // the domain told of (rule R6).
                        self.penalise(peer, .invalid_chunk_level1);
                        return false;
                    },
                    // Of nothing the node takes part in: it answers
                    // nothing the node asked of its sender.
                    .ignore, .pending => return false,
                }
                const told = D.deadline(catalog, &group, context);
                if (told == .outside) return false;
                const deadline = told.end();
                const late = if (deadline) |end| now > end else false;
                if (late) {
                    self.noteProbeArrival(peer, &chunk, catalog);
                    return false;
                }
                // The domain's word takes no open place (rule R10): it is
                // kept with the record of a group that has one, and else
                // with the chunk, until the chunk's proof passes.
                const open = if (self.groups.get(&group)) |record| record.isOpen() else false;
                if (open) noteAuthentic(self, group, deadline, now) else auth = .{ .deadline = deadline };
            }
            assert(auth != null or authentic(self, &group));
            switch (D.checkProof(catalog, &chunk)) {
                .accept => return accept(self, peer, chunk, null, auth, now, catalog),
                .reject => {
                    reject(self, peer, &chunk, auth, now);
                    return false;
                },
                .pending => {
                    // With no room the chunk is dropped unseen: a later
                    // copy is taken up again, and nobody is to blame.
                    self.proofs_async = true;
                    self.noteProbeArrival(peer, &chunk, catalog);
                    const kept = admitProving(self, peer, chunk, auth, now) catch false;
                    if (kept) answered(self, peer, &chunk, catalog);
                    return kept;
                },
                .@"defer" => return self.deferChunk(peer, chunk, null, now, catalog),
                .ignore => return false,
            }
        }

        /// Whether a copy that waits for `authority` is one this node
        /// cannot decide on for a reason of its own, so that its sender
        /// has answered what was asked of it (rule R10): the domain has
        /// not told of the group. Where it has, the node knows what
        /// commits the group, and a copy that names an authority not
        /// installed is one any peer can make: it answers nothing, and
        /// its sender's promise runs on.
        fn undecided(self: *const Self, group: *const GroupId, authority: ?Authority) bool {
            return authority == null or !authentic(self, group);
        }

        /// Whether the domain's yes on `group` is on record: with its
        /// record, or with its provisional place.
        fn authentic(self: *const Self, group: *const GroupId) bool {
            if (self.groups.get(group)) |record| {
                if (record.authentic) return true;
            }
            return provisionalLive(self, group) != null;
        }

        /// The domain's yes on `group`, which is open, is kept with its
        /// record.
        fn noteAuthentic(self: *Self, group: GroupId, deadline: ?Timestamp, now: Timestamp) void {
            const record = self.groups.getMut(&group).?;
            assert(record.isOpen() and !record.authentic);
            record.authentic = true;
            record.deadline = deadline;
            if (record.known_at == null) record.known_at = now;
            offersDue(self, group, record);
        }

        /// The domain has just told of `group`, by a chunk and with no
        /// word from the host (`onGroupsAuthenticated`): what was offered
        /// of it while nothing could be asked for (`Group.asks_gated`),
        /// as an offer a peer made once in place of a push, is asked for
        /// now (seacast.md 4.3). The offers are those on record, each
        /// charged to its announcer's node.
        fn offersDue(self: *Self, group: GroupId, record: *Group) void {
            if (!record.asks_gated) return;
            record.asks_gated = false;
            if (record.stop_pull orelse false) return;
            self.retryGroup(group, record);
        }

        /// The provisional place of `group`, while it is within the
        /// domain's window and the group's lifetime.
        fn provisionalLive(self: *const Self, group: *const GroupId) ?*const Provisional {
            const entry = self.provisional.get(group.*) orelse return null;
            if (entry.deadline) |end| {
                if (self.clock > end) return null;
            }
            if (self.clock -| entry.known_at > self.config.group_ttl) return null;
            return entry;
        }

        /// Whether a job handed out under `token` may still be acted on:
        /// its group has not ended, and the record or the provisional
        /// place the token was made for is the group's still (rule R5).
        pub fn tokenLive(self: *const Self, token: *const GroupToken) bool {
            if (self.ended(&token.group)) return false;
            if (self.groups.get(&token.group)) |record| {
                if (record.generation == token.generation) return true;
            }
            const entry = provisionalLive(self, &token.group) orelse return false;
            return entry.generation == token.generation;
        }

        /// Gives `group` a provisional place, charged to `peer`'s node
        /// before anything is kept of the group (rule R10), in place of
        /// one past its time. `error.Full`: the node has its share of
        /// them, or there is no room; nothing is kept.
        fn openProvisional(self: *Self, peer: PeerId, group: *const GroupId, told: Auth, now: Timestamp) Error!void {
            dropProvisional(self, group);
            if (!self.provisional.hasRoom(group.*)) return error.Full;
            try self.accounts.charge(peer, .provisional);
            const account = self.accounts.bound(peer).?;
            errdefer self.accounts.releaseAt(account, .provisional);
            const entry: Provisional = .{
                .generation = self.groups.takeGeneration(),
                .account = account,
                .deadline = told.deadline,
                .known_at = now,
            };
            _ = try self.provisional.put(group.*, entry);
        }

        /// Gives up the provisional place of `group`, if it has one, with
        /// its charge. A job handed out under it names no place from now
        /// on: its verdict changes nothing, and one the host has is
        /// cancelled as the reclaim pass comes to it.
        pub fn dropProvisional(self: *Self, group: *const GroupId) void {
            const entry = self.provisional.remove(group.*) orelse return;
            self.accounts.releaseAt(entry.account, .provisional);
            if (entry.jobs > 0) self.scanJobs();
        }

        /// A job handed out under `token` is done with. A provisional
        /// place goes with the last of its jobs: it is kept for no group
        /// in which nothing is being verified.
        pub fn provisionalJobDone(self: *Self, token: *const GroupToken) void {
            const entry = self.provisional.getMut(token.group) orelse return;
            if (entry.generation != token.generation) return;
            assert(entry.jobs > 0);
            entry.jobs -= 1;
            if (entry.jobs == 0) dropProvisional(self, &token.group);
        }

        /// The group's record, just opened, takes over its provisional
        /// place: the domain's word, and the generation its jobs name.
        fn adoptProvisional(self: *Self, group: *const GroupId) void {
            if (provisionalLive(self, group)) |entry| {
                const record = self.groups.getMut(group).?;
                assert(record.isOpen() and !record.authentic);
                self.groups.adopt(group, entry.generation);
                record.authentic = true;
                record.deadline = entry.deadline;
                if (record.known_at == null) record.known_at = entry.known_at;
                offersDue(self, group.*, record);
                // Its jobs are the record's from here on.
                self.provisional.getMut(group.*).?.jobs = 0;
            }
            dropProvisional(self, group);
        }

        /// Queues `chunk` for the host's verdict. With `auth`, the domain
        /// has just told of its group, which has no open place: it is
        /// given a provisional one first, which goes again at once if the
        /// job is refused.
        fn admitProving(self: *Self, peer: PeerId, chunk: Chunk, auth: ?Auth, now: Timestamp) Error!bool {
            const group = chunk.group;
            if (auth) |told| try openProvisional(self, peer, &group, told, now);
            const generation = of: {
                if (self.groups.get(&group)) |record| {
                    if (record.authentic) break :of record.generation;
                }
                break :of self.provisional.get(group).?.generation;
            };
            const kept = self.admitUnverified(peer, .{ .group = group, .generation = generation }, chunk) catch false;
            const entry = self.provisional.getMut(group) orelse return kept;
            if (entry.generation != generation) return kept;
            if (kept) entry.jobs += 1;
            if (entry.jobs == 0) dropProvisional(self, &group);
            return kept;
        }

        /// Whether `id` failed its proof and is still kept out: under the
        /// record or the provisional place its group has now, or under
        /// none, and within its time. One that is not is forgotten.
        fn rejected(self: *Self, id: *const ChunkId, group: *const GroupId, now: Timestamp) bool {
            const entry = self.rejected_ids.get(id.*) orelse return false;
            const valid = now <= entry.until and owned: {
                if (entry.owner == 0) break :owned true;
                if (provisionalLive(self, group)) |place| {
                    if (place.generation == entry.owner) break :owned true;
                }
                const record = self.groups.get(group) orelse break :owned false;
                break :owned record.generation == entry.owner;
            };
            if (!valid) {
                self.accounts.releaseAt(entry.account, .rejected);
                _ = self.rejected_ids.remove(id.*);
            }
            return valid;
        }

        /// `peer`'s copy of `chunk` waits for this node's verdict: its
        /// promise of the chunk is kept, and is not held against it while
        /// the verdict is the node's to give (seacast-lite.md 6.1).
        fn answered(self: *Self, peer: PeerId, chunk: *const Chunk, catalog: Catalog) void {
            const job = &self.verify_jobs.buf[self.verifying.get(chunk.cached_id).?.*];
            assert(job.state == .queued or job.state == .out);
            const projected = D.project(catalog, chunk);
            for (projected.constSlice(), 0..) |place, at| {
                const kept = &job.asks[at];
                self.closePromises(place[0], place[1], peer);
                // The ask of the place that is out keeps its index until
                // the verdict: no other peer is asked for a chunk this
                // node is verifying.
                if (kept.* != node_mod.no_job) continue;
                if (self.holdVerifying(.init(place[0], place[1]), job.generation)) |slot| kept.* = slot;
            }
        }

        /// A probed claimant's copy came while another's is being
        /// verified: it answers the probe at the verdict (seacast.md 4.6).
        fn noteVerifyingClaimant(self: *Self, peer: PeerId, chunk: *const Chunk, catalog: Catalog) void {
            const projected = D.project(catalog, chunk);
            const probed = for (projected.constSlice()) |place| {
                const claimant = self.probeClaimant(&place[0], place[1]) orelse continue;
                if (claimant == peer) break true;
            } else false;
            if (!probed) return;
            const slot = self.verifying.get(chunk.cached_id).?.*;
            assert(self.verify_jobs.buf[slot].state != .free);
            self.verify_jobs.buf[slot].claimant = self.slots.stamp(peer);
            self.noteProbeArrival(peer, chunk, catalog);
        }

        /// The proof failed. The id is kept against its own group, which
        /// the domain told of (rule R6): under the group's record or
        /// provisional place, with which it goes, and no longer than the
        /// group could live. The sender is the one to blame.
        fn reject(self: *Self, peer: PeerId, chunk: *const Chunk, auth: ?Auth, now: Timestamp) void {
            const group = chunk.group;
            assert(auth != null or authentic(self, &group));
            assert(GroupId.ofChunkId(&chunk.cached_id).eql(&group));
            var owner: u64 = 0;
            var deadline: ?Timestamp = if (auth) |told| told.deadline else null;
            if (provisionalLive(self, &group)) |place| {
                owner = place.generation;
                deadline = place.deadline;
            } else if (self.groups.get(&group)) |record| {
                owner = record.generation;
                if (record.authentic) deadline = record.deadline;
            }
            var until = now +| self.config.group_ttl;
            if (deadline) |end| until = @min(until, end);
            self.penalise(peer, .invalid_chunk_level1);
            if (self.rejected_ids.containsKey(chunk.cached_id) or !self.rejected_ids.hasRoom(chunk.cached_id)) return;
            self.accounts.charge(peer, .rejected) catch return;
            const kept: Rejected = .{ .owner = owner, .until = until, .account = self.accounts.bound(peer).? };
            _ = self.rejected_ids.put(chunk.cached_id, kept) catch unreachable;
        }

        /// A chunk that passed level 1 (`on_validated`, from the accept
        /// on). Returns whether the node kept its buffer.
        fn accept(
            self: *Self,
            peer: PeerId,
            chunk: Chunk,
            claimant: ?PeerId,
            auth: ?Auth,
            now: Timestamp,
            catalog: Catalog,
        ) bool {
            assert(auth != null or authentic(self, &chunk.group));
            assert(!self.ended(&chunk.group));
            const projected = D.project(catalog, &chunk);
            // A second id for an index received on an axis is acknowledged
            // there and not forwarded; one held only as rebuilt is
            // forwarded (seacast.md 4.2).
            var fresh: Places = .{};
            for (projected.constSlice()) |place| {
                if (!self.groups.hasBit(&place[0], .received, place[1])) fresh.push(place) catch unreachable;
            }
            const admitted = admit(self, &chunk, projected.constSlice(), peer, auth, now, catalog);
            if (admitted.refused) {
                self.noteProbeArrival(peer, &chunk, catalog);
                return false;
            }
            // Nothing to store, for good: a repeat is not checked again.
            if (admitted.stored == 0 and self.seen_ids.hasRoom(chunk.cached_id)) {
                _ = self.seen_ids.insert(chunk.cached_id) catch unreachable;
            }
            if (claimant) |q| {
                for (projected.constSlice()) |place| self.probeAnswer(place[0], place[1], q);
            }
            // Only an axis the chunk is held at is acted on (rule R7).
            var acting: Places = .{};
            for (fresh.constSlice()) |place| {
                if (self.accepted(&place[0], place[1])) acting.push(place) catch unreachable;
            }
            self.forward(&chunk, peer, acting.constSlice(), now, catalog);
            for (projected.constSlice()) |place| self.checkCompletion(place[0], now, catalog);
            return admitted.kept;
        }

        /// The host's verdict on the chunk of the job `popUnverified` gave
        /// under `job`. The token is looked at before anything else: one
        /// that names no job the host has, as a verdict that comes twice,
        /// is `stale`, and nothing is changed for it. The verdict of a
        /// job the node cancelled is `stale` too and ends the job, as
        /// `onCancelled` does: its place and its sender's charge are
        /// free, its buffer comes back by `popRelease`, and an
        /// `onCancelled` that follows answers `false`. A verdict that is
        /// taken ends the job, and is not acted on for a connection that
        /// closed or a group that ended since (rule R5): the buffer is
        /// then the host's again, as it is whenever the node does not keep
        /// the chunk.
        pub fn onValidated(
            self: *Self,
            job: JobToken,
            result: ValidationResult,
            now: Timestamp,
            catalog: Catalog,
        ) Validated {
            self.tick(now);
            const slot = self.jobOut(job) orelse {
                // The verdict of a job the node cancelled is the host's
                // word that the job's worker has stopped.
                if (self.jobCancelled(job)) |cancelled| self.ackJob(cancelled);
                return .stale;
            };
            const held = self.freeJob(slot);
            assert(self.jobOut(job) == null);
            const chunk = held.chunk;
            const claimant_stamp = held.claimant;
            // The buffer is the caller's for the length of the call.
            assert(self.buffers_kept > self.releases.len);
            self.buffers_kept -= 1;

            assert(held.token.group.eql(&chunk.group));
            // A provisional place goes with the last of its jobs, unless
            // the group's record took it over meanwhile.
            defer provisionalJobDone(self, &held.token);
            const sender = self.slots.resolve(held.peer) orelse return .returned;
            if (!tokenLive(self, &held.token) or !authentic(self, &chunk.group)) return .returned;
            const kept = switch (result) {
                .accept => taken: {
                    // The copy's authority may have gone, or come, while
                    // its proof was with the host.
                    switch (D.check(catalog, &chunk)) {
                        .accept => {},
                        .reject => break :taken false,
                        .@"defer" => |authority| break :taken self.deferChunk(sender, chunk, authority, now, catalog),
                    }
                    const claimant = if (claimant_stamp) |stamp| self.slots.resolve(stamp) else null;
                    break :taken accept(self, sender, chunk, claimant, null, now, catalog);
                },
                .reject => none: {
                    reject(self, sender, &chunk, null, now);
                    break :none false;
                },
                .@"defer" => self.deferChunk(sender, chunk, null, now, catalog),
                .pending, .ignore => false,
            };
            return if (kept) .kept else .returned;
        }

        /// What `place` is to `chunk` now.
        fn planAxis(self: *const Self, chunk: *const Chunk, place: GroupIndex, catalog: Catalog) Axis {
            const group = place[0];
            const index = place[1];
            var axis: Axis = .{ .group = group, .index = index };
            if (index >= max_bitmap_bits or !D.joined(catalog, group.type_id)) return axis;
            if (self.ended(&group) or self.dropped(&group)) return axis;
            const record = self.groups.get(&group);
            if (record) |held| {
                axis.prior = if (held.isOpen()) .open else .named;
                axis.shape = held.hdr;
            } else axis.prior = .none;
            if (axis.shape == null) axis.shape = D.shapeByGroup(catalog, &group);
            if (axis.shape == null and chunk.group.eql(&group)) axis.shape = D.shape(catalog, chunk);
            if (axis.shape) |shape| {
                if (shape.n > max_bitmap_bits or index >= shape.n) return axis;
            }
            const held = self.chunks.containsKey(place) or
                self.groups.hasBit(&group, .received, index) or self.groups.hasBit(&group, .rebuilt, index);
            axis.plan = if (held) .ack else .store;
            return axis;
        }

        /// Whether the place's group needs its row for bitmaps past index
        /// 63 before the place is kept.
        fn needsRow(self: *const Self, axis: *const Axis, catalog: Catalog) bool {
            var fresh = true;
            if (self.groups.get(&axis.group)) |record| {
                if (record.wide != null) return false;
                fresh = record.state == null;
            }
            if (axis.index >= 64) return true;
            if (axis.shape) |shape| {
                if (shape.n > 64) return true;
            }
            // Our own interest is written when the group's first chunk is
            // kept.
            return fresh and !narrow(&D.ownInterest(catalog, &axis.group));
        }

        /// An open place for `group`, a chunk of which has passed its
        /// proof or which this node publishes, within its type's room. No
        /// group has one before (rule R10), so none gives way for it:
        /// `error.Full` at the limit, with nothing changed.
        pub fn openProven(self: *Self, group: GroupId, catalog: Catalog) Error!void {
            return self.groups.openIn(group, D.joinedTypes(catalog));
        }

        fn reserveAxis(self: *Self, axis: *Axis, stored: *const Chunk, catalog: Catalog) bool {
            assert(axis.plan == .store and !axis.placed);
            const group = axis.group;
            const key: GroupIndex = .{ group, axis.index };
            const row = needsRow(self, axis, catalog);
            const was_open = if (self.groups.get(&group)) |record| record.isOpen() else false;
            if (!was_open) {
                openProven(self, group, catalog) catch return false;
                axis.opened = true;
            }
            if (row) {
                self.groups.reserveWide(group) catch return false;
                axis.took_row = true;
            }
            if (!self.chunks.hasRoom(key) or !self.known_id.hasRoom(key)) return false;
            _ = self.chunks.put(key, stored.*) catch unreachable;
            _ = self.known_id.put(key, stored.cached_id) catch unreachable;
            axis.placed = true;
            return true;
        }

        fn unreserveAxis(self: *Self, axis: *Axis) void {
            const key: GroupIndex = .{ axis.group, axis.index };
            if (axis.placed) {
                _ = self.chunks.remove(key);
                _ = self.known_id.remove(key);
            }
            if (axis.took_row) self.groups.unreserveWide(&axis.group);
            if (axis.opened) switch (axis.prior) {
                .none => _ = self.groups.remove(&axis.group),
                .named, .open => self.groups.unopen(&axis.group),
            };
            axis.placed = false;
            axis.took_row = false;
            axis.opened = false;
        }

        /// Keeps `chunk` at each of `places` it fills, with what follows
        /// from each, or at none (rule R7). One buffer is kept of a chunk,
        /// whatever places hold it, and it is the first that was kept of
        /// its id (`Node.stored`): a chunk whose id is stored already
        /// lends that buffer to its new places, and its own stays the
        /// caller's. `sender`: who sent it, if a peer did; a chunk a
        /// decode rebuilt has none.
        fn admit(
            self: *Self,
            chunk: *const Chunk,
            places: []const GroupIndex,
            sender: ?PeerId,
            auth: ?Auth,
            now: Timestamp,
            catalog: Catalog,
        ) Admitted {
            assert(places.len <= collections.max_projected);
            assert(chunk.index < max_bitmap_bits);
            var axes: Axes = .{};
            var stores: u32 = 0;
            for (places, 0..) |place, at| {
                var axis = planAxis(self, chunk, place, catalog);
                for (places[0..at]) |before| {
                    if (before[0].eql(&place[0]) and before[1] == place[1]) axis.plan = .skip;
                }
                stores += @intFromBool(axis.plan == .store);
                axes.push(axis) catch unreachable;
            }
            const id = chunk.cached_id;
            var stored: Chunk = chunk.*;
            const lent = if (self.stored.get(id)) |held| lend: {
                stored.frame = held.frame;
                break :lend true;
            } else false;

            var admitted: Admitted = .{};
            if (stores > 0) {
                const taken = room: {
                    if (!lent and (self.buffers_kept >= self.releases.capacity() or !self.stored.hasRoom(id))) {
                        break :room false;
                    }
                    if (sender != null and !self.seen_ids.hasRoom(id)) break :room false;
                    for (axes.slice()) |*axis| {
                        if (axis.plan != .store) continue;
                        if (!reserveAxis(self, axis, &stored, catalog)) break :room false;
                    }
                    break :room true;
                };
                if (!taken) {
                    for (0..axes.len) |back| unreserveAxis(self, &axes.slice()[axes.len - 1 - back]);
                    admitted.refused = true;
                    return admitted;
                }
                if (lent) {
                    self.stored.getMut(id).?.places += stores;
                } else {
                    self.keepBuffer() catch unreachable;
                    _ = self.stored.put(id, .{ .frame = stored.frame, .places = stores }) catch unreachable;
                }
                if (sender != null) _ = self.seen_ids.insert(id) catch unreachable;
            }
            for (axes.constSlice()) |*axis| switch (axis.plan) {
                .skip => {},
                .ack => if (sender) |p| {
                    self.probeAnswer(axis.group, axis.index, p);
                    self.sendHave(p, axis.group, catalog);
                },
                .store => commitAxis(self, axis, sender, now, catalog),
            };
            if (auth) |told| {
                if (self.groups.get(&chunk.group)) |record| {
                    if (record.isOpen() and !record.authentic) noteAuthentic(self, chunk.group, told.deadline, now);
                }
            }
            admitted.stored = stores;
            admitted.kept = stores > 0 and !lent;
            return admitted;
        }

        /// What follows from a place that was reserved (`fill`, from the
        /// store on).
        fn commitAxis(self: *Self, axis: *const Axis, sender: ?PeerId, now: Timestamp, catalog: Catalog) void {
            const group = axis.group;
            const index = axis.index;
            if (axis.opened) adoptProvisional(self, &group);
            const record = self.groups.getMut(&group).?;
            assert(axis.placed and axis.plan == .store);
            assert(record.isOpen() and self.chunks.containsKey(.{ group, index }));
            assert(self.stored.containsKey(self.known_id.get(.{ group, index }).?.*));
            if (record.hdr == null) {
                if (axis.shape) |shape| learnShape(self, group, record, shape, now);
            }
            if (record.state == null) openGroup(self, group, record, now, catalog);
            record.last_activity = now;
            self.groups.setBit(group, if (sender != null) .received else .rebuilt, index) catch unreachable;
            // Only the claimant's own copy passes its probe; another
            // peer's leaves the probe's promise open (seacast.md 4.6).
            if (sender) |p| self.probeAnswer(group, index, p);
            self.closePromises(group, index, null);
            if (sender) |p| self.noteProven(p, group, now, catalog);
            // Held before it is served: what this node serves of a group
            // counts the chunks it holds.
            const claim = !self.groups.hasBit(&group, .mine, index);
            self.groups.setBit(group, .mine, index) catch unreachable;
            self.serveStanding(group, index, now, catalog);
            self.serveWaitingProbe(group, index, now, catalog);

            const scope = self.suppressionScope(&group, catalog);
            if (claim) self.tell(group, catalog);
            if (sender) |p| {
                if (!claim or !self.inSet(scope, p)) self.sendHave(p, group, catalog);
            }
        }

        /// The first chunk of a group was kept (`open_group`): what was
        /// kept of it before, by what peers said, counts from now.
        fn openGroup(self: *Self, group: GroupId, record: *Group, now: Timestamp, catalog: Catalog) void {
            assert(record.isOpen() and record.state == null);
            record.state = .collecting;
            if (record.known_at == null) record.known_at = now;
            // What a sampler declared, or an offer recorded, before the
            // group opened is kept.
            const own = D.ownInterest(catalog, &group);
            const interest = (self.groups.bits(&group, .interest) orelse Bitmap.empty).bitOr(&own);
            self.groups.putBits(group, .interest, interest) catch {};
            record.import_next = 0;
            record.import_index = 0;
            var burst: u32 = import_burst;
            if (!self.importStep(group, record, &burst)) _ = self.busy.insert(group) catch {};
            assert(record.isOpen() and record.state != null);
        }

        /// Counts the peers that said they hold chunks of `group` before
        /// it opened among the holders of each, and those that claimed it
        /// whole among its claimants: from `record.import_next` on, a unit
        /// of `budget` a peer and a unit an index, charged before it is
        /// counted. Returns whether the last was reached. What a peer
        /// says meanwhile is counted as it comes, the group being open,
        /// and counting it twice changes nothing.
        pub fn importStep(self: *Self, group: GroupId, record: *Group, budget: *u32) bool {
            const from = record.import_next orelse return true;
            assert(self.groups.get(&group).? == record);
            var done: u32 = 0;
            var having = self.pairs.having(&group);
            while (having.next()) |p| {
                if (p < from or !self.slots.contains(p)) continue;
                const entry = self.pairs.peerHas(.{ p, group }) orelse continue;
                // `import_index`: zero before the peer's claim is
                // counted, then one past the last index counted.
                const begun = if (p == from) record.import_index else 0;
                if (begun == 0) {
                    // The first is done whatever is left of the budget:
                    // a call goes forward.
                    if (done > 0 and budget.* == 0) return importAt(record, p, 0);
                    charge(budget, 1);
                    done += 1;
                    if (entry.claim_all and self.isLinked(p, group.type_id)) self.claims.insert(group, p) catch {};
                }
                const bits = entry.bits.finite() orelse continue;
                var held = bits.iterator();
                while (held.next()) |i| {
                    if (i + 1 < begun) continue;
                    if (done > 0 and budget.* == 0) return importAt(record, p, i + 1);
                    charge(budget, 1);
                    done += 1;
                    self.holders.insert(.{ group, i }, p) catch {};
                }
            }
            record.import_next = null;
            record.import_index = 0;
            return true;
        }

        fn importAt(record: *Group, peer: PeerId, index: u32) bool {
            assert(peer <= std.math.maxInt(u32));
            record.import_next = @intCast(peer);
            record.import_index = index;
            return false;
        }

        /// The group's count is known: what peers said of an index it has
        /// not goes.
        fn learnShape(self: *Self, group: GroupId, record: *Group, shape: Shape, now: Timestamp) void {
            assert(record.hdr == null and shape.n <= max_bitmap_bits);
            record.hdr = shape;
            self.releaseWantedGroup(&group, now);
            self.dropBeyond(group, shape.n);
            self.dropWantsBeyond(group, record, shape.n);
        }

        /// Stores a valid chunk at `(group, index)` and acts on it
        /// (`fill`): storage, receipt, known id and dedup together or not
        /// at all (rule R7). `error.Full`: nothing was kept, and the chunk
        /// may come again. Returns whether the node kept the chunk's
        /// buffer: not where the place holds a chunk, or is of a group
        /// that takes none.
        pub fn fill(
            self: *Self,
            group: GroupId,
            index: u32,
            chunk: *const Chunk,
            sender: ?PeerId,
            now: Timestamp,
            catalog: Catalog,
        ) Error!bool {
            if (index >= max_bitmap_bits or chunk.index >= max_bitmap_bits) return false;
            const admitted = admit(self, chunk, &.{.{ group, index }}, sender, null, now, catalog);
            if (admitted.refused) return error.Full;
            return admitted.kept;
        }

        /// Keeps a chunk until what it waits for is known: `authority`,
        /// which its type named for this copy, or with none the domain's
        /// word on its group (seacast-lite.md 4.2 `defer`). Where this
        /// node cannot tell for a reason of its own, its sender has
        /// answered what was asked of it and is tied to the copy
        /// (`undecided`; rule R10); a copy that names an authority not
        /// installed, of a group the domain has told of, waits and
        /// answers nothing. Nothing is kept of a chunk outside the
        /// domain's window. Returns whether the node kept the chunk's
        /// buffer.
        pub fn deferChunk(
            self: *Self,
            peer: PeerId,
            chunk: Chunk,
            authority: ?Authority,
            now: Timestamp,
            catalog: Catalog,
        ) bool {
            const group = chunk.group;
            if (self.ended(&group)) return false;
            const context = D.context(catalog, &chunk);
            const until = switch (D.deadline(catalog, &group, context)) {
                .outside => return false,
                .at => |end| end,
                .none => now +| self.config.group_ttl,
            };
            const answers = undecided(self, &group, authority);
            if (answers) self.noteProbeArrival(peer, &chunk, catalog);
            // A group beyond the peer's unknown groups: neither kept nor
            // tied (seacast-lite.md 8.2).
            if (!self.admitGroup(peer, &group)) return false;
            if (answers) self.tie(peer, group, chunk.index, authority);
            if (until < now) return false;
            return self.admitDeferred(peer, chunk, authority, until) catch false;
        }

        /// Ties `peer` to the chunk at `(group, index)` it sent, which
        /// waits for `authority`, or with none for the domain's word
        /// (`tie`). A tie is charged to the sender's node, and is one of
        /// `max_pair_ties` the sender has on the group.
        pub fn tie(self: *Self, peer: PeerId, group: GroupId, index: u32, authority: ?Authority) void {
            if (self.ended(&group) or !self.slots.contains(peer)) return;
            if (!self.admitGroup(peer, &group) or !self.tieRoom(peer, &group, index, authority)) return;
            const key: TieKey = .{ peer, group, authority };
            const pair: PairKey = .{ peer, group };
            if (!self.tied.containsKey(key)) {
                if (!self.tied.hasRoom(key)) return;
                var places: PairTies = .{};
                if (self.tied_of.get(pair)) |held| {
                    places = held.*;
                } else if (!self.tied_of.hasRoom(pair)) return;
                const free = for (&places.slots) |*place| {
                    if (pairTie(self, place.*, peer, &group) == null) break place;
                } else return;
                self.accounts.charge(peer, .ties) catch return;
                _ = self.tied.put(key, .{}) catch unreachable;
                free.* = @intCast(self.tied.slotOf(key).?);
                _ = self.tied_of.put(pair, places) catch unreachable;
            }
            self.tied.getMut(key).?.bits.set(index);
            self.closePromises(group, index, peer);
            assert(self.tiedToRoot(peer, .init(group, index)));
        }

        /// Notes `key` among what the domain can now tell of, for the
        /// pass of `runAuth`. `false`: there is no room for it now.
        fn noteWaited(self: *Self, key: Waited) bool {
            if (!self.authing.containsKey(key) and !self.authing.hasRoom(key)) return false;
            const lap = self.auth_pass.doom();
            const work: Authing = switch (key) {
                .authority => .{ .lap = lap, .outside_next = null, .retry_next = null },
                .group => .{ .lap = lap },
            };
            _ = self.authing.put(key, work) catch unreachable;
            return true;
        }

        /// The line of what the host handed over is full: the call is
        /// refused, and `advance` says when it has room (`host.Advance`).
        fn refuse(self: *Self) Error {
            self.install_refused = true;
            return error.Full;
        }

        /// The host installed `authority`: the copies that waited for it
        /// (`host.Check.defer`) are taken up again, each once, and their
        /// type's check decides them now; a sender tied to it becomes an
        /// announcer of what it sent where a copy of its that waited
        /// passes that check, and its tie is dropped where none does.
        /// `auth_burst` units of that are done here and the rest by
        /// `advance`, which is due at once (rule R9).
        ///
        /// The host makes the call once, when the block is installed, in
        /// any order with `onGroupsAuthenticated` for the groups the
        /// block commits and with the catalog's own change of answer: a
        /// copy that the catalog still has wait keeps waiting, with its
        /// sender's tie, and is taken up again at the next of either call
        /// that names its authority or its group.
        ///
        /// With no room for the authority now it waits in the node's
        /// line and `advance` takes it up: the host does nothing more.
        /// `error.Full`: that line is full too, nothing changed, and the
        /// host makes the same call again once `advance` answers
        /// `refused`.
        pub fn onAuthorityInstalled(self: *Self, authority: Authority, now: Timestamp, catalog: Catalog) Error!void {
            self.tick(now);
            const key: Waited = .{ .authority = authority };
            if (!noteWaited(self, key)) {
                self.installs.pushBack(.{ .waited = key }) catch return refuse(self);
                return;
            }
            var burst: u32 = auth_burst;
            runAuth(self, &burst, now, catalog);
        }

        /// Whether a chunk that waits for `authority`, or with none for
        /// the domain's word, is taken up again: the host said its
        /// authority is installed, or that the domain can tell of its
        /// group, whatever it waits for.
        fn released(self: *const Self, group: *const GroupId, authority: ?Authority) bool {
            if (authority) |named| {
                if (self.authing.containsKey(.{ .authority = named })) return true;
            }
            return self.authing.containsKey(.{ .group = group.* });
        }

        fn dueNow(self: *const Self, waited: Waited) bool {
            const work = self.authing.get(waited) orelse return false;
            return work.lap <= self.auth_pass.lap + 1;
        }

        /// Whether a tie is released in this pass of `runAuth`: what it
        /// waits for was noted before the pass began, so that every copy
        /// that waited with it was taken up first.
        fn tieDue(self: *const Self, group: *const GroupId, authority: ?Authority) bool {
            if (authority) |named| {
                if (dueNow(self, .{ .authority = named })) return true;
            }
            return dueNow(self, .{ .group = group.* });
        }

        /// The domain can now tell of `groups` (seacast-lite.md 4.2
        /// `on_block_installed`, seacast.md 4.2 `on_header_validated`):
        /// the chunks of them that waited are taken up again, each once,
        /// whatever they waited for; the senders tied to one it commits
        /// become announcers of what they sent, a tie on one it does not
        /// commit is dropped; and what was offered is asked for.
        ///
        /// `auth_burst` units of that are done here and the rest by
        /// `advance`, which is due at once (rule R9). `groups` may name a
        /// group more than once: it is noted once. A group there is no
        /// room for now waits in the node's line, and `advance` takes it
        /// up: the host does nothing more. All of `groups` are noted or
        /// wait so, or none: `error.Full`, the line has no room for those
        /// that would wait, leaves nothing changed, and the host makes the
        /// same call again once `advance` answers `refused`.
        pub fn onGroupsAuthenticated(self: *Self, groups: []const GroupId, now: Timestamp, catalog: Catalog) Error!void {
            self.tick(now);
            // A place is taken for each group that has none; those that
            // find none are counted for the line, and only if it has
            // room for them is any noted.
            const unnoted = std.math.maxInt(u64);
            var lined: usize = 0;
            var noted = false;
            for (groups) |group| {
                if (self.ended(&group) or !D.joined(catalog, group.type_id)) continue;
                if (self.authing.containsKey(.{ .group = group })) {
                    noted = true;
                    continue;
                }
                if (self.authing.put(.{ .group = group }, .{ .lap = unnoted })) |_| {
                    noted = true;
                } else |_| lined += 1;
            }
            if (lined > self.installs.capacity() - self.installs.len) {
                for (groups) |taken| {
                    const work = self.authing.get(.{ .group = taken }) orelse continue;
                    if (work.lap == unnoted) _ = self.authing.remove(.{ .group = taken });
                }
                return refuse(self);
            }
            for (groups) |group| {
                if (self.ended(&group) or !D.joined(catalog, group.type_id)) continue;
                if (self.authing.containsKey(.{ .group = group })) continue;
                self.installs.pushBack(.{ .waited = .{ .group = group } }) catch unreachable;
            }
            if (!noted) return;
            const lap = self.auth_pass.doom();
            assert(lap != unnoted);
            for (groups) |group| {
                if (self.authing.getMut(.{ .group = group })) |work| work.* = .{ .lap = lap };
            }
            var burst: u32 = auth_burst;
            runAuth(self, &burst, now, catalog);
        }

        /// What the host handed over that had no room when it came is
        /// taken up, first come first, while there is room and `budget`
        /// lasts: the head of the line waits for the pass that makes its
        /// room, and keeps what is behind it waiting.
        pub fn drainInstalls(self: *Self, budget: *u32) void {
            const bound = self.installs.len;
            for (0..bound) |_| {
                if (budget.* == 0) return;
                switch (self.installs.front().?.*) {
                    .waited => |key| {
                        const gone = switch (key) {
                            .group => |*group| self.ended(group),
                            .authority => false,
                        };
                        if (!gone and !noteWaited(self, key)) return;
                    },
                    .end => |ending| {
                        if (!self.expired(&ending.group)) self.retireGroup(ending.group, ending.until) catch return;
                    },
                }
                _ = self.installs.popFront();
                budget.* -= 1;
            }
        }

        /// The pass that takes up what waited for the domain's word on the
        /// groups and the authorities of `authing`: the
        /// deferred chunks, the ties, then each group's own work, a unit
        /// of `budget` an entry seen.
        pub fn runAuth(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) void {
            const pass = &self.auth_pass;
            for (0..4) |_| {
                if (!pass.active or budget.* == 0) return;
                assert(pass.step < 3);
                const done = switch (pass.step) {
                    0 => replayDeferred(self, budget, now, catalog),
                    1 => releaseTies(self, budget, now, catalog),
                    else => authGroups(self, budget, now, catalog),
                };
                if (!done) return;
                pass.step += 1;
                if (pass.step < 3) continue;
                pass.step = 0;
                pass.lap += 1;
                pass.active = !self.authing.isEmpty();
            }
        }

        /// The chunks of the groups of `authing` that waited are taken up
        /// again, each once; one past its time is dropped.
        fn replayDeferred(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) bool {
            const Batch = InlineVec(Deferred, 8);
            const Take = struct {
                node: *Self,
                batch: Batch = .{},

                fn keep(take: *@This(), _: *const ChunkId, deferred: *Deferred) bool {
                    if (!released(take.node, &deferred.chunk.group, deferred.authority)) return true;
                    take.batch.push(deferred.*) catch return true;
                    take.node.unchargeDeferred(deferred);
                    return false;
                }
            };
            const rounds = budget.*;
            for (0..rounds) |_| {
                if (budget.* == 0) return false;
                var take: Take = .{ .node = self };
                var room: u32 = @intCast(@min(budget.*, Batch.capacity));
                const given = room;
                const lapped = self.pending.sweep(.prompt, &room, &take, Take.keep);
                budget.* -= given - room;
                for (take.batch.constSlice()) |*deferred| {
                    assert(self.buffers_kept > self.releases.len);
                    self.buffers_kept -= 1;
                    var kept = false;
                    if (now <= deferred.until) {
                        if (self.slots.resolve(deferred.peer)) |sender| {
                            markTie(self, sender, deferred, catalog);
                            kept = takeUp(self, sender, deferred.chunk, now, catalog);
                        }
                    }
                    if (!kept) {
                        self.buffers_kept += 1;
                        self.releaseBuffer(deferred.chunk.frame);
                    }
                }
                charge(budget, take.batch.len);
                if (lapped) return true;
            }
            return false;
        }

        /// A copy of `sender`'s that waited for an authority is taken up
        /// again: what its type's check says of it now is noted with the
        /// sender's tie to that authority, for `releaseTies`.
        fn markTie(self: *Self, sender: PeerId, deferred: *const Deferred, catalog: Catalog) void {
            const authority = deferred.authority orelse return;
            const held = self.tied.getMut(.{ sender, deferred.chunk.group, authority }) orelse return;
            switch (D.check(catalog, &deferred.chunk)) {
                .accept => held.proven = true,
                .@"defer" => |named| {
                    if (std.mem.eql(u8, &named, &authority)) held.again = true;
                },
                .reject => {},
            }
        }

        /// Releases the ties on the groups and the authorities of
        /// `authing` that this pass took the chunks up for. The sender of
        /// a tie on a group the domain commits is unparked and becomes an
        /// announcer of what it sent: for a tie on an authority, only
        /// where a copy of the sender's that waited for it passed its
        /// type's check, so that the authority is known to commit the
        /// group (seacast-lite.md 4.2). A tie whose copy waits again is
        /// kept. Any other is dropped. An index a unit of `budget`
        /// (`dropTie`): a tie the budget cut short is seen again.
        fn releaseTies(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) bool {
            const Release = struct {
                node: *Self,
                budget: *u32,
                now: Timestamp,
                catalog: Catalog,

                fn keep(release: *const @This(), key: *const TieKey, held: *Tie) bool {
                    const node = release.node;
                    const peer = key[0];
                    const group = key[1];
                    if (!tieDue(node, &group, key[2])) return true;
                    // What a closed peer left is the reclaim pass's.
                    const slot = node.slots.get(peer) orelse return true;
                    const proven = key[2] == null or held.proven;
                    if (held.again and !proven) {
                        held.again = false;
                        return true;
                    }
                    if (!node.ended(&group) and D.joined(release.catalog, group.type_id)) {
                        const offer = proven and D.authenticable(release.catalog, &group);
                        const park = .{ slot.node_id, group };
                        if (offer) {
                            if (node.kept_parks.get(park)) |kept| {
                                if (kept.state == .parked) node.dropPark(park);
                            }
                        }
                        if (!node.dropTie(key, held, offer, release.budget, release.now, release.catalog)) {
                            node.auth_pass.unfinished = true;
                            return true;
                        }
                    }
                    node.endTie(key);
                    return false;
                }
            };
            const release: Release = .{ .node = self, .budget = budget, .now = now, .catalog = catalog };
            if (!self.tied.sweep(.prompt, budget, &release, Release.keep)) return false;
            const done = !self.auth_pass.unfinished;
            self.auth_pass.unfinished = false;
            return done;
        }

        /// Each group of `authing` whose chunks and ties this pass has
        /// taken up: the requests that came before its gate opened and
        /// fall outside what this node serves go, what was offered of it
        /// is asked for, and it leaves `authing`.
        fn authGroups(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) bool {
            const Step = struct {
                node: *Self,
                budget: *u32,
                now: Timestamp,
                catalog: Catalog,

                fn keep(step: *const @This(), waited: *const Waited, work: *Authing) bool {
                    const node = step.node;
                    if (work.lap > node.auth_pass.lap + 1) return true;
                    const group = switch (waited.*) {
                        .group => |*of| of,
                        .authority => return false,
                    };
                    if (node.ended(group) or !D.joined(step.catalog, group.type_id)) return false;
                    if (work.outside_next) |*next| {
                        if (!node.dropOutsideStep(group.*, next, step.budget, step.catalog)) return cut(node);
                        work.outside_next = null;
                    }
                    if (work.retry_next) |*next| {
                        if (!node.retryLedgerStep(group.*, next, step.budget, step.now, step.catalog)) return cut(node);
                        work.retry_next = null;
                        if (node.groups.getMut(group)) |record| record.asks_gated = false;
                    }
                    return false;
                }

                fn cut(node: *Self) bool {
                    node.auth_pass.unfinished = true;
                    return true;
                }
            };
            const step: Step = .{ .node = self, .budget = budget, .now = now, .catalog = catalog };
            if (!self.authing.sweep(.prompt, budget, &step, Step.keep)) return false;
            // A group whose own work the budget cut short is seen again.
            const done = !self.auth_pass.unfinished;
            self.auth_pass.unfinished = false;
            return done;
        }

        /// Takes the tie `key` apart, lowest index first, a unit of
        /// `budget` an index with the announcers its retry looks through,
        /// the first whatever is left of the budget (rule R9): the tie
        /// holds an index no more once it is done. With `offer` the
        /// sender becomes an announcer of the index, where the group has
        /// it and this node does not (seacast-lite.md 4.2); without, its
        /// offer of the index goes and the index is asked of another
        /// (`drop_tie`). Not for an index another tie of the sender's
        /// holds still. Returns whether the tie holds nothing more: the
        /// caller then ends it.
        pub fn dropTie(
            self: *Self,
            key: *const TieKey,
            held: *Tie,
            offer: bool,
            budget: *u32,
            now: Timestamp,
            catalog: Catalog,
        ) bool {
            const peer = key[0];
            const group = key[1];
            const tied = held.bits.finite() orelse {
                held.bits = .empty;
                return true;
            };
            const auth = D.authenticable(catalog, &group);
            // An index the group does not have is dropped
            // (seacast-lite.md 4.2).
            const count: u32 = if (self.groups.get(&group)) |record|
                if (record.hdr) |shape| shape.n else max_bitmap_bits
            else
                max_bitmap_bits;
            var done: u32 = 0;
            var offered = false;
            var indices = tied.iterator();
            while (indices.next()) |i| {
                if (done > 0 and budget.* == 0) break;
                charge(budget, 1 + self.peers.len / 16);
                done += 1;
                held.bits.clear(i);
                const ask: Ask = .init(group, i);
                if (self.tiedToRoot(peer, ask)) continue;
                if (!offer) {
                    self.dropOffer(group, i, peer);
                    if (auth) self.retryOffer(ask, now, catalog);
                    continue;
                }
                if (i >= count) continue;
                _ = self.asked_parked.remove(.{ group, i }, peer);
                if (self.groups.hasBit(&group, .mine, i)) continue;
                if (!self.isLinked(peer, group.type_id)) continue;
                // The offer may be on record though its sender's node has
                // no share left to list it under: it is asked for all the
                // same.
                _ = self.addOffer(ask, peer, now);
                offered = true;
            }
            // A group's own pass asks for what was offered of it
            // (`authGroups`); an authority's has no group, and its asks
            // wait for no heartbeat.
            if (offered and key[2] != null) {
                const record = self.groups.getMut(&group) orelse (self.groups.rec(group) catch null);
                if (record) |kept| {
                    if (kept.known_at == null) kept.known_at = now;
                    self.retryGroup(group, kept);
                } else self.holdGroup(group);
            }
            return held.bits.isEmpty();
        }

        /// Starts level 2 of `group` if it has what it takes
        /// (`check_completion`). With no room for the job or the claim the
        /// group stays as it is, and is taken up when there is
        /// (`retryReady`).
        pub fn checkCompletion(self: *Self, group: GroupId, now: Timestamp, catalog: Catalog) void {
            const record = self.groups.getMut(&group) orelse return;
            if (record.state != .collecting or self.ended(&group)) return;
            const interest = self.groups.bits(&group, .interest) orelse return;
            if (interest.isEmpty() or !self.interestSatisfied(&group)) return;
            const shape = record.hdr.?;
            const at_k = D.decodeAtK(catalog, &group);
            const whole: Bitmap = .allBits(shape.n);
            if (at_k and !self.groups.canPutBits(&group, &whole)) {
                // The upkeep takes it up (`rearmDuties`).
                record.ready = true;
                return;
            }
            if (at_k and !decodeRoom(self)) {
                record.ready = true;
                _ = self.ready_groups.insert(group) catch {};
                return;
            }
            record.ready = false;
            record.stop_pull = true;
            if (at_k) {
                record.state = .decoding;
                // Claimed before the decode (seacast.md 4.6 `claim_group`).
                self.groups.putBits(group, .mine, whole) catch unreachable;
            } else {
                record.state = .complete;
                if (D.decodeLater(catalog, &group, self.rng.nextU64())) |later| {
                    const params = D.params(catalog, group.type_id).?;
                    self.armWait(group, record, (record.known_at orelse now) +| later, params, now) catch {};
                }
            }
            self.tell(group, catalog);
            self.closeGroupPromises(group, shape.n);
            if (at_k) self.startDecode(group) catch unreachable;
            assert(record.state != .collecting and record.stop_pull.?);
        }

        /// The groups at `K` whose decode had no room are taken up again,
        /// while there is room and `budget` lasts.
        pub fn retryReady(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) void {
            const Batch = InlineVec(GroupId, 8);
            const Take = struct {
                batch: Batch = .{},

                fn keep(take: *@This(), group: *const GroupId) bool {
                    take.batch.push(group.*) catch return true;
                    return false;
                }
            };
            const rounds = self.ready_groups.len();
            for (0..rounds) |_| {
                if (budget.* == 0 or self.ready_groups.isEmpty() or self.decode_jobs.isFull()) return;
                var take: Take = .{};
                var room: u32 = @intCast(@min(budget.*, Batch.capacity));
                const given = room;
                _ = self.ready_groups.sweep(.prompt, &room, &take, Take.keep);
                budget.* -= given - room;
                for (take.batch.constSlice()) |group| {
                    const record = self.groups.getMut(&group) orelse continue;
                    record.ready = false;
                    if (record.state == .complete and record.reconsider_at != null and record.reconsider_at.? <= now) {
                        // A delayed duty that was due and had no room for
                        // its decode (`reconsider`).
                        if (record.reconsider_timer) |timer| _ = self.timers.cancel(timer);
                        record.reconsider_timer = null;
                        self.reconsider(group, now, catalog);
                        continue;
                    }
                    self.checkCompletion(group, now, catalog);
                }
                charge(budget, take.batch.len);
            }
        }

        /// Whether this node holds what it wants of `group`
        /// (`interest_satisfied`).
        pub fn interestSatisfied(self: *const Self, group: *const GroupId) bool {
            const record = self.groups.get(group) orelse return false;
            const shape = record.hdr orelse return false;
            const received = self.groups.bits(group, .received) orelse Bitmap.empty;
            const rebuilt = self.groups.bits(group, .rebuilt) orelse Bitmap.empty;
            const have = received.bitOr(&rebuilt);
            const want = self.groups.bits(group, .interest) orelse Bitmap.empty;
            if (want.isUnbounded()) return !have.isUnbounded() and have.popcount() >= shape.k;
            return want.andNot(&have).isEmpty();
        }

        /// Collects the chunks held of `group` into `decode_in_scratch`, in
        /// index order, and gives its shape. Null if there is nothing to
        /// decode.
        pub fn decodeInputs(self: *Self, group: *const GroupId) ?Shape {
            if (self.ended(group)) return null;
            const record = self.groups.get(group) orelse return null;
            const shape = record.hdr orelse return null;
            const held = (self.groups.bits(group, .mine) orelse Bitmap.empty).finite() orelse return null;
            self.decode_in_scratch.clear();
            var indices = held.iterator();
            while (indices.next()) |index| {
                const chunk = self.chunks.get(.{ group.*, index }) orelse continue;
                self.decode_in_scratch.push(chunk.*) catch unreachable;
            }
            return if (self.decode_in_scratch.isEmpty()) null else shape;
        }

        /// Whether a decode job has a place: the jobs of groups that ended
        /// or decoded since are dropped for it.
        fn decodeRoom(self: *Self) bool {
            if (!self.decode_jobs.isFull()) return true;
            const Live = struct {
                fn keep(node: *Self, token: *DecodeToken) bool {
                    return node.decodingUnder(token.*) != null;
                }
            };
            self.decode_jobs.retain(self, Live.keep);
            return !self.decode_jobs.isFull();
        }

        /// Queues level 2 of `group` for the host (`start(decode_group,
        /// g)`), under a number of its own. `error.Full`: the job has no
        /// room, and the group stays as it was.
        pub fn startDecode(self: *Self, group: GroupId) Error!void {
            const record = self.groups.getMut(&group) orelse return error.Full;
            if (!decodeRoom(self)) return error.Full;
            record.decode_job = self.next_job;
            self.next_job += 1;
            const token: DecodeToken = .{
                .node = self.instance,
                .group = group,
                .generation = record.generation,
                .job = record.decode_job,
            };
            self.decode_jobs.pushBack(token) catch unreachable;
        }

        /// The result of the level 2 `popDecodeJob` gave under `token`:
        /// taken once, for the decode the group's record awaits (rule R5).
        /// The token is looked at before anything else: for one that names
        /// no decode awaited, as a result that comes twice, nothing is
        /// changed and every buffer is the host's still, whatever a
        /// result taken before under the token transferred: a stale
        /// result transfers nothing. `decoded` is null if the group is
        /// inconsistent; `rebuilt` is the chunk at every index of the
        /// group, lowest first, each with the id the binding computes for
        /// it. A result with an object and fewer chunks than the group
        /// A result with an object whose chunk at a place the node holds
        /// none at is one no bitmap can name is a decode that failed:
        /// taken, nothing kept, and the group dropped. `error.Full`: the
        /// node has no room for the result now; nothing was taken, every
        /// buffer is the host's, and the host calls again, with the same
        /// token, once it has drained what the node has for it.
        /// `error.Malformed`: the result is the awaited job's and is not
        /// one a decode gives: with an object, `rebuilt` has not a chunk
        /// an index of the group, or a chunk of it does not fill the
        /// place it stands at (`codec.project`) or bears an id of another
        /// group. Nothing was taken, as for `error.Full`, and the job is
        /// awaited still: the host answers it again, with a result that
        /// is well formed or with none.
        ///
        /// A result that is taken ends the lease of the job's inputs
        /// (`host.DecodeJob`), and so does a stale one: for a job the
        /// node cancelled it is the host's word that the job's worker has
        /// stopped, as `onCancelled` is, and whichever comes second is a
        /// no-op. An error keeps the lease.
        ///
        /// Every place of the group that lacks its chunk is reserved
        /// before any is acted on, so that all are kept or none (rule R7);
        /// a place of another group that a rebuilt chunk fills is kept if
        /// there is room for it, and only the places that were kept are
        /// offered or pushed.
        pub fn onDecoded(
            self: *Self,
            token: DecodeToken,
            decoded: ?Buffer,
            rebuilt: []const Chunk,
            now: Timestamp,
            catalog: Catalog,
        ) DecodeError!Decoded {
            self.tick(now);
            const result = try takeDecoded(self, token, decoded, rebuilt, now, catalog);
            self.endLease(token);
            return result;
        }

        /// Whether `rebuilt` is the chunks of `group`, each at its place:
        /// what the node keeps of a result is kept by the place, so a
        /// chunk that does not fill its place would be served as one that
        /// does (rule R5).
        fn wellFormed(group: *const GroupId, shape: Shape, rebuilt: []const Chunk, catalog: Catalog) bool {
            if (rebuilt.len != shape.n) return false;
            for (rebuilt, 0..) |*chunk, at| {
                if (!GroupId.ofChunkId(&chunk.cached_id).eql(&chunk.group)) return false;
                const projected = D.project(catalog, chunk);
                const placed = for (projected.constSlice()) |place| {
                    if (place[1] == at and place[0].eql(group)) break true;
                } else false;
                if (!placed) return false;
            }
            return true;
        }

        /// Whether `rebuilt` gives every place of `group` the node holds
        /// no chunk at one it can keep.
        fn coversGroup(self: *const Self, group: *const GroupId, shape: Shape, rebuilt: []const Chunk) bool {
            assert(rebuilt.len == shape.n);
            for (rebuilt[0..shape.n], 0..) |*chunk, at| {
                if (chunk.index < max_bitmap_bits) continue;
                if (!self.chunks.containsKey(.{ group.*, @intCast(at) })) return false;
            }
            return true;
        }

        fn takeDecoded(
            self: *Self,
            token: DecodeToken,
            decoded: ?Buffer,
            rebuilt: []const Chunk,
            now: Timestamp,
            catalog: Catalog,
        ) DecodeError!Decoded {
            var result: Decoded = .{};
            const group = token.group;
            const record = self.decodingUnder(token) orelse return result;
            const shape = record.hdr.?;
            const object = decoded orelse {
                result.taken = true;
                record.decode_job = 0;
                self.dropGroup(group, now);
                return result;
            };
            if (!wellFormed(&group, shape, rebuilt, catalog)) return error.Malformed;
            assert(rebuilt.len <= max_bitmap_bits);
            if (!coversGroup(self, &group, shape, rebuilt)) {
                result.taken = true;
                record.decode_job = 0;
                self.dropGroup(group, now);
                return result;
            }
            // A chunk's place in the group is its place in `rebuilt`, not
            // its own index: a chunk of two groups keeps the index of its
            // first (seacast.md 4.6).
            const count: u32 = shape.n;
            if (self.deliveries.isFull() or self.buffers_kept >= self.releases.capacity()) return error.Full;

            const axes = &self.axis_scratch;
            axes.clear();
            const reserved = for (rebuilt[0..count], 0..) |*chunk, at| {
                const place: GroupIndex = .{ group, @intCast(at) };
                if (chunk.index >= max_bitmap_bits or self.chunks.containsKey(place)) continue;
                var axis = planAxis(self, chunk, place, catalog);
                if (axis.plan != .store) continue;
                var stored: Chunk = chunk.*;
                const held = self.stored.getMut(chunk.cached_id);
                if (held) |canonical| stored.frame = canonical.frame;
                // A buffer of its own leaves room for the object's.
                const fits = held != null or
                    (self.buffers_kept + 1 < self.releases.capacity() and self.stored.hasRoom(chunk.cached_id));
                if (!fits or !reserveAxis(self, &axis, &stored, catalog)) {
                    unreserveAxis(self, &axis);
                    break false;
                }
                if (held) |canonical| {
                    canonical.places += 1;
                } else {
                    self.keepBuffer() catch unreachable;
                    _ = self.stored.put(chunk.cached_id, .{ .frame = stored.frame, .places = 1 }) catch unreachable;
                    result.chunks.set(place[1]);
                }
                axes.push(axis) catch unreachable;
            } else true;
            if (!reserved) {
                for (0..axes.len) |back| {
                    const axis = &axes.slice()[axes.len - 1 - back];
                    const id = self.known_id.get(.{ axis.group, axis.index }).?.*;
                    const held = self.stored.getMut(id).?;
                    held.places -= 1;
                    if (held.places == 0 and held.leases == 0) {
                        assert(result.chunks.has(axis.index));
                        _ = self.stored.remove(id);
                        self.buffers_kept -= 1;
                    }
                    unreserveAxis(self, axis);
                }
                axes.clear();
                return error.Full;
            }

            result.taken = true;
            record.decode_job = 0;
            for (axes.constSlice()) |*axis| commitAxis(self, axis, null, now, catalog);
            const items = &self.rebuilt_scratch;
            items.clear();
            for (axes.constSlice()) |*axis| {
                const chunk = &rebuilt[axis.index];
                items.push(.{ .group = group, .index = axis.index, .source = axis.index }) catch unreachable;
                const projected = D.project(catalog, chunk);
                for (projected.constSlice()) |across| {
                    if (across[0].eql(&group)) continue;
                    const filled = admit(self, chunk, &.{across}, null, null, now, catalog);
                    assert(!filled.kept);
                    if (self.acceptedId(&chunk.cached_id, &across[0], across[1])) {
                        items.push(.{ .group = across[0], .index = across[1], .source = axis.index }) catch unreachable;
                    }
                    if (filled.stored > 0) self.checkCompletion(across[0], now, catalog);
                }
            }
            record.state = .complete;
            record.last_activity = now;
            if (record.reconsider_timer) |timer| _ = self.timers.cancel(timer);
            record.reconsider_timer = null;
            record.reconsider_at = null;
            self.pushRebuilt(group, now, catalog);
            self.keepBuffer() catch unreachable;
            const delivered: GroupToken = .{ .group = group, .generation = record.generation };
            self.deliveries.pushBack(.{ .token = delivered, .object = object }) catch unreachable;
            result.object = true;
            assert(self.decodingUnder(token) == null);
            return result;
        }

        /// The object of the delivery that bore `token` failed the
        /// application's level 3: the group is dropped (`dropGroup`), if
        /// its record is the one the object was rebuilt under still. The
        /// token is looked at before anything else and is good once: for
        /// one of another node, one whose delivery `popDelivery` did not
        /// give, or one a verdict was taken under before, nothing is
        /// changed. A verdict that comes after the group ended, though a
        /// later record has its id, changes nothing. Returns whether the
        /// group was dropped.
        pub fn dropDelivered(self: *Self, token: types.DeliveryToken, now: Timestamp) bool {
            self.tick(now);
            if (token.node != self.instance) return false;
            const record = self.groups.resolve(.{ .group = token.group, .generation = token.generation }) orelse
                return false;
            if (!record.delivery_out) return false;
            record.delivery_out = false;
            if (self.expired(&token.group)) return false;
            self.dropGroup(token.group, now);
            assert(self.dropped(&token.group));
            return true;
        }

        /// `group` failed level 2 or 3: its chunks are not acted on
        /// (seacast.md 4.6 `drop_group`). Nothing of it is written from
        /// now on: a chunk of it resolves to none, an ask is gated, and an
        /// offer is cut at the write. By the group's id alone, whatever
        /// its record: a host's level 3 answers with `dropDelivered`.
        pub fn dropGroup(self: *Self, group: GroupId, now: Timestamp) void {
            self.tick(now);
            const record = self.groups.getMut(&group) orelse return;
            if (self.expired(&group)) return;
            record.state = .invalid;
            record.stop_pull = true;
            record.ready = false;
            if (record.decode_job != 0) self.cancelDecode(record.decode_job);
            record.decode_job = 0;
            _ = self.ready_groups.remove(group);
            if (record.reconsider_timer) |timer| _ = self.timers.cancel(timer);
            record.reconsider_timer = null;
            record.reconsider_at = null;
            self.gossip_history.removeGroup(&group);
            self.closeGroupPromises(group, if (record.hdr) |shape| shape.n else max_bitmap_bits);
            assert(self.dropped(&group));
        }

        fn tombstoneEnd(self: *const Self, group: *const GroupId, now: Timestamp) Timestamp {
            if (self.groups.get(group)) |record| {
                if (record.ended_until) |until| return until;
                if (record.deadline) |end| return end;
            }
            return now +| self.config.tombstone_ttl;
        }

        /// Ends `group` now, as the end of its lifetime would, for a domain
        /// whose window the group has left or whose word on it is
        /// withdrawn: its chunks still waiting go with it, and it leaves
        /// a tombstone. From this call on no job handed out for the group
        /// is acted on: its record is marked or gone, and its provisional
        /// place is given up (rule R5).
        ///
        /// While too many groups are being cleared the group ends in
        /// place, under a record that keeps it out as its tombstone
        /// would. With no room for that either, the end waits in the
        /// node's line and `advance` takes it up, the host doing nothing
        /// more: until then nothing keeps the group out. `error.Full`:
        /// that line is full too, and the host makes the same call again
        /// once `advance` answers `refused`.
        pub fn endGroup(self: *Self, group: GroupId, now: Timestamp) Error!void {
            self.tick(now);
            if (self.expired(&group)) return;
            defer assert(self.provisional.get(group) == null);
            const until = tombstoneEnd(self, &group, now);
            self.retireGroup(group, until) catch {
                self.installs.pushBack(.{ .end = .{ .group = group, .until = until } }) catch return refuse(self);
                return;
            };
            assert(self.expired(&group) and self.ended(&group));
        }

        /// Ends the groups past their lifetime and gives up the tombstones
        /// past theirs (seacast-lite.md 8.1), within `budget`: a group
        /// `GROUP_TTL` after its last chunk or its completion leaves a
        /// tombstone; a deferred chunk goes when its time is up; a group
        /// the domain gave a deadline goes at it if that is sooner, and its
        /// tombstone is kept until it. Returns whether every chunk, group
        /// and tombstone was seen.
        pub fn expireGroups(self: *Self, now: Timestamp, budget: *u32) bool {
            const pass = &self.upkeep;
            assert(pass.groups_phase < 5);
            for (0..5) |_| {
                if (budget.* == 0) return false;
                const done = switch (pass.groups_phase) {
                    0 => expireDeferred(self, now, budget),
                    1 => expireDue(self, now, budget),
                    2 => expireTombstones(self, now, budget),
                    3 => expireRejected(self, now, budget),
                    else => expireProvisional(self, budget),
                };
                if (!done) return false;
                pass.entered = false;
                pass.groups_phase += 1;
                if (pass.groups_phase < 5) continue;
                pass.groups_phase = 0;
                return true;
            }
            unreachable;
        }

        fn expireDeferred(self: *Self, now: Timestamp, budget: *u32) bool {
            const Step = struct {
                node: *Self,
                now: Timestamp,

                fn keep(step: @This(), _: *const ChunkId, deferred: *Deferred) bool {
                    if (step.now <= deferred.until) return true;
                    step.node.unchargeDeferred(deferred);
                    step.node.releaseBuffer(deferred.chunk.frame);
                    return false;
                }
            };
            const step: Step = .{ .node = self, .now = now };
            return self.pending.sweep(.periodic, budget, step, Step.keep);
        }

        fn expireDue(self: *Self, now: Timestamp, budget: *u32) bool {
            const Batch = InlineVec(GroupId, 16);
            const Take = struct {
                now: Timestamp,
                ttl: types.Duration,
                batch: Batch = .{},

                fn keep(take: *@This(), group: *const GroupId, record: *Group) bool {
                    // A record nothing has stamped yet counts from now.
                    if (record.known_at == null and record.last_activity == null) record.known_at = take.now;
                    const active = record.last_activity orelse record.known_at.?;
                    const late = if (record.deadline) |end| take.now > end else false;
                    const over = record.ended_until != null or late or take.now -| active > take.ttl;
                    if (over) take.batch.push(group.*) catch unreachable;
                    return true;
                }
            };
            const rounds = budget.*;
            for (0..rounds) |_| {
                if (budget.* == 0) return false;
                var take: Take = .{ .now = now, .ttl = self.config.group_ttl };
                var room: u32 = @intCast(@min(budget.*, Batch.capacity));
                const given = room;
                const lapped = self.groups.recs.sweep(.periodic, &room, &take, Take.keep);
                budget.* -= given - room;
                // One that cannot end yet, too many being cleared, is
                // taken up at the next heartbeat.
                for (take.batch.constSlice()) |group| {
                    self.retireGroup(group, tombstoneEnd(self, &group, now)) catch {};
                }
                charge(budget, take.batch.len);
                if (lapped) return true;
            }
            return false;
        }

        fn expireRejected(self: *Self, now: Timestamp, budget: *u32) bool {
            const Step = struct {
                node: *Self,
                now: Timestamp,

                fn keep(step: @This(), _: *const ChunkId, entry: *Rejected) bool {
                    if (step.now <= entry.until) return true;
                    step.node.accounts.releaseAt(entry.account, .rejected);
                    return false;
                }
            };
            const step: Step = .{ .node = self, .now = now };
            return self.rejected_ids.sweep(.periodic, budget, step, Step.keep);
        }

        /// A provisional place past the domain's window or its group's
        /// lifetime goes, with its charge, though a job handed out under
        /// it was never answered: the job is cancelled.
        fn expireProvisional(self: *Self, budget: *u32) bool {
            const Step = struct {
                fn keep(node: *Self, group: *const GroupId, entry: *Provisional) bool {
                    if (provisionalLive(node, group) != null) return true;
                    node.accounts.releaseAt(entry.account, .provisional);
                    if (entry.jobs > 0) node.scanJobs();
                    return false;
                }
            };
            return self.provisional.sweep(.periodic, budget, self, Step.keep);
        }

        fn expireTombstones(self: *Self, now: Timestamp, budget: *u32) bool {
            const Step = struct {
                node: *const Self,
                now: Timestamp,

                fn keep(step: @This(), group: *const GroupId, until: *Timestamp) bool {
                    return !step.node.tombstoneDone(group, until.*, step.now);
                }
            };
            const step: Step = .{ .node = self, .now = now };
            return self.tombstones.sweep(.periodic, budget, step, Step.keep);
        }
    };
}

test {
    _ = @import("groups_test.zig");
}
