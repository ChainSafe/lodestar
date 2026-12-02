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
const state = @import("state.zig");
const Group = state.Group;
const PairKey = state.PairKey;
const types = @import("types.zig");
const Ask = types.Ask;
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

pub const Places = InlineVec(GroupIndex, collections.max_projected);

/// A group the domain can tell of since `onGroupsAuthenticated`, while its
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
/// provisional place it was kept under, zero if its group had neither, and
/// when it lapses.
pub const Rejected = struct {
    owner: u64,
    until: Timestamp,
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
            const bits = self.tied_bits.get(.{ peer, ask.group }) orelse return false;
            return bits.has(ask.index);
        }

        /// Arms the one timer of `group`'s delayed decode duty at `at`
        /// (`arm(g, at)`), in place of one armed before. `error.Full`: the
        /// group has no record and can have none, or no timer is free; the
        /// duty then has its time and no timer.
        pub fn arm(self: *Self, group: GroupId, at: Timestamp, now: Timestamp) Error!void {
            const record = try self.groups.rec(group);
            return self.armRecord(group, record, at, now);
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
        /// 4.2 `on_chunk`). `chunk.cached_id` is the binding's, from the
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
            peer: PeerId,
            group: *const GroupId,
            index: u32,
            id: ?*const ChunkId,
            now: Timestamp,
            catalog: Catalog,
        ) bool {
            _ = id;
            self.tick(now);
            if (!self.slots.contains(peer)) return false;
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
                if (self.awaitsReply(peer, &group, chunk.index, catalog) and D.check(catalog, &chunk)) {
                    self.noteProbeArrival(peer, &chunk, catalog);
                }
                return false;
            }
            if (!D.check(catalog, &chunk)) {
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
                if (now <= waiting.until) {
                    self.tie(peer, group, chunk.index);
                    self.noteProbeArrival(peer, &chunk, catalog);
                }
                return false;
            }
            if (self.verifying.containsKey(id)) {
                noteVerifyingClaimant(self, peer, &chunk, catalog);
                answered(self, peer, &chunk, catalog);
                return false;
            }
            if (self.seen_ids.contains(id) or rejected(self, &id, &group, now)) return false;

            var auth: ?Auth = null;
            if (!authentic(self, &group)) {
                const context = D.context(catalog, &chunk);
                const header_id = D.headerId(catalog, &chunk);
                switch (D.authenticate(catalog, &group, &header_id, context)) {
                    .accept => {},
                    .@"defer" => {
                        self.noteProbeArrival(peer, &chunk, catalog);
                        return self.deferChunk(peer, chunk, now, catalog);
                    },
                    .reject => {
                        // The domain's no is the sender's (seacast.md 4.2).
                        // Nothing is kept of the id: the group is not one
                        // the domain told of (rule R6).
                        self.penalise(peer, .invalid_chunk_level1);
                        return false;
                    },
                    .ignore, .pending => {
                        self.noteProbeArrival(peer, &chunk, catalog);
                        return false;
                    },
                }
                const deadline = D.deadline(catalog, &group, context);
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
                .@"defer" => {
                    self.noteProbeArrival(peer, &chunk, catalog);
                    return self.deferChunk(peer, chunk, now, catalog);
                },
                .ignore => {
                    self.noteProbeArrival(peer, &chunk, catalog);
                    return false;
                },
            }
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
        /// on: its verdict changes nothing.
        pub fn dropProvisional(self: *Self, group: *const GroupId) void {
            const entry = self.provisional.remove(group.*) orelse return;
            self.accounts.releaseAt(entry.account, .provisional);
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
                const record = self.groups.get(group) orelse break :owned true;
                break :owned record.generation == entry.owner;
            };
            if (!valid) _ = self.rejected_ids.remove(id.*);
            return valid;
        }

        /// `peer`'s copy of `chunk` waits for this node's verdict: its
        /// promise of the chunk is kept, and is not held against it while
        /// the verdict is the node's to give (seacast-lite.md 6.1).
        fn answered(self: *Self, peer: PeerId, chunk: *const Chunk, catalog: Catalog) void {
            assert(self.verifying.containsKey(chunk.cached_id));
            const projected = D.project(catalog, chunk);
            for (projected.constSlice()) |place| self.closePromises(place[0], place[1], peer);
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
            _ = self.rejected_ids.put(chunk.cached_id, .{ .owner = owner, .until = until }) catch {};
            self.penalise(peer, .invalid_chunk_level1);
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
        /// is `stale`, and nothing is changed for it. A verdict that is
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
            const slot = self.jobOut(job) orelse return .stale;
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
                    const claimant = if (claimant_stamp) |stamp| self.slots.resolve(stamp) else null;
                    break :taken accept(self, sender, chunk, claimant, null, now, catalog);
                },
                .reject => none: {
                    reject(self, sender, &chunk, null, now);
                    break :none false;
                },
                .@"defer" => self.deferChunk(sender, chunk, now, catalog),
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
            var having = self.pairs.having(&group);
            while (having.next()) |p| {
                if (!self.slots.contains(p)) continue;
                const entry = self.pairs.peerHas(.{ p, group }) orelse continue;
                if (entry.bits.finite()) |bits| {
                    var held = bits.iterator();
                    while (held.next()) |i| self.holders.insert(.{ group, i }, p) catch {};
                }
                if (entry.claim_all and self.isLinked(p, group.type_id)) self.claims.insert(group, p) catch {};
            }
            assert(record.isOpen() and record.state != null);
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

        /// Keeps a chunk until the domain can tell of its group
        /// (seacast-lite.md 4.2 `defer`). Returns whether the node kept the
        /// chunk's buffer.
        pub fn deferChunk(self: *Self, peer: PeerId, chunk: Chunk, now: Timestamp, catalog: Catalog) bool {
            const group = chunk.group;
            if (self.ended(&group)) return false;
            // A group beyond the peer's unknown groups: neither kept nor
            // tied (seacast-lite.md 8.2).
            if (!self.admitGroup(peer, &group)) return false;
            self.tie(peer, group, chunk.index);
            const context = D.context(catalog, &chunk);
            const until = D.deadline(catalog, &group, context) orelse now +| self.config.group_ttl;
            if (until < now) return false;
            return self.admitDeferred(peer, chunk, until) catch false;
        }

        /// Ties `peer` to the chunk at `(group, index)` it sent, which
        /// waits for the domain's word (`tie`).
        pub fn tie(self: *Self, peer: PeerId, group: GroupId, index: u32) void {
            if (self.ended(&group) or !self.slots.contains(peer)) return;
            if (!self.admitGroup(peer, &group) or !self.tieRoom(peer, &group, index)) return;
            const key: PairKey = .{ peer, group };
            if (!self.tied.containsKey(key)) {
                if (!self.tied.hasRoom(key) or !self.tied_bits.hasRoom(key)) return;
                self.accounts.charge(peer, .ties) catch return;
                _ = self.tied.put(key, .empty) catch unreachable;
                _ = self.tied_bits.put(key, .empty) catch unreachable;
            }
            self.tied.getMut(key).?.set(index);
            if (self.tied_bits.getMut(key)) |bits| bits.set(index);
            self.closePromises(group, index, peer);
            assert(self.tiedToRoot(peer, .init(group, index)));
        }

        /// The domain can now tell of `groups` (seacast-lite.md 4.2
        /// `on_block_installed`, seacast.md 4.2 `on_header_validated`):
        /// the chunks of them that waited are taken up again, each once;
        /// the senders tied to one it commits become announcers of what
        /// they sent, a tie on one it does not commit is dropped; and what
        /// was offered is asked for.
        ///
        /// `auth_burst` units of that are done here and the rest by
        /// `advance`, which is due at once (rule R9). `groups` may name a
        /// group more than once: it is noted once. All of `groups` are
        /// noted or none: `error.Full`, too many groups are being taken
        /// up, leaves nothing changed, and the host calls again with the
        /// same groups after `advance`.
        pub fn onGroupsAuthenticated(self: *Self, groups: []const GroupId, now: Timestamp, catalog: Catalog) Error!void {
            self.tick(now);
            // A place is taken for each group that has none, and given
            // back if one of them finds none: only then is any noted.
            const unnoted = std.math.maxInt(u64);
            for (groups, 0..) |group, at| {
                if (self.ended(&group) or !D.joined(catalog, group.type_id)) continue;
                if (self.authing.containsKey(group)) continue;
                _ = self.authing.put(group, .{ .lap = unnoted }) catch {
                    for (groups[0..at]) |taken| {
                        const work = self.authing.get(taken) orelse continue;
                        if (work.lap == unnoted) _ = self.authing.remove(taken);
                    }
                    return error.Full;
                };
            }
            if (groups.len == 0) return;
            const lap = self.auth_pass.doom();
            assert(lap != unnoted);
            for (groups) |group| {
                if (self.authing.getMut(group)) |work| work.* = .{ .lap = lap };
            }
            var burst: u32 = auth_burst;
            runAuth(self, &burst, now, catalog);
        }

        /// The pass that takes up what waited for the domain's word on the
        /// groups of `authing`: the deferred chunks, the ties, then each
        /// group's own work, a unit of `budget` an entry seen.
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
                    if (!take.node.authing.containsKey(deferred.chunk.group)) return true;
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

        /// Releases the ties on the groups of `authing`: the senders of a
        /// group the domain commits are unparked and become announcers of
        /// what they sent; a tie on any other is dropped.
        fn releaseTies(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) bool {
            const Release = struct {
                node: *Self,
                now: Timestamp,
                catalog: Catalog,

                fn keep(release: *const @This(), key: *const PairKey, bits: *Bitmap) bool {
                    const node = release.node;
                    const peer = key[0];
                    const group = key[1];
                    if (!node.authing.containsKey(group)) return true;
                    // What a closed peer left is the reclaim pass's.
                    const slot = node.slots.get(peer) orelse return true;
                    _ = node.tied_bits.remove(key.*);
                    node.accounts.release(peer, .ties);
                    if (node.ended(&group) or !D.joined(release.catalog, group.type_id)) return false;
                    if (!D.authenticable(release.catalog, &group)) {
                        node.dropTie(peer, group, bits, release.now, release.catalog);
                        return false;
                    }
                    const park = .{ slot.node_id, group };
                    if (node.kept_parks.get(park)) |kept| {
                        if (kept.state == .parked) _ = node.kept_parks.remove(park);
                    }
                    // An index the group does not have is dropped
                    // (seacast-lite.md 4.2).
                    const count: u32 = if (node.groups.get(&group)) |record|
                        if (record.hdr) |shape| shape.n else max_bitmap_bits
                    else
                        max_bitmap_bits;
                    const tied = bits.finite() orelse return false;
                    var indices = tied.iterator();
                    while (indices.next()) |i| {
                        if (i >= count) continue;
                        _ = node.asked_parked.remove(.{ group, i }, peer);
                        if (node.groups.hasBit(&group, .mine, i)) continue;
                        if (node.isLinked(peer, group.type_id)) _ = node.addOffer(.init(group, i), peer, release.now);
                    }
                    return false;
                }
            };
            const release: Release = .{ .node = self, .now = now, .catalog = catalog };
            return self.tied.sweep(.prompt, budget, &release, Release.keep);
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

                fn keep(step: *const @This(), group: *const GroupId, work: *Authing) bool {
                    const node = step.node;
                    if (work.lap > node.auth_pass.lap + 1) return true;
                    if (node.ended(group) or !D.joined(step.catalog, group.type_id)) return false;
                    if (work.outside_next) |*next| {
                        if (!node.dropOutsideStep(group.*, next, step.budget, step.catalog)) return cut(node);
                        work.outside_next = null;
                    }
                    if (work.retry_next) |*next| {
                        if (!node.retryLedgerStep(group.*, next, step.budget, step.now, step.catalog)) return cut(node);
                        work.retry_next = null;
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

        /// Drops `peer`'s tie on `bits` of `group` (`drop_tie`).
        pub fn dropTie(
            self: *Self,
            peer: PeerId,
            group: GroupId,
            bits: *const Bitmap,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            const tied = bits.finite() orelse return;
            const auth = D.authenticable(catalog, &group);
            var indices = tied.iterator();
            while (indices.next()) |i| {
                self.dropOffer(group, i, peer);
                if (auth) self.retryOffer(.init(group, i), now, catalog);
            }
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
                    if (self.groups.getMut(&group)) |record| record.ready = false;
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
        /// has indices, or one no bitmap can name where the node holds
        /// none, is a decode that failed: taken, nothing kept, and the
        /// group dropped. `error.Full`: the node has no room for the
        /// result now; nothing was taken, every buffer is the host's, and
        /// the host calls again, with the same token, once it has drained
        /// what the node has for it.
        ///
        /// A result that is taken or stale ends the lease of the job's
        /// inputs (`host.DecodeJob`); `error.Full` keeps it.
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
        ) Error!Decoded {
            self.tick(now);
            const result = try takeDecoded(self, token, decoded, rebuilt, now, catalog);
            self.endLease(token);
            return result;
        }

        /// Whether `rebuilt` gives every place of `group` the node holds
        /// no chunk at one it can keep.
        fn coversGroup(self: *const Self, group: *const GroupId, shape: Shape, rebuilt: []const Chunk) bool {
            if (rebuilt.len < shape.n) return false;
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
        ) Error!Decoded {
            assert(rebuilt.len <= max_bitmap_bits);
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
        /// its record is the one the object was rebuilt under still. A
        /// verdict that comes after the group ended, though a later record
        /// has its id, changes nothing. Returns whether the group was
        /// dropped.
        pub fn dropDelivered(self: *Self, token: GroupToken, now: Timestamp) bool {
            self.tick(now);
            if (self.groups.resolve(token) == null or self.expired(&token.group)) return false;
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
        /// whose window the group has left: its chunks still waiting go
        /// with it, and it leaves a tombstone. `error.Full`: too many
        /// groups are being cleared, and this one stays
        /// (`Node.retireGroup`).
        pub fn endGroup(self: *Self, group: GroupId, now: Timestamp) Error!void {
            self.tick(now);
            if (self.expired(&group)) return;
            try self.retireGroup(group, tombstoneEnd(self, &group, now));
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
            assert(pass.groups_phase < 4);
            for (0..4) |_| {
                if (budget.* == 0) return false;
                const done = switch (pass.groups_phase) {
                    0 => expireDeferred(self, now, budget),
                    1 => expireDue(self, now, budget),
                    2 => expireTombstones(self, now, budget),
                    else => expireRejected(self, now, budget),
                };
                if (!done) return false;
                pass.entered = false;
                pass.groups_phase += 1;
                if (pass.groups_phase < 4) continue;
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
                fn keep(at: Timestamp, _: *const ChunkId, entry: *Rejected) bool {
                    return at <= entry.until;
                }
            };
            return self.rejected_ids.sweep(.periodic, budget, now, Step.keep);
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
