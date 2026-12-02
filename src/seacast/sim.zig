//! A network of nodes on an in-memory carrier, for the tests of the whole
//! node: every node's writers are handed to the node they write to, every
//! node's host does the jobs it is given, and a seeded schedule loses,
//! repeats and holds up what is carried, closes and opens links, and has
//! peers that are no node send what no node would.
//!
//! Node `j` is peer id `j` at every node. A ghost is a peer id past the
//! nodes': it joined the type, reads nothing it is written and sends what
//! `hostile` makes up.
//!
//! The harder schedule (`Options.pairs` and what follows it) has ghosts
//! send chunks that pass, each filling two groups, and chunks of groups no
//! node publishes, in any number; hosts that never answer a ghost's job;
//! a node whose `advance` is given a budget of one; decodes answered
//! twice, under tokens of other jobs and after their group ended; a ghost
//! that is a second connection of another's node; and nodes that keep
//! their decode for later. And, each by an option of its own: copies that
//! name a root no host installed, or one a host installs later; a domain
//! that ends a group whose first proof a host has, with no room left to
//! clear it; a decode no host answers until it is cancelled, and hosts
//! slow to say their workers stopped; verdicts of level 3 under tokens
//! that are not good; and rebuilt chunks at each other's places. And
//! ghosts whose connections close and open again while the hosts are slow
//! to say their workers stopped; ghosts that answer what they are asked
//! with copies that name a root no host ever installs; a root a host
//! installs that commits another group than the copies that name it; and
//! hosts that say a root is installed before their catalog answers so.

const std = @import("std");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;

const bitmap = @import("bitmap.zig");
const FiniteBitmap = bitmap.FiniteBitmap;
const host_mod = @import("host.zig");
const message = @import("message.zig");
const rng_mod = @import("rng.zig");
const SplitMix64 = rng_mod.SplitMix64;
const support = @import("test_support.zig");
const types = @import("types.zig");
const DecodeToken = types.DecodeToken;
const Duration = types.Duration;
const GroupId = types.GroupId;
const JobToken = types.JobToken;
const NodeConfig = types.NodeConfig;
const PeerId = types.PeerId;
const Timestamp = types.Timestamp;
const ValidationResult = types.ValidationResult;

pub const World = support.LabWorld;
pub const Chunk = support.Chunk;
const Rpc = World.NodeType.Rpc;
const Entry = World.NodeType.Entry;

pub const max_nodes: usize = 8;
pub const max_ghosts: usize = 4;
pub const max_published: usize = 8;

/// The tag of a frame a ghost forged: its host's verdict is `reject`.
pub const forged_tag: u32 = 0xbad;

pub const Options = struct {
    nodes: usize = max_nodes,
    ghosts: usize = 2,
    n: u32 = 8,
    k: u32 = 4,
    round: Duration = types.millis(10),
    /// Of a hundred frames between nodes: those lost, and those delivered
    /// twice.
    loss_pct: u8 = 0,
    dup_pct: u8 = 0,
    /// Of a hundred writers in a round, those whose transport is busy.
    stall_pct: u8 = 0,
    /// Of a thousand rounds, those in which a link closes, to open again
    /// some rounds later.
    flap_permille: u16 = 0,
    /// Of a hundred rounds, those in which a ghost sends a frame.
    hostile_pct: u8 = 0,
    /// The most rounds a verdict and a decode take, and of a hundred
    /// verdicts those the host gives up on (`ignore`), and of a hundred
    /// results those it delivers twice.
    verify_rounds: u32 = 0,
    decode_rounds: u32 = 0,
    ignore_pct: u8 = 0,
    repeat_pct: u8 = 0,
    /// The groups of two that ghosts send chunks of whose proof passes:
    /// each fills its group and that group's twin (`LabCodec.twins_from`).
    pairs: u8 = 0,
    /// Of a hundred hostile frames, those that are a burst of forged
    /// chunks, each of a group of its own.
    flood_pct: u8 = 0,
    /// Of a hundred jobs for a ghost's chunk, those the host never
    /// answers.
    abandon_pct: u8 = 0,
    /// Of a hundred calls of `advance`, those given a budget of one.
    tiny_budget_pct: u8 = 0,
    /// A node whose every `advance` is given a budget of one.
    tiny_node: ?usize = null,
    /// Of a hundred decodes of a group no node published, those whose
    /// group the domain ends, at every node, before the result comes.
    end_first_pct: u8 = 0,
    /// The last ghost is a second connection of the first ghost's node.
    twin_ghost: bool = false,
    /// The last nodes, this many, keep their decode for later.
    later_nodes: usize = 0,
    /// Of a hundred passing chunks of a ghost's, those that name
    /// `late_root`. Not zero: a copy is decided by the root it names
    /// (`LabCodec.per_copy`), and of a thousand rounds a node's host
    /// installs `late_root` in `install_permille`.
    unknown_root_pct: u8 = 0,
    install_permille: u16 = 0,
    /// Of a hundred jobs for a chunk of a group no node published, those
    /// whose group the domain ends as the host takes the job, with the
    /// node's room to clear groups taken up first: once a node.
    end_race_pct: u8 = 0,
    /// Of a hundred decodes of a group no node published, those the host
    /// never answers: one at a time a node.
    decode_abandon_pct: u8 = 0,
    /// The most rounds a host takes to say a cancelled job's worker
    /// stopped.
    ack_rounds: u32 = 0,
    /// Of a hundred deliveries, those the host follows with verdicts of
    /// level 3 under tokens that are not good.
    stale_drop_pct: u8 = 0,
    /// Of a hundred decode results, those given first with two chunks at
    /// each other's places.
    misplace_pct: u8 = 0,
    /// Of a thousand rounds, those in which a ghost's connection to a
    /// node closes; it opens again once the node has cleared it.
    churn_permille: u16 = 0,
    /// Of a hundred asks written to a ghost, where a copy is decided by
    /// the root it names, those the ghost answers with a copy that names
    /// `never_root`.
    junk_answer_pct: u8 = 0,
};

/// The root a ghost's copies name that a host installs late or never.
pub const late_root: u8 = 0x77;
/// A root ghosts name that no host installs, and one a host installs that
/// commits none of the groups whose copies name it.
pub const never_root: u8 = 0x66;
pub const wrong_root: u8 = 0x55;

/// The first byte of the key of the groups ghosts send passing chunks of,
/// and of those they send once `Sim.overload` is set.
pub const pair_tag: u8 = 200;
pub const overload_tag: u8 = 224;

pub const Stats = struct {
    rounds: u64 = 0,
    frames: u64 = 0,
    lost: u64 = 0,
    repeated: u64 = 0,
    hostile: u64 = 0,
    flaps: u64 = 0,
    stale_results: u64 = 0,
    pair_chunks: u64 = 0,
    floods: u64 = 0,
    abandoned: u64 = 0,
    /// Jobs the node cancelled and the host acknowledged.
    cancelled: u64 = 0,
    tiny_advances: u64 = 0,
    ended_first: u64 = 0,
    /// Chunks that passed and were kept nowhere, the open groups being at
    /// their limit.
    full_refusals: u64 = 0,
    /// Chunks kept at both of the groups they fill.
    kept_twice: u64 = 0,
    /// Copies sent that named `late_root`, and those of them kept.
    late_named: u64 = 0,
    late_kept: u64 = 0,
    /// Groups ended as their first proof was taken, and of them those the
    /// node had no room to clear.
    end_races: u64 = 0,
    end_full: u64 = 0,
    decode_abandoned: u64 = 0,
    /// Cancelled jobs whose host was slow to say so.
    slow_acks: u64 = 0,
    acked_by_result: u64 = 0,
    /// Ghosts' connections closed, answers that named `never_root`, roots
    /// installed that commit another group, and roots said to be
    /// installed before the catalog answered so.
    churns: u64 = 0,
    junk_answers: u64 = 0,
    wrong_installs: u64 = 0,
    early_installs: u64 = 0,
    stale_drops: u64 = 0,
    misplaced: u64 = 0,
    /// Penalties given to a node, which ran the protocol, and to a ghost.
    penalties_real: u64 = 0,
    penalties_ghost: u64 = 0,
};

pub const Published = struct {
    group: GroupId,
    at: Timestamp,
    source: usize,
    done_at: [max_nodes]?Timestamp = @splat(null),
};

const Verifying = struct {
    job: JobToken,
    at: u64,
    verdict: ValidationResult,
    chunk: Chunk,
    /// The domain ended the job's group since the host took it.
    fenced: bool = false,
};

const Ack = struct {
    stopped: host_mod.Cancelled,
    at: u64,
};

const Decoding = struct {
    token: DecodeToken,
    at: u64,
};

pub fn config(peers: usize) NodeConfig {
    var made = support.smallConfig();
    made.capacities.max_peers = peers;
    made.capacities.max_pairs = peers * 32;
    made.capacities.max_kept_parks = peers * 4;
    made.capacities.max_wide_pairs = peers * 2;
    made.capacities.max_stored_chunks = 256;
    made.capacities.max_asks = 512;
    made.capacities.max_ask_peers = 512;
    // A node's share of the counts of what it is served covers a whole
    // group of the largest shape the simulations run, and its group's
    // count: 33 keys.
    made.capacities.max_seen_ids = @max(512, made.capacities.fillQuorum() * 40);
    made.capacities.max_sent = 256;
    made.capacities.max_queue_entries_per_peer = 64;
    made.capacities.max_owed_pairs = peers * 16;
    made.capacities.max_deliveries = 16;
    made.capacities.max_penalties = 64;
    return made;
}

pub const Sim = struct {
    options: Options,
    worlds: [max_nodes]World = undefined,
    made: usize = 0,
    rng: SplitMix64,
    now: Timestamp = 1_000_000_000,
    round_no: u64 = 0,
    up: [max_nodes][max_nodes]bool = @splat(@splat(false)),
    down_until: [max_nodes][max_nodes]u64 = @splat(@splat(0)),
    /// The buffers each node holds, as its host counts them.
    kept: [max_nodes]usize = @splat(0),
    verifying: [max_nodes][64]Verifying = undefined,
    verifying_len: [max_nodes]usize = @splat(0),
    decoding: [max_nodes][16]Decoding = undefined,
    decoding_len: [max_nodes]usize = @splat(0),
    published: [max_published]Published = undefined,
    published_len: usize = 0,
    quiet: bool = false,
    /// Ghosts send passing chunks of more groups than a node has open
    /// places for: no group is promised its object from now on.
    overload: bool = false,
    /// A decode's token each node's host answered, to answer again.
    answered: [max_nodes]?DecodeToken = @splat(null),
    /// A node's last `advance` left a pass of its own unfinished.
    more: [max_nodes]bool = @splat(false),
    acks: [max_nodes][256]Ack = undefined,
    acks_len: [max_nodes]usize = @splat(0),
    /// The decode each node's host never answers, until it is cancelled.
    abandoned_decode: [max_nodes]?DecodeToken = @splat(null),
    /// A delivery's token each node's host gave its verdict under.
    spent: [max_nodes]?types.DeliveryToken = @splat(null),
    late_installed: [max_nodes]bool = @splat(false),
    wrong_installed: [max_nodes]bool = @splat(false),
    /// A node's host said `late_root` was installed before its catalog
    /// answered so, and has still to say the groups it commits.
    early: [max_nodes]bool = @splat(false),
    raced: [max_nodes]bool = @splat(false),
    stats: Stats = .{},

    pub fn init(self: *Sim, allocator: Allocator, options: Options, seed: u64) !void {
        assert(options.nodes >= 2 and options.nodes <= max_nodes and options.ghosts <= max_ghosts);
        self.* = .{ .options = options, .rng = .init(seed) };
        errdefer self.deinit(allocator);
        var made = config(options.nodes + options.ghosts);
        for (self.worlds[0..options.nodes], 0..) |*w, i| {
            made.seed = seed +% i;
            made.hash_seed = (seed *% 0x9e37_79b9_7f4a_7c15 +% i) | 1;
            w.* = try World.init(allocator, made);
            self.made += 1;
            w.codec.n = options.n;
            w.codec.k = options.k;
            w.codec.proof = .pending;
            w.policy.nodes = options.nodes + options.ghosts;
            if (options.pairs > 0) w.codec.twins_from = pair_tag;
            if (options.unknown_root_pct > 0) {
                w.codec.per_copy = true;
                w.codec.roots[0] = @splat(0);
            }
            if (options.twin_ghost and options.ghosts >= 2) {
                w.policy.alias = .{ options.nodes + options.ghosts - 1, options.nodes };
            }
            if (i + options.later_nodes >= options.nodes) w.policy.later = types.millis(500);
            w.now = self.now;
            w.node.start(self.now);
        }
    }

    pub fn deinit(self: *Sim, allocator: Allocator) void {
        for (self.worlds[0..self.made]) |*w| w.deinit(allocator);
        self.made = 0;
    }

    fn nodes(self: *Sim) []World {
        return self.worlds[0..self.options.nodes];
    }

    fn chance(self: *Sim, pct: u64, of: u64) bool {
        return pct > 0 and rng_mod.below(&self.rng, of) < pct;
    }

    /// Every node connects to every other and to the ghosts, and the JOINs
    /// cross.
    pub fn linkUp(self: *Sim) !void {
        const count = self.options.nodes;
        for (self.nodes(), 0..) |*w, i| {
            for (0..count) |j| {
                if (i == j) continue;
                _ = try w.node.connectPeer(j, true, self.now, w.catalog());
                self.up[i][j] = true;
            }
            for (0..self.options.ghosts) |g| try w.link(count + g);
        }
        for (0..8) |_| try self.round();
        for (self.nodes(), 0..) |*w, i| {
            for (0..count) |j| {
                if (i != j and !w.node.isLinked(j, support.object_type)) return error.NotLinked;
            }
        }
    }

    pub fn publish(self: *Sim, source: usize, tag: u8) !GroupId {
        const g = support.group(tag);
        var shards: [64]Chunk = undefined;
        const count = self.options.n;
        for (shards[0..count], 0..) |*shard, index| shard.* = support.labChunk(g, @intCast(index), 0);
        const w = &self.worlds[source];
        try w.node.publish(g, .{ .n = count, .k = self.options.k }, shards[0..count], self.now, w.catalog());
        self.kept[source] += count;
        self.published[self.published_len] = .{ .group = g, .at = self.now, .source = source };
        self.published[self.published_len].done_at[source] = self.now;
        self.published_len += 1;
        return g;
    }

    /// Whether every node has the object of every group published.
    pub fn allDelivered(self: *const Sim) bool {
        for (self.published[0..self.published_len]) |*entry| {
            for (entry.done_at[0..self.options.nodes]) |done| {
                if (done == null) return false;
            }
        }
        return true;
    }

    /// The longest any node took for any group, or null if one has not
    /// its object.
    pub fn slowest(self: *const Sim) ?Duration {
        var longest: Duration = 0;
        for (self.published[0..self.published_len]) |*entry| {
            for (entry.done_at[0..self.options.nodes]) |done| {
                longest = @max(longest, (done orelse return null) - entry.at);
            }
        }
        return longest;
    }

    fn deliver(self: *Sim, to: usize, from: PeerId, rpc: *const Rpc) void {
        const w = &self.worlds[to];
        const result = w.node.onFrame(w.node.slots.stamp(from), rpc, self.now, w.catalog());
        if (result.chunk_kept) self.kept[to] += 1;
    }

    /// A ghost answers the asks written to it with copies that name a
    /// root no host installs. Such a copy is no answer where the domain
    /// has told of its group: the promise it would close stays open.
    fn junkAnswers(self: *Sim, at: usize, ghost: PeerId, entry: *const Entry) void {
        const w = &self.worlds[at];
        if (!w.codec.per_copy or self.silent(ghost)) return;
        for (entry.wants.constSlice()) |*want| {
            if (!want.track_promise or want.probe or want.sample) continue;
            if (!self.chance(self.options.junk_answer_pct, 100)) continue;
            var asked = want.bits.iterator();
            while (asked.next()) |index| {
                const ask: types.Ask = .init(want.group, index);
                const told = if (w.node.groups.get(&want.group)) |record| record.authentic else false;
                const open = w.node.promises.contains(ask, ghost);
                var rpc: Rpc = .{};
                rpc.chunk = support.labChunk(want.group, index, never_root);
                self.deliver(at, ghost, &rpc);
                assert(!(told and open) or w.node.promises.contains(ask, ghost));
                assert(!told or !w.node.tiedToRoot(ghost, ask));
                self.stats.junk_answers += 1;
            }
        }
    }

    fn carry(self: *Sim, from: usize, peer: PeerId, entry: *const Entry) void {
        self.stats.frames += 1;
        if (peer >= self.options.nodes) return self.junkAnswers(from, peer, entry);
        const to: usize = @intCast(peer);
        if (!self.up[from][to]) return;
        if (self.chance(self.options.loss_pct, 100)) {
            self.stats.lost += 1;
            return;
        }
        var rpc = entry.intoRpc();
        for (rpc.wants.slice()) |*want| {
            want.track_promise = false;
            want.sample = false;
        }
        self.deliver(to, from, &rpc);
        if (self.chance(self.options.dup_pct, 100)) {
            self.stats.repeated += 1;
            self.deliver(to, from, &rpc);
        }
    }

    /// A ghost that never reads what it is written, while the schedule
    /// runs: the upper half of them.
    fn silent(self: *const Sim, peer: PeerId) bool {
        return !self.quiet and peer >= self.options.nodes + (self.options.ghosts + 1) / 2;
    }

    fn pump(self: *Sim, at: usize) void {
        const w = &self.worlds[at];
        const peers = self.options.nodes + self.options.ghosts;
        for (0..peers) |peer| {
            if (peer == at) continue;
            w.node.setWriting(w.node.slots.stamp(peer), self.silent(peer) or self.chance(self.options.stall_pct, 100));
        }
        for (0..256) |_| {
            const handle = w.node.nextWritablePeer() orelse break;
            switch (w.node.nextToSend(handle, self.now, w.catalog())) {
                .send => |entry| self.carry(at, handle.peerId(), &entry),
                .again, .wait, .empty => {},
            }
        }
    }

    /// The places of `chunk` in groups that have not ended or failed, and
    /// of them those that hold a chunk.
    fn placesHeld(self: *Sim, at: usize, chunk: *const Chunk) [2]usize {
        const w = &self.worlds[at];
        const places = w.codec.project(chunk);
        var live: usize = 0;
        var held: usize = 0;
        for (places.constSlice()) |place| {
            if (w.node.ended(&place[0]) or w.node.dropped(&place[0])) continue;
            live += 1;
            held += @intFromBool(w.node.accepted(&place[0], place[1]));
        }
        return .{ live, held };
    }

    fn verdict(self: *Sim, at: usize, job: JobToken, result: ValidationResult, chunk: *const Chunk, fenced: bool) void {
        const w = &self.worlds[at];
        const before = self.placesHeld(at, chunk);
        const full = w.node.groups.openCount() == w.node.groups.max_groups;
        const did = w.node.onValidated(job, result, self.now, w.catalog());
        const after = self.placesHeld(at, chunk);
        // A chunk is kept at every place it fills or at none (rule R7).
        assert(after[1] == before[1] or after[1] == after[0]);
        if (result != .accept) assert(after[1] == before[1]);
        switch (did) {
            .kept => {
                assert(result == .accept and after[0] > 0 and after[1] == after[0]);
                // No copy is kept under a root its host did not install,
                // nor under a place the domain withdrew.
                assert(w.codec.check(chunk) == .accept and !fenced);
                if (after[0] == 2) self.stats.kept_twice += 1;
                if (chunk.memo[0] == late_root) self.stats.late_kept += 1;
            },
            .returned => {
                self.kept[at] -= 1;
                if (result == .accept and full and after[0] > 0 and after[1] == 0) self.stats.full_refusals += 1;
            },
            // The node cancelled the job and its notice waits.
            .stale => assert(fenced),
        }
        if (self.chance(self.options.repeat_pct, 100)) {
            const again = w.node.onValidated(job, .accept, self.now, w.catalog());
            assert(again == .stale);
            self.stats.stale_results += 1;
        }
    }

    /// Whether the result was taken: not while the node has no room for
    /// it.
    fn isPublished(self: *const Sim, group: *const GroupId) bool {
        for (self.published[0..self.published_len]) |*entry| {
            if (entry.group.eql(group)) return true;
        }
        return false;
    }

    /// A result under a token that names no decode the host has: nothing
    /// of it is taken (rule R5).
    fn staleDecode(self: *Sim, at: usize, token: DecodeToken, object: support.TestBuffer, rebuilt: []const Chunk) void {
        const w = &self.worlds[at];
        const kept = w.node.buffers_kept;
        const result = w.node.onDecoded(token, object, rebuilt, self.now, w.catalog()) catch unreachable;
        assert(!result.taken and !result.object and result.chunks.isEmpty());
        assert(w.node.buffers_kept == kept);
        self.stats.stale_results += 1;
    }

    fn decoded(self: *Sim, at: usize, token: DecodeToken) bool {
        const w = &self.worlds[at];
        var rebuilt: [64]Chunk = undefined;
        const count = self.options.n;
        for (rebuilt[0..count], 0..) |*made, index| made.* = support.labChunk(token.group, @intCast(index), 0);
        const object: support.TestBuffer = .{ .tag = 0xaa, .size = 16 };
        if (!self.isPublished(&token.group) and self.chance(self.options.end_first_pct, 100)) {
            // At every node: a claimant alone in having ended a group it
            // claimed would fail its neighbours' probes.
            for (self.nodes()) |*other| other.node.endGroup(token.group, self.now) catch {};
            self.more = @splat(true);
            self.stats.ended_first += 1;
        }
        if (self.options.end_first_pct > 0) {
            // Out of order: the result of a job answered before, and
            // results under tokens the node gave to no job.
            if (self.answered[at]) |old| {
                if (self.chance(30, 100)) self.staleDecode(at, old, object, rebuilt[0..count]);
            }
            var other = token;
            switch (rng_mod.below(&self.rng, 8)) {
                0 => other.job +%= 1,
                1 => other.generation +%= 1,
                2 => other.node +%= 1,
                else => {},
            }
            if (!std.meta.eql(other, token)) self.staleDecode(at, other, object, rebuilt[0..count]);
        }
        if (count >= 2 and self.chance(self.options.misplace_pct, 100)) {
            const kept = w.node.buffers_kept;
            std.mem.swap(Chunk, &rebuilt[0], &rebuilt[1]);
            if (w.node.onDecoded(token, object, rebuilt[0..count], self.now, w.catalog())) |wrong| {
                assert(!wrong.taken and !wrong.object and wrong.chunks.isEmpty());
            } else |err| {
                if (err == error.Malformed) self.stats.misplaced += 1;
            }
            std.mem.swap(Chunk, &rebuilt[0], &rebuilt[1]);
            assert(w.node.buffers_kept == kept);
        }
        const over = w.node.ended(&token.group);
        const result = w.node.onDecoded(token, object, rebuilt[0..count], self.now, w.catalog()) catch return false;
        assert(!over or !result.taken);
        self.answered[at] = token;
        if (result.taken) {
            self.kept[at] += result.chunks.popcount() + @intFromBool(result.object);
            assert(result.object);
        }
        if (self.chance(self.options.repeat_pct, 100)) {
            const again = w.node.onDecoded(token, object, rebuilt[0..count], self.now, w.catalog()) catch unreachable;
            assert(!again.taken and !again.object and again.chunks.isEmpty());
            self.stats.stale_results += 1;
        }
        return true;
    }

    /// A result for a job the node cancelled changes nothing and moves no
    /// buffer.
    fn lateResult(self: *Sim, at: usize, stopped: host_mod.Cancelled) void {
        const w = &self.worlds[at];
        switch (stopped) {
            .verify => |token| assert(w.node.onValidated(token, .accept, self.now, w.catalog()) == .stale),
            .decode => |token| {
                var rebuilt: [64]Chunk = undefined;
                const count = self.options.n;
                for (rebuilt[0..count], 0..) |*made, index| made.* = support.labChunk(token.group, @intCast(index), 0);
                self.staleDecode(at, token, .{ .tag = 0xaa, .size = 16 }, rebuilt[0..count]);
            },
        }
    }

    /// The worker of a job the node cancelled has stopped: the host says
    /// so, or gives the job's result, which says as much; whichever comes
    /// second changes nothing.
    fn acknowledge(self: *Sim, at: usize, stopped: host_mod.Cancelled) void {
        const w = &self.worlds[at];
        const before = w.node.cancelsOutstanding();
        if (self.chance(50, 100)) {
            self.lateResult(at, stopped);
            assert(!w.node.onCancelled(stopped));
            self.stats.acked_by_result += 1;
        } else {
            assert(w.node.onCancelled(stopped));
            self.lateResult(at, stopped);
        }
        assert(w.node.cancelsOutstanding() + 1 == before);
        assert(!w.node.onCancelled(stopped));
        self.stats.cancelled += 1;
    }

    /// The jobs the node awaits no more: the worker of each stops, at once
    /// or some rounds on, or never ran, and nothing more is answered for
    /// it.
    fn cancelled(self: *Sim, at: usize) void {
        const w = &self.worlds[at];
        const held_acks = &self.acks[at];
        var i: usize = 0;
        while (i < self.acks_len[at]) {
            if (held_acks[i].at > self.round_no) {
                i += 1;
                continue;
            }
            const due = held_acks[i];
            self.acks_len[at] -= 1;
            held_acks[i] = held_acks[self.acks_len[at]];
            self.acknowledge(at, due.stopped);
        }
        const bound = w.node.verify_jobs.len + w.node.decode_out.capacity();
        for (0..bound) |_| {
            const stopped = w.node.popCancelled() orelse break;
            switch (stopped) {
                .verify => |token| {
                    const waiting = &self.verifying[at];
                    for (waiting[0..self.verifying_len[at]], 0..) |*held, at_held| {
                        if (!std.meta.eql(held.job, token)) continue;
                        self.verifying_len[at] -= 1;
                        waiting[at_held] = waiting[self.verifying_len[at]];
                        break;
                    }
                },
                .decode => |token| {
                    const jobs = &self.decoding[at];
                    for (jobs[0..self.decoding_len[at]], 0..) |*held, at_held| {
                        if (!std.meta.eql(held.token, token)) continue;
                        self.decoding_len[at] -= 1;
                        jobs[at_held] = jobs[self.decoding_len[at]];
                        break;
                    }
                    if (self.abandoned_decode[at]) |left| {
                        if (std.meta.eql(left, token)) self.abandoned_decode[at] = null;
                    }
                },
            }
            const delay = rng_mod.below(&self.rng, @as(u64, self.options.ack_rounds) + 1);
            if (delay == 0 or self.acks_len[at] == held_acks.len) {
                self.acknowledge(at, stopped);
                continue;
            }
            held_acks[self.acks_len[at]] = .{ .stopped = stopped, .at = self.round_no + delay };
            self.acks_len[at] += 1;
            self.stats.slow_acks += 1;
        }
    }

    /// The domain ends `token`'s group at a node whose host has just taken
    /// a job of it, the node's room to clear groups being taken up first:
    /// the group's place is given up there and then, room or none.
    fn endRace(self: *Sim, at: usize, token: *const types.GroupToken) void {
        const w = &self.worlds[at];
        for (0..64) |_| {
            var key: types.Bytes32 = @splat(0xf2);
            std.mem.writeInt(u64, key[8..16], self.rng.nextU64(), .little);
            const junk: GroupId = .init(support.object_type, key, 0);
            if (!w.node.canRetire(&junk)) break;
            w.node.endGroup(junk, self.now) catch unreachable;
        }
        // With no room to clear it the group ends in place, or its end
        // waits in the node's line: the fence does not wait.
        self.stats.end_full += @intFromBool(!w.node.canRetire(&token.group));
        w.node.endGroup(token.group, self.now) catch {};
        assert(!w.node.tokenLive(token));
        self.raced[at] = true;
        self.more[at] = true;
        self.stats.end_races += 1;
    }

    /// Verdicts of level 3 that are not good: under a token of another
    /// node, of another record, one a verdict was given under before, and,
    /// of a group no node published, the delivery's own a second time.
    fn staleDrops(self: *Sim, at: usize, token: types.DeliveryToken) void {
        const w = &self.worlds[at];
        var other = token;
        other.node +%= 1;
        assert(!w.node.dropDelivered(other, self.now));
        other = token;
        other.generation +%= 1;
        assert(!w.node.dropDelivered(other, self.now));
        if (self.spent[at]) |old| assert(!w.node.dropDelivered(old, self.now));
        if (!self.isPublished(&token.group)) {
            const dropped = w.node.dropDelivered(token, self.now);
            assert(!dropped or w.node.dropped(&token.group));
            assert(!w.node.dropDelivered(token, self.now));
            self.spent[at] = token;
        }
        self.stats.stale_drops += 1;
    }

    /// A node's host installs `late_root`: the copies that waited for it
    /// are taken up.
    /// Half the hosts say so before their catalog answers for the root:
    /// the copies wait on, and are taken up when the host says the groups
    /// the root commits, a round later. And a node's host installs
    /// `wrong_root`, which commits none of the groups whose copies name
    /// it: they are refused, and their senders become no announcers.
    fn install(self: *Sim, at: usize) void {
        const w = &self.worlds[at];
        if (self.options.hostile_pct == 0) return;
        if (self.early[at]) {
            var groups: [64]GroupId = undefined;
            const count = 2 * @as(usize, self.options.pairs);
            for (groups[0..count], 0..) |*group, tag| group.* = support.group(@intCast(pair_tag + tag));
            w.node.onGroupsAuthenticated(groups[0..count], self.now, w.catalog()) catch return;
            self.early[at] = false;
            self.more[at] = true;
        }
        if (!self.wrong_installed[at] and self.chance(self.options.install_permille, 1000)) {
            w.codec.refused = @splat(wrong_root);
            if (w.node.onAuthorityInstalled(@splat(wrong_root), self.now, w.catalog())) |_| {
                self.wrong_installed[at] = true;
                self.more[at] = true;
                self.stats.wrong_installs += 1;
            } else |_| w.codec.refused = null;
        }
        if (self.late_installed[at]) return;
        if (!self.chance(self.options.install_permille, 1000)) return;
        const early = self.chance(50, 100);
        if (!early) w.codec.roots[1] = @splat(late_root);
        w.node.onAuthorityInstalled(@splat(late_root), self.now, w.catalog()) catch {
            w.codec.roots[1] = null;
            return;
        };
        w.codec.roots[1] = @splat(late_root);
        self.early[at] = early;
        self.stats.early_installs += @intFromBool(early);
        self.late_installed[at] = true;
        self.more[at] = true;
    }

    /// A ghost's connection to a node closes, with whatever of its the
    /// node's host is verifying, and opens again as soon as the node has
    /// cleared it: connecting again gives its node nothing back that a
    /// job the host has not let go of still holds.
    fn churn(self: *Sim) void {
        const count = self.options.nodes;
        if (self.options.ghosts == 0 or self.options.churn_permille == 0) return;
        // While the ghosts send: none closes once the schedule's faults
        // have stopped.
        if (self.options.hostile_pct > 0 and self.chance(self.options.churn_permille, 1000)) {
            const at: usize = @intCast(rng_mod.below(&self.rng, count));
            const ghost: PeerId = count + rng_mod.below(&self.rng, self.options.ghosts);
            const w = &self.worlds[at];
            if (w.node.slots.contains(ghost)) {
                w.node.disconnectPeer(w.node.slots.stamp(ghost), self.now);
                self.more[at] = true;
                self.stats.churns += 1;
            }
        }
        for (self.nodes()) |*w| {
            for (0..self.options.ghosts) |g| {
                const ghost: PeerId = count + g;
                if (w.node.slots.contains(ghost) or !w.node.peerFree(ghost)) continue;
                w.link(ghost) catch unreachable;
            }
        }
    }

    fn host(self: *Sim, at: usize) void {
        const w = &self.worlds[at];
        self.cancelled(at);
        const waiting = &self.verifying[at];
        for (0..256) |_| {
            const len = &self.verifying_len[at];
            if (len.* == waiting.len) break;
            const job = switch (w.node.popUnverified()) {
                .job => |job| job,
                .again => continue,
                .empty => break,
            };
            // No copy is put to its proof under a root not installed.
            assert(w.codec.check(&job.chunk) == .accept);
            const forged = job.chunk.frame.tag == forged_tag;
            var fenced = false;
            if (!self.raced[at] and !self.isPublished(&job.token.group) and
                self.chance(self.options.end_race_pct, 100))
            {
                self.endRace(at, &job.token);
                fenced = true;
            }
            const result: ValidationResult = if (forged)
                .reject
            else if (self.chance(self.options.ignore_pct, 100))
                .ignore
            else
                .accept;
            const delay = rng_mod.below(&self.rng, @as(u64, self.options.verify_rounds) + 1);
            if (job.peer.peerId() >= self.options.nodes and self.chance(self.options.abandon_pct, 100)) {
                self.stats.abandoned += 1;
                continue;
            }
            waiting[len.*] = .{
                .job = job.job,
                .at = self.round_no + delay,
                .verdict = result,
                .chunk = job.chunk,
                .fenced = fenced,
            };
            len.* += 1;
        }
        var i: usize = 0;
        while (i < self.verifying_len[at]) {
            if (waiting[i].at > self.round_no) {
                i += 1;
                continue;
            }
            const due = waiting[i];
            self.verifying_len[at] -= 1;
            waiting[i] = waiting[self.verifying_len[at]];
            self.verdict(at, due.job, due.verdict, &due.chunk, due.fenced);
        }

        const jobs = &self.decoding[at];
        for (0..64) |_| {
            const len = &self.decoding_len[at];
            if (len.* == jobs.len) break;
            const job = w.node.popDecodeJob(&w.inputs) orelse break;
            if (self.abandoned_decode[at] == null and !self.isPublished(&job.token.group) and
                self.chance(self.options.decode_abandon_pct, 100))
            {
                self.abandoned_decode[at] = job.token;
                self.stats.decode_abandoned += 1;
                continue;
            }
            const delay = rng_mod.below(&self.rng, @as(u64, self.options.decode_rounds) + 1);
            jobs[len.*] = .{ .token = job.token, .at = self.round_no + delay };
            len.* += 1;
        }
        i = 0;
        while (i < self.decoding_len[at]) {
            if (jobs[i].at > self.round_no or !self.decoded(at, jobs[i].token)) {
                i += 1;
                continue;
            }
            self.decoding_len[at] -= 1;
            jobs[i] = jobs[self.decoding_len[at]];
        }

        while (w.node.popDelivery()) |delivery| {
            self.kept[at] -= 1;
            for (self.published[0..self.published_len]) |*entry| {
                if (entry.group.eql(&delivery.token.group) and entry.done_at[at] == null) entry.done_at[at] = self.now;
            }
            if (self.chance(self.options.stale_drop_pct, 100)) self.staleDrops(at, delivery.token);
        }
        // A node that keeps its decode for later has done its part once
        // it holds what it would decode from.
        if (w.policy.later != null) {
            for (self.published[0..self.published_len]) |*entry| {
                if (entry.done_at[at] != null) continue;
                if (w.node.groupState(&entry.group) == .complete) entry.done_at[at] = self.now;
            }
        }
        while (w.node.popRelease()) |_| self.kept[at] -= 1;
        while (w.node.popPenalty()) |penalty| {
            if (penalty.peer.peerId() < self.options.nodes) {
                self.stats.penalties_real += 1;
            } else self.stats.penalties_ghost += 1;
        }
        self.stats.penalties_ghost += w.node.penalties_dropped;
        w.node.penalties_dropped = 0;
        while (w.node.popUnreachable()) |_| {}
    }

    /// The host's loop: `advance` when it is due, and again while it says
    /// that a pass of its own goes on.
    fn tick(self: *Sim, at: usize) void {
        const w = &self.worlds[at];
        const budgets = [_]u32{ 3, 64, 512 };
        const always_tiny = if (self.options.tiny_node) |tiny| tiny == at else false;
        const calls: usize = if (always_tiny) 512 else 16;
        for (0..calls) |_| {
            const due = if (w.node.nextDeadline()) |next| next <= self.now else false;
            if (!due and !self.more[at]) break;
            var budget = budgets[@intCast(rng_mod.below(&self.rng, budgets.len))];
            if (always_tiny or self.chance(self.options.tiny_budget_pct, 100)) {
                budget = 1;
                self.stats.tiny_advances += 1;
            }
            const did = w.node.advance(self.now, budget, w.catalog());
            self.more[at] = did.reclaiming or did.upkeep;
        }
    }

    fn flap(self: *Sim) void {
        const count = self.options.nodes;
        if (self.chance(self.options.flap_permille, 1000)) {
            const a: usize = @intCast(rng_mod.below(&self.rng, count));
            const b: usize = @intCast(rng_mod.below(&self.rng, count));
            if (a != b and self.up[a][b] and self.up[b][a]) {
                self.worlds[a].node.disconnectPeer(self.worlds[a].node.slots.stamp(b), self.now);
                self.worlds[b].node.disconnectPeer(self.worlds[b].node.slots.stamp(a), self.now);
                self.up[a][b] = false;
                self.up[b][a] = false;
                const until = self.round_no + 5 + rng_mod.below(&self.rng, 40);
                self.down_until[a][b] = until;
                self.down_until[b][a] = until;
                self.more[a] = true;
                self.more[b] = true;
                self.stats.flaps += 1;
            }
        }
        for (0..count) |a| {
            for (a + 1..count) |b| {
                if (self.up[a][b] or self.down_until[a][b] > self.round_no) continue;
                const wa = &self.worlds[a];
                const wb = &self.worlds[b];
                if (!wa.node.peerFree(b) or !wb.node.peerFree(a)) continue;
                _ = wa.node.connectPeer(b, true, self.now, wa.catalog()) catch unreachable;
                _ = wb.node.connectPeer(a, true, self.now, wb.catalog()) catch unreachable;
                self.up[a][b] = true;
                self.up[b][a] = true;
            }
        }
    }

    fn someGroup(self: *Sim) GroupId {
        if (self.published_len > 0 and self.chance(60, 100)) {
            return self.published[@intCast(rng_mod.below(&self.rng, self.published_len))].group;
        }
        return support.group(@intCast(@as(u64, pair_tag) + rng_mod.below(&self.rng, 50)));
    }

    fn someBits(self: *Sim) FiniteBitmap {
        var bits: FiniteBitmap = .empty;
        const words = 1 + rng_mod.below(&self.rng, bitmap.bitmap_words);
        for (bits.words[0..@intCast(words)]) |*word| word.* = self.rng.nextU64() & self.rng.nextU64();
        return bits;
    }

    /// A burst of forged chunks from one ghost, each of a group of its
    /// own that no node has heard of: each asks for a place among the
    /// groups whose first proof is awaited.
    fn flood(self: *Sim, to: usize, ghost: PeerId) void {
        for (0..6) |_| {
            var key: types.Bytes32 = undefined;
            for (&key) |*byte| byte.* = @truncate(self.rng.nextU64());
            key[0] = 0xf1;
            var chunk = support.labChunk(.init(support.object_type, key, 0), @intCast(rng_mod.below(&self.rng, self.options.n)), 0);
            chunk.frame.tag = forged_tag;
            var rpc: Rpc = .{};
            rpc.chunk = chunk;
            self.stats.hostile += 1;
            self.deliver(to, ghost, &rpc);
        }
        self.stats.floods += 1;
    }

    /// A chunk from a ghost whose proof passes, of a group of two: it
    /// fills its group and the group's twin. With `overload`, of any of
    /// more groups than a node has open places for.
    fn passing(self: *Sim, to: usize, ghost: PeerId) void {
        var tag: u8 = pair_tag + 2 * @as(u8, @intCast(rng_mod.below(&self.rng, self.options.pairs)));
        if (self.overload) tag = overload_tag + @as(u8, @intCast(rng_mod.below(&self.rng, 30)));
        assert(tag < overload_tag or self.overload);
        var rpc: Rpc = .{};
        const named_late = self.chance(self.options.unknown_root_pct, 100);
        const roots = [_]u8{ late_root, late_root, never_root, wrong_root };
        const root: u8 = if (named_late) roots[@intCast(rng_mod.below(&self.rng, roots.len))] else 0;
        self.stats.late_named += @intFromBool(named_late);
        rpc.chunk = support.labChunk(support.group(tag), @intCast(rng_mod.below(&self.rng, self.options.n)), root);
        self.stats.hostile += 1;
        self.stats.pair_chunks += 1;
        self.deliver(to, ghost, &rpc);
    }

    /// A frame no node would send, from a ghost to a node.
    fn hostile(self: *Sim) void {
        if (self.options.ghosts == 0 or !self.chance(self.options.hostile_pct, 100)) return;
        const to: usize = @intCast(rng_mod.below(&self.rng, self.options.nodes));
        const ghost: PeerId = self.options.nodes + rng_mod.below(&self.rng, self.options.ghosts);
        const g = self.someGroup();
        var rpc: Rpc = .{};
        if (self.chance(self.options.flood_pct, 100)) return self.flood(to, ghost);
        if (self.options.pairs > 0 and self.chance(30, 100)) return self.passing(to, ghost);
        switch (rng_mod.below(&self.rng, 12)) {
            0 => rpc.haves.push(.initOffer(g, self.someBits())) catch unreachable,
            1 => rpc.haves.push(.initHolding(g, self.someBits(), true, self.chance(50, 100))) catch unreachable,
            2 => rpc.haves.push(.initHolding(g, .empty, true, true)) catch unreachable,
            3 => {
                var want: message.Want = .initStanding(g, self.someBits());
                want.hops = 255;
                rpc.wants.push(want) catch unreachable;
            },
            4 => {
                rpc.wants.push(.initProbe(g, self.someBits())) catch unreachable;
                rpc.wants.push(.initDirect(g, self.someBits())) catch unreachable;
            },
            5 => for (0..8) |_| {
                rpc.grafts.push(.{
                    .family = @intCast(rng_mod.below(&self.rng, 3) * rng_mod.below(&self.rng, 400)),
                    .colour = @intCast(rng_mod.below(&self.rng, 3)),
                    .direction = if (self.chance(50, 100)) .both else .in,
                    .answer = self.chance(20, 100),
                }) catch unreachable;
            },
            6 => rpc.prunes.push(.{ .family = @intCast(rng_mod.below(&self.rng, 2)), .direction = .both }) catch unreachable,
            7 => {
                // A chunk of a real place, forged: its proof fails.
                var chunk = support.labChunk(g, @intCast(rng_mod.below(&self.rng, self.options.n)), 0xee);
                chunk.frame.tag = forged_tag;
                rpc.chunk = chunk;
            },
            8 => rpc.chunk = support.labChunk(g, self.options.n + @as(u32, @intCast(rng_mod.below(&self.rng, 1 << 20))), 0),
            9 => {
                var other = g;
                other.type_id = 7;
                rpc.chunk = support.labChunk(other, 0, 0);
                rpc.haves.push(.initOffer(other, self.someBits())) catch unreachable;
                rpc.wants.push(.initDirect(other, self.someBits())) catch unreachable;
            },
            10 => {
                rpc.joins.push(.{ .object_type = 7 }) catch unreachable;
                rpc.joins.push(.{ .colours = 9 }) catch unreachable;
            },
            else => {
                // Everything at once, of several groups.
                for (0..4) |_| {
                    const other = self.someGroup();
                    rpc.haves.push(.initOffer(other, self.someBits())) catch unreachable;
                    rpc.haves.push(.initHolding(other, self.someBits(), self.chance(50, 100), false)) catch unreachable;
                    rpc.wants.push(.initStanding(other, self.someBits())) catch unreachable;
                }
            },
        }
        self.stats.hostile += 1;
        self.deliver(to, ghost, &rpc);
    }

    /// Every buffer a node says it holds is one its host gave it and has
    /// not had back, and every table that holds one agrees.
    pub fn check(self: *Sim) !void {
        for (self.nodes(), 0..) |*w, at| {
            w.node.auditBuffers();
            w.node.accounts.assertSound();
            if (self.kept[at] != w.node.buffers_kept) return error.BufferCount;
            // A place among the groups whose first proof is awaited is
            // kept, and charged, for no group without a job.
            var places = w.node.provisional.iterator();
            while (places.next()) |entry| {
                if (entry.value.jobs == 0) return error.PlaceWithoutJob;
            }
        }
        if (self.stats.penalties_real != 0) return error.HonestNodePenalised;
    }

    pub fn round(self: *Sim) !void {
        self.now += self.options.round;
        self.round_no += 1;
        self.stats.rounds += 1;
        const count = self.options.nodes;
        var order: [max_nodes]usize = undefined;
        for (order[0..count], 0..) |*at, i| at.* = i;
        rng_mod.shuffle(&self.rng, usize, order[0..count]);
        for (self.nodes()) |*w| w.now = self.now;
        self.flap();
        self.churn();
        self.hostile();
        for (order[0..count]) |at| self.install(at);
        for (order[0..count]) |at| self.pump(at);
        for (order[0..count]) |at| self.host(at);
        for (order[0..count]) |at| self.tick(at);
        try self.check();
    }

    /// The schedule's faults stop, the links open again, every ghost
    /// reads, and the rounds run until what waited is written and done;
    /// then the window's timeouts run out. Every node's window is then
    /// empty.
    pub fn quiesce(self: *Sim) !void {
        self.options.loss_pct = 0;
        self.options.dup_pct = 0;
        self.options.stall_pct = 0;
        self.options.flap_permille = 0;
        self.options.hostile_pct = 0;
        self.quiet = true;
        for (0..24) |_| try self.round();
        self.now += self.worlds[0].node.config.window_timeout;
        for (0..4) |_| try self.round();
        for (self.nodes()) |*w| {
            if (w.node.sends.in_flight != 0) return error.WindowNotEmpty;
            for (w.node.sends.in_flight_of) |bytes| {
                if (bytes != 0) return error.WindowNotEmpty;
            }
            if (!w.node.sends.sent.isEmpty()) return error.WindowNotEmpty;
        }
        try self.checkWakeups();
    }

    /// No live offer is left without a wakeup: of every group a node has
    /// a record of, alive, its pull open and its gate too, each index it
    /// lacks and wants that a connected peer offers, not tied to a chunk
    /// that waits, has a timer of its own armed, or its group has its one
    /// timer armed, a walk under way or due, or the mark that no table had
    /// room for it. Holds between any two calls into the node.
    pub fn checkWakeups(self: *Sim) !void {
        const D = World.NodeType.D;
        for (self.nodes()) |*w| {
            const node = &w.node;
            const catalog = w.catalog();
            var records = node.groups.iterator();
            while (records.next()) |entry| {
                const group = entry.key.*;
                const record = entry.value;
                if (node.ended(&group) or (record.stop_pull orelse false)) continue;
                if (!D.authenticable(catalog, &group)) continue;
                if (record.asks_timer) |timer| {
                    if (node.timers.isArmed(timer)) continue;
                }
                if (record.asks_held or record.asks_next != null) continue;
                if (node.held_groups.contains(group) or node.authing.containsKey(.{ .group = group })) continue;
                const interest = node.groups.bits(&group, .interest) orelse D.ownInterest(catalog, &group);
                const open = node.ledger(&group).toBitmap().bitAnd(&interest).finite() orelse continue;
                var indices = open.iterator();
                while (indices.next()) |index| {
                    const ask: types.Ask = .init(group, index);
                    if (node.retry_armed.containsKey(ask) or node.last_resort_armed.containsKey(ask)) continue;
                    if (node.held_back.containsKey(.{ group, index })) continue;
                    var free = false;
                    for (0..node.slots.capacity()) |q| {
                        if (!node.slots.contains(q) or node.tiedToRoot(q, ask)) continue;
                        const offered = node.pairs.offered(.{ q, group }) orelse continue;
                        free = free or offered.has(index);
                    }
                    if (free) return error.OfferWithoutWakeup;
                }
            }
        }
    }

    fn endGhostGroups(self: *Sim) void {
        for (self.nodes(), 0..) |*w, at| {
            var ending: [64]GroupId = undefined;
            var count: usize = 0;
            var records = w.node.groups.iterator();
            while (records.next()) |entry| {
                if (count == ending.len) break;
                if (entry.key.key[0] < pair_tag or w.node.expired(entry.key)) continue;
                ending[count] = entry.key.*;
                count += 1;
            }
            for (ending[0..count]) |group| w.node.endGroup(group, self.now) catch {};
            if (count > 0) self.more[at] = true;
        }
    }

    fn clearedAll(self: *Sim) bool {
        for (self.nodes(), 0..) |*w, at| {
            if (self.verifying_len[at] != 0) return false;
            for (self.published[0..self.published_len]) |*entry| {
                if (w.node.chunks.containsKey(.{ entry.group, 0 })) return false;
            }
        }
        return true;
    }

    /// The domain ends every group published: what the nodes hold of them
    /// goes, and every buffer comes back.
    pub fn endAll(self: *Sim) !void {
        for (self.published[0..self.published_len]) |*entry| {
            for (self.nodes()) |*w| w.node.endGroup(entry.group, self.now) catch {};
        }
        self.more = @splat(true);
        for (0..64) |passed| {
            // And every group a ghost had a node open, while the last of
            // their chunks get their verdicts.
            if (self.options.pairs > 0 and passed < 24) self.endGhostGroups();
            try self.round();
        }
        // A node that ended more groups than it has room to clear at once
        // (`endRace`) clears the rest in place, as its upkeep comes to
        // them: later, and not past this bound.
        for (0..192) |_| {
            if (self.clearedAll()) break;
            try self.round();
        }
        for (self.nodes(), 0..) |*w, at| {
            for (self.published[0..self.published_len]) |*entry| {
                if (w.node.chunks.containsKey(.{ entry.group, 0 })) return error.GroupNotCleared;
            }
            if (self.verifying_len[at] != 0) return error.JobsLeft;
        }
    }

    /// Shutdown: every buffer a node still holds comes back to its host,
    /// each once, and they are as many as the host counted. Nothing but
    /// `deinit` follows.
    pub fn drainAll(self: *Sim) !void {
        for (self.nodes(), 0..) |*w, at| {
            var back: usize = 0;
            while (w.node.drainBuffer()) |_| back += 1;
            if (back != self.kept[at] or w.node.buffers_kept != 0) return error.BufferCount;
        }
    }
};

test {
    _ = @import("sim_test.zig");
}
