const std = @import("std");
const builtin = @import("builtin");
const testing = std.testing;

const message = @import("message.zig");
const sim = @import("sim.zig");
const Sim = sim.Sim;
const World = sim.World;
const support = @import("test_support.zig");
const allBits = support.allBits;
const group = support.group;
const labChunk = support.labChunk;
const types = @import("types.zig");
const Duration = types.Duration;
const PeerId = types.PeerId;
const Timestamp = types.Timestamp;

const gpa = testing.allocator;
const object_type = support.object_type;

/// The seeds the randomised test runs: `SEACAST_SIM_SEEDS` in the
/// environment, for a longer run by hand, else `default`.
fn seedCount(default: usize) usize {
    if (builtin.os.tag == .windows) return default;
    const text = testing.environ.getPosix("SEACAST_SIM_SEEDS") orelse return default;
    return std.fmt.parseInt(usize, text, 10) catch default;
}

/// The first seed run: `SEACAST_SIM_FROM`, to run one a longer run failed
/// at, else zero.
fn seedFirst() usize {
    if (builtin.os.tag == .windows) return 0;
    const text = testing.environ.getPosix("SEACAST_SIM_FROM") orelse return 0;
    return std.fmt.parseInt(usize, text, 10) catch 0;
}

/// What a group may take from its publish to its object at every node,
/// under `faulty`: its deadline.
const deadline: Duration = types.seconds(8);

/// The rate of loss the completion of every group is asserted under.
const faulty: sim.Options = .{
    .loss_pct = 3,
    .dup_pct = 3,
    .stall_pct = 20,
    .flap_permille = 10,
    .hostile_pct = 30,
    .verify_rounds = 6,
    .decode_rounds = 10,
    .ignore_pct = 2,
    .repeat_pct = 10,
};

fn runSeed(net: *Sim, allocator: std.mem.Allocator, seed: u64) !sim.Stats {
    try net.init(allocator, .{}, seed);
    defer net.deinit(allocator);
    try net.linkUp();
    const nodes = net.options.nodes;
    net.options = faulty;
    net.options.nodes = nodes;
    // Three groups, from sources and at times the seed picks.
    var publish_at: [3]u64 = undefined;
    for (&publish_at) |*at| at.* = net.round_no + 1 + @import("rng.zig").below(&net.rng, 120);
    const horizon = deadline / net.options.round + 130;
    for (0..horizon) |_| {
        for (publish_at, 0..) |at, tag| {
            if (at != net.round_no + 1) continue;
            const source: usize = @intCast(@import("rng.zig").below(&net.rng, nodes));
            _ = try net.publish(source, @intCast(1 + tag));
        }
        try net.round();
        try net.checkWakeups();
        if (net.published_len == publish_at.len and net.allDelivered()) break;
    }
    for (net.published[0..net.published_len]) |*entry| {
        for (entry.done_at[0..nodes]) |done| {
            const at = done orelse return error.GroupNotDelivered;
            if (at - entry.at > deadline) return error.DeadlineMissed;
        }
    }
    try net.quiesce();
    try net.endAll();
    for (net.worlds[0..nodes], 0..) |*w, at| {
        // Every buffer is back with the host but those of jobs still out.
        if (net.kept[at] != w.node.buffers_kept) return error.BufferCount;
        if (!w.node.chunks.isEmpty() or !w.node.stored.isEmpty()) return error.ChunksLeft;
    }
    return net.stats;
}

test "nodes on a faulty carrier with hostile peers: every group completes in time, every buffer is accounted for, and no node that ran the protocol is penalised" {
    const seeds = seedCount(16);
    const arena = try std.heap.page_allocator.alloc(u8, 64 << 20);
    defer std.heap.page_allocator.free(arena);
    const net = try gpa.create(Sim);
    defer gpa.destroy(net);
    var total: sim.Stats = .{};
    for (seedFirst()..seedFirst() + seeds) |seed| {
        var fixed = std.heap.FixedBufferAllocator.init(arena);
        const stats = runSeed(net, fixed.allocator(), 0x5eac_0000 + seed) catch |err| {
            std.debug.print("seed {d}: {t} after {d} rounds\n", .{ seed, err, net.stats.rounds });
            return err;
        };
        inline for (@typeInfo(sim.Stats).@"struct".field_names) |field| @field(total, field) += @field(stats, field);
    }
    // The schedule did what it says: frames were lost and repeated, links
    // closed, ghosts sent and were penalised, results came twice.
    try testing.expect(total.lost > 0 and total.repeated > 0 and total.flaps > 0 and total.hostile > 0);
    try testing.expect(total.penalties_ghost > 0 and total.stale_results > 0);
    try testing.expectEqual(@as(u64, 0), total.penalties_real);
}

test "with no faults a group completes at every node within a second, and the nodes' windows empty" {
    const net = try gpa.create(Sim);
    defer gpa.destroy(net);
    try net.init(gpa, .{}, 7);
    defer net.deinit(gpa);
    try net.linkUp();
    for (0..150) |_| try net.round();
    _ = try net.publish(3, 1);
    for (0..400) |_| {
        try net.round();
        if (net.allDelivered()) break;
    }
    try testing.expect(net.slowest().? <= types.seconds(1));
    try net.quiesce();
    try net.endAll();
    try testing.expectEqual(@as(u64, 0), net.stats.penalties_real + net.stats.penalties_ghost);
}

/// How a neighbour that is no provider behaves.
const Lie = enum {
    /// Says it holds every chunk, and sends none.
    false_holdings,
    /// Claims the group whole, then says nothing.
    claim_then_silence,
    /// Offers every chunk, and answers no ask.
    offers_never_honoured,
    /// Takes what it is pushed, and acknowledges nothing.
    never_acks,
    /// Offers every chunk, and answers each ask with a copy that names a
    /// root nobody installs.
    offers_junk_root,
};

const honest: PeerId = 1;
const slot_deadline: Duration = types.seconds(4);

/// One node with one honest provider and `liars` neighbours that lie as
/// `lie` says. `key`: what the node orders the announcers of a chunk and
/// makes its draws by, which decides where the provider falls among them.
/// `history`: the groups the node has had before the one measured, a slot
/// each, of the same lie from the same liars and with the same provider.
const Run = struct {
    lie: Lie,
    liars: usize,
    later: bool = false,
    key: u64 = 0,
    history: usize = 0,
};

/// One node, `a`, with one honest provider that holds every chunk of a
/// group and neighbours that lie, all in its relation, the liars' frames
/// ahead of the provider's. Returns how long the node took to have what it
/// decodes from and start its decode, or null if the deadline came first.
/// `later`: the node keeps its decode for later, as one that leaves the
/// repair to others does, and is done when its decode starts or nothing is
/// left for it to rebuild.
fn liveness(run: Run, comptime shape: types.Shape) !?Duration {
    const peers = run.liars + 2;
    var config = sim.config(peers);
    // A node's record of each neighbour and group, for the groups of
    // `history`: as many a peer as the default has. And its share of the
    // counts of what it is served, for a group and the one before it,
    // whose counts go as the tables are cleared of it.
    config.capacities.max_kept_parks = peers * 16;
    config.capacities.max_seen_ids *= 3;
    var keyed = config;
    keyed.seed +%= run.key *% 0x9e37_79b9_7f4a_7c15;
    std.mem.writeInt(u64, keyed.order_key[0..8], run.key, .little);
    var a = try World.init(gpa, keyed);
    defer a.deinit(gpa);
    var h = try World.init(gpa, config);
    defer h.deinit(gpa);
    for ([_]*World{ &a, &h }) |w| {
        w.codec.n = shape.n;
        w.codec.k = shape.k;
        w.policy.nodes = 64;
        w.node.start(w.now);
        for (1..peers) |peer| {
            try w.link(peer);
            _ = try w.node.push_in.insert(.{ peer, object_type, 0, 0 });
            _ = try w.node.push_out.insert(.{ peer, object_type, 0, 0 });
        }
    }
    if (run.later) a.policy.later = types.millis(500);
    // The provider offers and does not push, but where the lie is about
    // pushes: the node has to ask for what it gets.
    h.policy.type_params.eager = run.lie == .never_acks;
    if (run.lie == .offers_junk_root) {
        a.codec.per_copy = true;
        a.codec.roots[0] = @splat(0);
    }
    var took: ?Duration = null;
    for (0..run.history + 1) |turn| {
        took = try slot(&a, &h, group(@intCast(1 + turn)), run, turn == run.history, shape);
    }
    return took;
}

/// One group's slot at the node `a` and its provider `h`. A slot that is
/// not `measured` runs to its end, so that what the liars left unanswered
/// is on the node's record of them.
fn slot(a: *World, h: *World, g: types.GroupId, run: Run, measured: bool, comptime shape: types.Shape) !?Duration {
    const n = shape.n;
    const peers = run.liars + 2;
    const start: Timestamp = a.now;
    for ([_]*World{ a, h }) |w| w.domain.ends_at = start + slot_deadline;
    for (2..peers) |liar| switch (run.lie) {
        .false_holdings => a.holding(liar, g, allBits(n), false),
        .claim_then_silence => a.holding(liar, g, allBits(n), true),
        .offers_never_honoured, .offers_junk_root => a.offer(liar, g, allBits(n)),
        .never_acks => {},
    };
    var shards: [n]support.Chunk = undefined;
    for (&shards, 0..) |*shard, index| shard.* = labChunk(g, @intCast(index), 0);
    try h.node.publish(g, shape, &shards, h.now, h.catalog());

    var done: ?Duration = null;
    var now = start;
    const round = types.millis(5);
    for (0..slot_deadline / round) |_| {
        now += round;
        a.now = now;
        h.now = now;
        // What the node writes its provider is carried; what either
        // writes a liar is read and thrown away, or answered with junk.
        for ([_]*World{ a, h }) |from| {
            const to = if (from == a) h else a;
            for (0..512) |_| {
                const handle = from.node.nextWritablePeer() orelse break;
                const peer = handle.peerId();
                const entry = switch (from.node.nextToSend(handle, now, from.catalog())) {
                    .send => |entry| entry,
                    .again, .wait, .empty => continue,
                };
                if (peer != honest) {
                    if (run.lie != .offers_junk_root or from != a) continue;
                    for (entry.wants.constSlice()) |*want| {
                        if (!want.track_promise or !want.group.eql(&g)) continue;
                        var asked = want.bits.iterator();
                        while (asked.next()) |index| _ = a.recv(peer, labChunk(g, index, 7));
                    }
                    continue;
                }
                var rpc = entry.intoRpc();
                for (rpc.wants.slice()) |*want| want.track_promise = false;
                _ = to.node.onFrame(to.node.slots.stamp(honest), &rpc, now, to.catalog());
            }
        }
        for ([_]*World{ a, h }) |w| {
            for (0..8) |_| {
                const due = w.node.nextDeadline() orelse break;
                if (due > now) break;
                _ = w.node.advance(now, 512, w.catalog());
            }
            // The hosts let go of what the nodes are done with.
            while (w.node.popCancelled()) |stopped| _ = w.node.onCancelled(stopped);
            while (w.node.popRelease()) |_| {}
        }
        // Nothing is held against the provider, whatever the liars do.
        while (a.node.popPenalty()) |penalty| {
            if (penalty.peer.peerId() == honest) return error.HonestProviderPenalised;
        }
        // A decode of an earlier group that came late is not this one's.
        var decoding = false;
        while (a.node.popDecodeJob(&a.inputs)) |job| decoding = decoding or job.token.group.eql(&g);
        if (done != null) continue;
        if (decoding) {
            done = now - start;
        } else if (run.later) {
            // A node that keeps its decode for later is done too once it
            // holds every chunk, with nothing left to rebuild, or a
            // claimant has proved its claim.
            const record = a.node.groups.get(&g) orelse continue;
            const held = a.node.groups.bits(&g, .received) orelse continue;
            if (held.popcount() == n or record.probe_ok == .passed) done = now - start;
        }
        if (done != null and measured) return done;
    }
    return done;
}

const shapes = [_]types.Shape{ .{ .n = 8, .k = 4 }, .{ .n = 32, .k = 16 } };

/// The liars a node with `max_peers` connections can have besides its one
/// provider.
const most_liars: usize = (types.CapacityConfig{}).max_peers - 2;

/// The groups a node has had before a later one is measured: enough for
/// the liars it asked in them to be on its record.
const history_groups: usize = 8;

const Spread = struct { worst: Duration = 0, total: Duration = 0, missed: usize = 0 };

/// How long the node of `run` took under each of `keys` keys: the worst,
/// their sum, and the keys the deadline came first under.
fn spread(run: Run, keys: usize, comptime shape: types.Shape) !Spread {
    var result: Spread = .{};
    for (0..keys) |key| {
        var keyed = run;
        keyed.key = key;
        const took = try liveness(keyed, shape) orelse {
            result.missed += 1;
            continue;
        };
        result.worst = @max(result.worst, took);
        result.total += took;
    }
    return result;
}

test "one honest provider is enough: a node with every other neighbour lying starts its decode before the deadline" {
    // Well past a relation at its cap of `F_HI`: half of what
    // `max_peers` lets lie, every count of the small shape and a few of
    // the large.
    const most = (types.CapacityConfig{}).max_peers / 2;
    const few = [_]usize{ 1, 5, (types.TypeParams{}).f_hi - 1, most };
    inline for (shapes, 0..) |shape, which| {
        for (std.enums.values(Lie)) |lie| {
            for ([_]bool{ false, true }) |later| {
                var liars: usize = 1;
                while (liars <= most) : (liars += 1) {
                    if (which != 0 and std.mem.indexOfScalar(usize, &few, liars) == null) continue;
                    const took = try liveness(.{ .lie = lie, .liars = liars, .later = later }, shape) orelse {
                        std.debug.print("{t}, later {}, n {d}: stalled with {d} liars\n", .{ lie, later, shape.n, liars });
                        return error.Stalled;
                    };
                    try testing.expect(took < slot_deadline);
                }
            }
        }
    }
}

test "with every other connection lying the worst of a set of keys is within the deadline, and a fraction of it once the liars have a record" {
    // Where the provider falls among the announcers decides how long the
    // node takes: the worst of a fixed set of keys is asserted, not one.
    inline for (shapes, 0..) |shape, which| {
        for ([_]Lie{ .offers_never_honoured, .offers_junk_root }) |lie| {
            const first = try spread(.{ .lie = lie, .liars = most_liars }, 6, shape);
            try testing.expectEqual(@as(usize, 0), first.missed);
            try testing.expect(first.worst < slot_deadline);
            // The liars that left an ask unanswered are asked after the
            // provider from then on: of the small shape, which takes the
            // longest.
            if (which != 0) continue;
            const run: Run = .{ .lie = lie, .liars = most_liars, .history = history_groups };
            const after = try spread(run, 4, shape);
            try testing.expectEqual(@as(usize, 0), after.missed);
            try testing.expect(after.worst <= slot_deadline / 4);
        }
    }
}

test "how long one honest provider takes against the most liars, over many keys, measured by hand" {
    // `SEACAST_LIVENESS_KEYS`: the keys tried of each lie, for a first
    // group and for one after one other, after `history_groups` others
    // and after `SEACAST_LIVENESS_HISTORY` others.
    if (builtin.os.tag == .windows) return;
    const text = testing.environ.getPosix("SEACAST_LIVENESS_KEYS") orelse return;
    const keys = std.fmt.parseInt(usize, text, 10) catch return;
    if (keys == 0) return;
    const long = testing.environ.getPosix("SEACAST_LIVENESS_HISTORY") orelse "";
    const longest = std.fmt.parseInt(usize, long, 10) catch history_groups;
    inline for (shapes) |shape| {
        for (std.enums.values(Lie)) |lie| {
            for ([_]bool{ false, true }) |later| {
                for ([_]usize{ 0, 1, history_groups, longest }) |history| {
                    if (history == longest and longest == history_groups) continue;
                    const run: Run = .{ .lie = lie, .liars = most_liars, .later = later, .history = history };
                    const got = try spread(run, keys, shape);
                    const made = keys - got.missed;
                    std.debug.print("n={d} k={d} {t} later={} history={d}: worst {d} ms, mean {d} ms, missed {d} of {d}\n", .{
                        shape.n,                     shape.k,                                                  lie,        later, history,
                        got.worst / types.ns_per_ms, if (made == 0) 0 else got.total / made / types.ns_per_ms, got.missed, keys,
                    });
                }
            }
        }
    }
}

test "the most liars one honest provider is enough against, measured by hand" {
    // `SEACAST_LIVENESS_MAX`: the liars tried, from one up, of each lie.
    if (builtin.os.tag == .windows) return;
    const text = testing.environ.getPosix("SEACAST_LIVENESS_MAX") orelse return;
    const most = std.fmt.parseInt(usize, text, 10) catch return;
    inline for (shapes) |shape| {
        for (std.enums.values(Lie)) |lie| {
            for ([_]bool{ false, true }) |later| {
                var largest: usize = 0;
                var slowest: Duration = 0;
                var liars: usize = 1;
                while (liars <= most) : (liars += 1) {
                    const took = try liveness(.{ .lie = lie, .liars = liars, .later = later }, shape) orelse break;
                    largest = liars;
                    slowest = @max(slowest, took);
                }
                std.debug.print(
                    "n={d} k={d} {t} later={}: {d} liars, slowest {d} ms\n",
                    .{ shape.n, shape.k, lie, later, largest, slowest / types.ns_per_ms },
                );
            }
        }
    }
}

/// `faulty`, and what the harder schedule adds to it. Nothing is lost or
/// repeated between nodes: with a node that probes its neighbours' claims,
/// an answer the carrier loses is held against the claimant and a probe it
/// repeats against the prober, and a binding writes what `nextToSend` gave
/// it, once, or closes the link (`host.zig`).
const harder: sim.Options = .{
    .ghosts = 3,
    .loss_pct = 0,
    .dup_pct = 0,
    .stall_pct = 20,
    .flap_permille = 10,
    .hostile_pct = 60,
    .verify_rounds = 6,
    .decode_rounds = 10,
    .ignore_pct = 2,
    .repeat_pct = 10,
    .pairs = 6,
    .flood_pct = 15,
    .abandon_pct = 10,
    .tiny_budget_pct = 20,
    .tiny_node = 2,
    .end_first_pct = 40,
    .twin_ghost = true,
    .later_nodes = 1,
    .unknown_root_pct = 30,
    .install_permille = 8,
    .end_race_pct = 10,
    .decode_abandon_pct = 30,
    .ack_rounds = 5,
    .stale_drop_pct = 50,
    .misplace_pct = 25,
    .churn_permille = 30,
    .junk_answer_pct = 50,
};

fn runHarder(net: *Sim, allocator: std.mem.Allocator, seed: u64) !sim.Stats {
    const below = @import("rng.zig").below;
    var calm = harder;
    calm.stall_pct = 0;
    calm.flap_permille = 0;
    calm.hostile_pct = 0;
    try net.init(allocator, calm, seed);
    defer net.deinit(allocator);
    try net.linkUp();
    net.options = harder;
    const nodes = net.options.nodes;
    // The groups published and those of two that the ghosts send fill a
    // node's open places but for one.
    try testing.expectEqual(@as(usize, 16), net.worlds[0].node.groups.max_groups);
    var publish_at: [3]u64 = undefined;
    for (&publish_at) |*at| at.* = net.round_no + 1 + below(&net.rng, 120);
    const horizon = deadline / net.options.round + 130;
    for (0..horizon) |_| {
        for (publish_at, 0..) |at, tag| {
            if (at != net.round_no + 1) continue;
            _ = try net.publish(@intCast(below(&net.rng, nodes)), @intCast(1 + tag));
        }
        try net.round();
        if (net.published_len == publish_at.len and net.allDelivered()) break;
    }
    for (net.published[0..net.published_len]) |*entry| {
        for (entry.done_at[0..nodes]) |done| {
            const at = done orelse return error.GroupNotDelivered;
            if (at - entry.at > deadline) return error.DeadlineMissed;
        }
    }
    // More groups than open places: nothing is promised of them, and
    // nothing gives way.
    net.overload = true;
    for (0..150) |_| try net.round();
    // With groups that never complete still open: none of their offers
    // is left without something armed to ask for it.
    try net.checkWakeups();
    // The groups end first: those the ghosts opened never complete, and
    // the nodes would go on asking for them.
    net.options.hostile_pct = 0;
    try net.endAll();
    try net.quiesce();
    for (net.worlds[0..nodes], 0..) |*w, at| {
        if (net.kept[at] != w.node.buffers_kept) return error.BufferCount;
        if (!w.node.chunks.isEmpty()) return error.ChunksLeft;
        // No job is left with a worker: each the hosts never answered was
        // cancelled, and each cancelled was said to have stopped.
        if (net.abandoned_decode[at] != null or net.acks_len[at] != 0) return error.JobsLeft;
        if (w.node.popCancelled() != null or w.node.cancelsOutstanding() != 0) return error.CancelsLeft;
    }
    try net.drainAll();
    return net.stats;
}

test "the harder schedule: chunks of two groups at the limit of open groups, proofs that are never given, the least budget, decode results out of order, two connections of one node, a node that decodes later" {
    const seeds = seedCount(8);
    const arena = try std.heap.page_allocator.alloc(u8, 64 << 20);
    defer std.heap.page_allocator.free(arena);
    const net = try gpa.create(Sim);
    defer gpa.destroy(net);
    var total: sim.Stats = .{};
    for (seedFirst()..seedFirst() + seeds) |seed| {
        var fixed = std.heap.FixedBufferAllocator.init(arena);
        const stats = runHarder(net, fixed.allocator(), 0x4a2d_0000 + seed) catch |err| {
            std.debug.print("harder seed {d}: {t} after {d} rounds\n", .{ seed, err, net.stats.rounds });
            return err;
        };
        inline for (@typeInfo(sim.Stats).@"struct".field_names) |field| @field(total, field) += @field(stats, field);
    }
    try testing.expect(total.pair_chunks > 0 and total.kept_twice > 0 and total.full_refusals > 0);
    try testing.expect(total.floods > 0 and total.abandoned > 0 and total.tiny_advances > 0);
    try testing.expect(total.ended_first > 0 and total.stale_results > 0 and total.cancelled > 0);
    try testing.expect(total.late_named > 0 and total.late_kept > 0);
    try testing.expect(total.end_races > 0 and total.end_full > 0);
    try testing.expect(total.decode_abandoned > 0 and total.slow_acks > 0);
    try testing.expect(total.stale_drops > 0 and total.misplaced > 0);
    try testing.expect(total.churns > 0 and total.acked_by_result > 0);
    try testing.expect(total.junk_answers > 0 and total.wrong_installs > 0 and total.early_installs > 0);
    try testing.expectEqual(@as(u64, 0), total.penalties_real);
}
