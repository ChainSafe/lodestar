const std = @import("std");
const testing = std.testing;

const Bitmap = @import("bitmap.zig").Bitmap;
const InlineVec = @import("collections.zig").InlineVec;
const message = @import("message.zig");
const state = @import("state.zig");
const support = @import("test_support.zig");
const World = support.RichWorld;
const Node = World.NodeType;
const group = support.group;
const types = @import("types.zig");
const Colour = types.Colour;
const Direction = types.Direction;
const FamilyId = types.FamilyId;
const NodeConfig = types.NodeConfig;
const PeerId = types.PeerId;
const RelationKey = state.RelationKey;

const gpa = testing.allocator;
const object_type = support.object_type;

fn linkAll(w: *World, peers: PeerId) !void {
    for (1..peers + 1) |peer| try w.link(peer);
}

fn graft(w: *World, peer: PeerId, fam: FamilyId, colour: Colour, direction: Direction, answer: bool) void {
    var rpc: Node.Rpc = .{};
    const theirs: message.Graft = .{
        .object_type = object_type,
        .family = fam,
        .colour = colour,
        .direction = direction,
        .answer = answer,
    };
    rpc.grafts.push(theirs) catch unreachable;
    _ = w.node.onFrame(w.node.slots.stamp(peer), &rpc, w.now, w.catalog());
}

fn prune(w: *World, peer: PeerId, fam: FamilyId, colour: Colour, direction: Direction) void {
    var rpc: Node.Rpc = .{};
    rpc.prunes.push(.{ .object_type = object_type, .family = fam, .colour = colour, .direction = direction }) catch unreachable;
    _ = w.node.onFrame(w.node.slots.stamp(peer), &rpc, w.now, w.catalog());
}

/// Fills `peer`'s queue with holdings, which are no relation's.
fn fillQueue(w: *World, peer: PeerId) void {
    for (0..4096) |tag| {
        const holding: message.Have = .initHolding(group(@intCast(tag % 200)), .singleton(1), false, false);
        if (!w.node.enqueue(peer, .fromHave(holding), false)) return;
    }
    unreachable;
}

fn owed(w: *const World, peer: PeerId) usize {
    return w.node.sends.queue.get(peer).?.owed_relations.len;
}

const relation: RelationKey = .{ 1, object_type, 0, 0 };

test "a join of a type not joined, or with another colour count or fork, leaves nothing" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.connect(1);
    const ours = w.policy.ourJoin(object_type);
    for (1..256) |t| {
        var theirs = ours;
        theirs.object_type = @intCast(t);
        try w.join(1, theirs);
    }
    var colours = ours;
    colours.colours = 3;
    try w.join(1, colours);
    var fork = ours;
    fork.fork_digest = .{ 1, 2, 3, 4 };
    try w.join(1, fork);
    try testing.expectEqual(@as(usize, 0), w.node.slots.get(1).?.join_recv.len());
    try testing.expect(w.node.joinSent(1, object_type) == null);
    try testing.expect(!w.node.isLinked(1, object_type));
    try testing.expect(w.next(1) == .empty);

    // The peer's JOIN is answered with ours, once.
    var rpc: Node.Rpc = .{};
    try rpc.joins.push(ours);
    _ = w.node.onFrame(w.node.slots.stamp(1), &rpc, w.now, w.catalog());
    try testing.expect(w.node.isLinked(1, object_type));
    try testing.expectEqual(@as(usize, 1), w.take(1).joins);
    var declared = ours;
    declared.interest = .declared;
    _ = w.node.onFrame(w.node.slots.stamp(1), &rpc, w.now, w.catalog());
    rpc.joins.slice()[0] = declared;
    _ = w.node.onFrame(w.node.slots.stamp(1), &rpc, w.now, w.catalog());
    try testing.expectEqual(@as(usize, 0), w.take(1).joins);
    try testing.expectEqual(types.InterestKind.declared, w.node.joinRecv(1, object_type).?.interest);

    // A JOIN on no connection is nothing.
    _ = w.node.onFrame(w.node.slots.stamp(2), &rpc, w.now, w.catalog());
    w.node.onJoin(2, ours, w.catalog());
    try testing.expect(!w.node.isLinked(2, object_type));
}

test "links follow the joins" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    try testing.expectEqual(@as(usize, 2), w.node.countOf(w.node.links(object_type)));
    // Ours alone is no link.
    _ = try w.node.connectPeer(3, true, w.now, w.catalog());
    try testing.expect(!w.node.isLinked(3, object_type));
    try testing.expectEqual(@as(usize, 1), w.take(3).joins);
    try w.join(3, w.policy.ourJoin(object_type));
    try testing.expect(w.node.isLinked(3, object_type));
    try testing.expectEqual(@as(usize, 0), w.take(3).joins);

    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    var linked = w.node.peersOf(w.node.links(object_type));
    try testing.expectEqual(@as(?PeerId, 2), linked.next());
    try testing.expectEqual(@as(?PeerId, 3), linked.next());
    try testing.expectEqual(@as(?PeerId, null), linked.next());
}

test "a link waits for our join while a full queue owes it" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.connect(2);
    fillQueue(&w, 2);
    var rpc: Node.Rpc = .{};
    try rpc.joins.push(w.policy.ourJoin(object_type));
    _ = w.node.onFrame(w.node.slots.stamp(2), &rpc, w.now, w.catalog());
    try testing.expect(w.node.joinSent(2, object_type) != null);
    try testing.expect(w.node.sends.joinOwed(2, object_type));
    try testing.expect(!w.node.isLinked(2, object_type));
    // Not a link yet: its GRAFT is not taken.
    graft(&w, 2, 0, 0, .both, false);
    try testing.expect(w.node.push_in.isEmpty() and w.node.push_out.isEmpty());
    try testing.expectEqual(@as(usize, 1), w.take(2).joins);
    try testing.expect(w.node.isLinked(2, object_type));
}

test "a graft is answered and a prune backs off" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 1);
    w.beat();
    const ours = w.take(1).grafts;
    try testing.expectEqual(@as(usize, 2), ours.len);
    var directions: [2]bool = .{ false, false };
    for (ours.constSlice()) |sent| {
        try testing.expect(!sent.answer);
        directions[@intFromBool(sent.direction == .out)] = true;
    }
    try testing.expect(directions[0] and directions[1]);
    // Nothing is counted until the peer answers.
    try testing.expect(!w.node.push_in.contains(relation) and !w.node.push_out.contains(relation));
    try testing.expect(w.node.grafted_in.contains(relation) and w.node.grafted_out.contains(relation));
    // Unanswered, the peer is not grafted again.
    w.beat();
    try testing.expectEqual(@as(usize, 0), w.take(1).grafts.len);

    // The yes to our "push me" is the peer's "I will push you": entered,
    // not answered.
    graft(&w, 1, 0, 0, .out, true);
    try testing.expect(w.node.push_in.contains(relation));
    try testing.expect(!w.node.grafted_in.contains(relation));
    try testing.expectEqual(@as(usize, 0), w.take(1).grafts.len);
    // A GRAFT of the peer's own for a relation held is answered yes again,
    // a yes is not.
    graft(&w, 1, 0, 0, .out, false);
    const again = w.take(1).grafts;
    try testing.expectEqual(@as(usize, 1), again.len);
    try testing.expect(again.data[0].direction == .in and again.data[0].answer);
    graft(&w, 1, 0, 0, .out, true);
    try testing.expectEqual(@as(usize, 0), w.take(1).grafts.len);
    // The peer's "push me" crosses our unanswered "I will push you": that
    // is the yes.
    graft(&w, 1, 0, 0, .in, false);
    try testing.expect(w.node.push_out.contains(relation));
    try testing.expectEqual(@as(usize, 0), w.take(1).grafts.len);

    // The peer's PRUNE ends the relation, and it is not grafted again
    // before the backoff has run.
    prune(&w, 1, 0, 0, .out);
    try testing.expect(!w.node.push_in.contains(relation) and w.node.push_out.contains(relation));
    w.beat();
    try testing.expectEqual(@as(usize, 0), w.take(1).grafts.len);
    w.now += w.policy.type_params.prune_backoff;
    w.beat();
    const after = w.take(1).grafts;
    try testing.expectEqual(@as(usize, 1), after.len);
    try testing.expect(after.data[0].direction == .in and !after.data[0].answer);
    try testing.expect(w.node.backoff.isEmpty());
    try testing.expect(w.node.popPenalty() == null);
}

test "the answers a full queue owes leave in the order they were made" {
    var config = support.smallConfig();
    config.capacities.max_queue_entries_per_peer = 2;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 1);
    fillQueue(&w, 1);
    graft(&w, 1, 0, 0, .out, false);
    graft(&w, 1, 0, 0, .in, false);
    try testing.expectEqual(@as(usize, 2), owed(&w, 1));
    const sent = w.take(1).grafts;
    try testing.expectEqual(@as(usize, 2), sent.len);
    try testing.expect(sent.data[0].direction == .in and sent.data[0].answer);
    try testing.expect(sent.data[1].direction == .out and sent.data[1].answer);
}

test "a repeated graft gets one answer per write, and what is owed is bounded" {
    var config = support.smallConfig();
    config.capacities.max_queue_entries_per_peer = 4;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    const families = [_]FamilyId{ 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11 };
    w.policy.known_families = &families;
    w.policy.duty_families = &families;
    try linkAll(&w, 1);
    const lane = &w.node.sends.queue.get(1).?.normal;

    // With room in the queue: the answer waits once, whatever is repeated.
    for (0..20) |_| graft(&w, 1, 0, 0, .out, false);
    try testing.expectEqual(@as(usize, 1), lane.len);
    for (0..20) |_| {
        graft(&w, 1, 0, 0, .in, false);
        graft(&w, 1, 0, 0, .out, false);
    }
    try testing.expectEqual(@as(usize, 2), lane.len);
    try testing.expectEqual(@as(usize, 0), owed(&w, 1));
    try testing.expectEqual(@as(usize, 2), w.take(1).grafts.len);

    // Behind a writer that is blocked: one owed a direction.
    fillQueue(&w, 1);
    for (0..20) |_| {
        graft(&w, 1, 0, 0, .in, false);
        graft(&w, 1, 0, 0, .out, false);
        graft(&w, 1, 0, 0, .both, false);
    }
    try testing.expectEqual(@as(usize, 2), owed(&w, 1));
    // New relations are answered until nothing more can be owed; none is
    // refused for it, and nobody is penalised.
    for (families[1..]) |fam| graft(&w, 1, fam, 0, .out, false);
    try testing.expectEqual(@as(usize, 4), owed(&w, 1));
    try testing.expectEqual(families.len, w.node.push_in.len());
    try testing.expect(w.node.popPenalty() == null);
    try testing.expectEqual(@as(usize, 4), w.take(1).grafts.len);
}

test "a symmetric relation is one both ways" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    w.policy.type_params.symmetric = true;
    try linkAll(&w, 2);
    w.beat();
    const ours = w.take(1).grafts;
    try testing.expectEqual(@as(usize, 1), ours.len);
    try testing.expect(ours.data[0].direction == .both and !ours.data[0].answer);
    try testing.expect(!w.node.push_in.contains(relation) and !w.node.push_out.contains(relation));

    // The yes enters both directions and is not answered.
    graft(&w, 1, 0, 0, .both, true);
    try testing.expect(w.node.push_in.contains(relation) and w.node.push_out.contains(relation));
    try testing.expectEqual(@as(usize, 0), w.take(1).grafts.len);

    // A PRUNE naming one direction ends both.
    prune(&w, 1, 0, 0, .out);
    try testing.expect(!w.node.push_in.contains(relation) and !w.node.push_out.contains(relation));

    // The peer's own GRAFT is decided as one and answered with one.
    graft(&w, 1, 0, 0, .both, false);
    try testing.expect(w.node.push_in.contains(relation) and w.node.push_out.contains(relation));
    const yes = w.take(1).grafts;
    try testing.expectEqual(@as(usize, 1), yes.len);
    try testing.expect(yes.data[0].direction == .both and yes.data[0].answer);

    // Held one way only, it is grafted again whatever the count.
    graft(&w, 2, 0, 0, .both, true);
    _ = w.take(2);
    try testing.expect(w.node.push_out.remove(relation));
    w.beat();
    const again = w.take(1).grafts;
    try testing.expectEqual(@as(usize, 1), again.len);
    try testing.expect(again.data[0].direction == .both and !again.data[0].answer);
    graft(&w, 1, 0, 0, .both, true);
    try testing.expect(w.node.push_out.contains(relation));

    // At the cap the relation is pruned down to the target.
    w.policy.type_params.f_lo = 1;
    w.policy.type_params.f_hi = 2;
    w.policy.type_params.d_out = 1;
    w.beat();
    try testing.expectEqual(@as(usize, 1), w.node.push_in.len());
    try testing.expectEqual(@as(usize, 1), w.node.push_out.len());
    try testing.expectEqual(@as(usize, 1), w.take(1).prunes.len + w.take(2).prunes.len);
}

const Deficits = struct {
    short: InlineVec(struct { FamilyId, usize }, 8) = .{},

    fn report(self: *Deficits, fam: FamilyId, links: usize) void {
        self.short.push(.{ fam, links }) catch unreachable;
    }

    fn of(w: *World) Deficits {
        var deficits: Deficits = .{};
        w.node.linkDeficits(object_type, w.catalog(), &deficits, report);
        return deficits;
    }
};

test "links count where interest holds the family" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    w.policy.covering = &.{ 1, 2 };
    var derived = w.policy.ourJoin(object_type);
    derived.interest = .derived;
    for (1..4) |peer| {
        try w.connect(peer);
        try w.join(peer, derived);
    }
    w.beat();
    try testing.expect(w.take(1).grafts.len > 0);
    try testing.expect(w.take(2).grafts.len > 0);
    try testing.expectEqual(@as(usize, 0), w.take(3).grafts.len);

    // The relation floor: `F_LO` links, two held.
    const f_lo = w.policy.type_params.f_lo;
    var short = Deficits.of(&w).short;
    try testing.expectEqual(@as(usize, 1), short.len);
    try testing.expectEqual(@as(FamilyId, 0), short.data[0][0]);
    try testing.expectEqual(f_lo - 2, short.data[0][1]);
    w.policy.type_params.f_lo = 2;
    try testing.expectEqual(@as(usize, 0), Deficits.of(&w).short.len);

    // A floor of the policy's: every covering link counts.
    w.policy.floors = &.{.{ .family = 4, .links = 3 }};
    short = Deficits.of(&w).short;
    try testing.expectEqual(@as(usize, 1), short.len);
    try testing.expectEqual(@as(FamilyId, 4), short.data[0][0]);
    try testing.expectEqual(@as(usize, 1), short.data[0][1]);

    // A peer with interest `all` is of high custody: it counts for one
    // family of a floor that asks for diversity, and for every family of
    // one that does not.
    var all = derived;
    all.interest = .all;
    try w.join(3, all);
    w.policy.floors = &.{ .{ .family = 4, .links = 3, .diverse = true }, .{ .family = 5, .links = 3, .diverse = true } };
    short = Deficits.of(&w).short;
    try testing.expectEqual(@as(usize, 1), short.len);
    try testing.expectEqual(@as(FamilyId, 5), short.data[0][0]);
    try testing.expectEqual(@as(usize, 1), short.data[0][1]);
    w.policy.floors = &.{ .{ .family = 4, .links = 3 }, .{ .family = 5, .links = 3 } };
    try testing.expectEqual(@as(usize, 0), Deficits.of(&w).short.len);

    // A node without duty has no relation floor of its own.
    w.policy.join.duty = .none;
    w.policy.floors = &.{};
    w.policy.type_params.f_lo = 6;
    try testing.expectEqual(@as(usize, 0), Deficits.of(&w).short.len);
}

test "a link has its limit of relations, and a backoff run out holds no place" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    w.policy.type_params.max_relations = 1;
    w.policy.known_families = &.{ 0, 1 };
    try linkAll(&w, 1);
    graft(&w, 1, 0, 0, .both, false);
    _ = w.take(1);
    try testing.expect(w.node.push_in.contains(relation));
    prune(&w, 1, 0, 0, .both);
    try testing.expect(w.node.push_in.isEmpty() and w.node.push_out.isEmpty());
    // The backoff holds the link's one place: a GRAFT for another pair is
    // ignored, with no answer.
    graft(&w, 1, 1, 0, .both, false);
    try testing.expect(!w.node.push_in.contains(.{ 1, object_type, 1, 0 }));
    const ignored = w.take(1);
    try testing.expectEqual(@as(usize, 0), ignored.grafts.len + ignored.prunes.len);
    // The pair it has is handled as before.
    try testing.expect(w.node.relationRoom(1, object_type, 0, 0, w.now, w.catalog()));
    try testing.expect(!w.node.relationRoom(1, object_type, 1, 0, w.now, w.catalog()));

    w.now += w.policy.type_params.prune_backoff;
    graft(&w, 1, 1, 0, .both, false);
    try testing.expect(w.node.push_in.contains(.{ 1, object_type, 1, 0 }));
    try testing.expect(w.node.popPenalty() == null);
}

test "an answer still owed holds the link's place, and a refusal is not owed twice" {
    var config = support.smallConfig();
    config.capacities.max_queue_entries_per_peer = 2;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.type_params.max_relations = 1;
    w.policy.type_params.f_hi = 0;
    w.policy.known_families = &.{ 0, 1 };
    try linkAll(&w, 1);
    fillQueue(&w, 1);
    // Refused: we take no pusher. The no is owed.
    for (0..10) |_| graft(&w, 1, 0, 0, .out, false);
    try testing.expectEqual(@as(usize, 1), owed(&w, 1));
    try testing.expect(w.node.push_in.isEmpty());
    for (0..10) |_| graft(&w, 1, 1, 0, .out, false);
    try testing.expectEqual(@as(usize, 1), owed(&w, 1));
    const sent = w.take(1);
    try testing.expectEqual(@as(usize, 1), sent.prunes.len);
    try testing.expect(sent.prunes.data[0].direction == .in and sent.prunes.data[0].family == 0);
    try testing.expect(w.node.popPenalty() == null);
}

test "a graft the tables cannot keep is answered no" {
    var config = support.smallConfig();
    config.capacities.max_relation_keys = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 1);
    // More relations than the tables hold, which a host does not have
    // (`assertRelationKeys`): told here after the link is up.
    w.policy.known_families = &.{ 0, 1 };
    w.policy.duty_families = &.{ 0, 1 };
    graft(&w, 1, 0, 0, .both, false);
    try testing.expect(w.node.push_in.contains(relation) and w.node.push_out.contains(relation));
    try testing.expectEqual(@as(usize, 2), w.take(1).grafts.len);
    graft(&w, 1, 1, 0, .both, false);
    try testing.expectEqual(@as(usize, 1), w.node.push_in.len());
    try testing.expectEqual(@as(usize, 1), w.node.push_out.len());
    const refused = w.take(1);
    try testing.expectEqual(@as(usize, 0), refused.grafts.len);
    try testing.expectEqual(@as(usize, 2), refused.prunes.len);
    try testing.expect(w.node.popPenalty() == null);
}

test "a relation is kept only for a known family and colour of a type the link has joined" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    w.policy.type_params.m = 2;
    w.policy.known_families = &.{ 0, 3 };
    w.policy.duty_families = &.{ 0, 3 };
    try linkAll(&w, 1);
    try w.connect(2);

    // Every family and more colours than the type has, in both directions,
    // and the same for a type the node does not run.
    for (0..6000) |fam| {
        var rpc: Node.Rpc = .{};
        for ([_]Colour{ 0, 1, 7 }) |colour| {
            try rpc.grafts.push(.{ .family = @intCast(fam), .colour = colour, .direction = .both });
            try rpc.grafts.push(.{ .object_type = 9, .family = @intCast(fam), .colour = colour, .direction = .both });
            try rpc.prunes.push(.{ .object_type = 9, .family = @intCast(fam), .colour = colour, .direction = .both });
        }
        _ = w.node.onFrame(w.node.slots.stamp(1), &rpc, w.now, w.catalog());
        _ = w.node.onFrame(w.node.slots.stamp(2), &rpc, w.now, w.catalog());
        _ = w.take(1);
    }
    // The keys a direction holds are the policy's: two families of two
    // colours.
    try testing.expectEqual(@as(usize, 4), w.node.push_in.len());
    try testing.expectEqual(@as(usize, 4), w.node.push_out.len());
    try testing.expectEqual(@as(usize, 4), w.node.push_in.sets.len());
    var keys = w.node.push_in.keys();
    while (keys.next()) |key| {
        try testing.expect(key[1] == 0 or key[1] == 3);
        try testing.expect(key[2] < 2);
    }
    try testing.expect(w.node.backoff.isEmpty());
    try testing.expect(w.node.grafted_in.isEmpty() and w.node.grafted_out.isEmpty());
    try testing.expect(!w.node.isRelated(2));
    try testing.expect(w.node.popPenalty() == null);

    // A PRUNE of a relation not held, or not known, keeps nothing, and
    // neither does a handler reached past the frame's own check.
    prune(&w, 1, 9, 0, .both);
    prune(&w, 1, 0, 7, .both);
    w.node.onGraft(1, .{ .object_type = 9, .direction = .both }, w.now, w.catalog());
    w.node.onPrune(1, .{ .object_type = 9, .direction = .both }, w.now, w.catalog());
    w.node.onGraft(2, .{ .direction = .both }, w.now, w.catalog());
    w.node.onPrune(2, .{ .direction = .both }, w.now, w.catalog());
    w.node.onGraft(7, .{ .direction = .both }, w.now, w.catalog());
    try testing.expect(w.node.backoff.isEmpty());
    try testing.expectEqual(@as(usize, 4), w.node.push_in.len());
    try testing.expect(!w.node.knownRelation(object_type, 9, 0, w.catalog()));
    try testing.expect(!w.node.knownRelation(9, 0, 0, w.catalog()));
    try testing.expect(w.node.knownRelation(object_type, 3, 1, w.catalog()));
}

test "upkeep keeps the floor of every family and colour the node has duty in" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    w.policy.type_params.m = 2;
    w.policy.known_families = &.{ 0, 3, 5 };
    w.policy.duty_families = &.{ 0, 3 };
    try linkAll(&w, 3);
    w.beat();
    // "Push me" and "I will push you" for two families of two colours, on
    // every link: all are below the floor and the target.
    try testing.expectEqual(@as(usize, 12), w.node.grafted_in.len());
    try testing.expectEqual(@as(usize, 12), w.node.grafted_out.len());
    for (1..4) |peer| {
        const sent = w.take(peer).grafts;
        try testing.expectEqual(@as(usize, 8), sent.len);
        for (sent.constSlice()) |ours| {
            try testing.expect(ours.family == 0 or ours.family == 3);
            try testing.expect(ours.colour < 2 and !ours.answer);
        }
    }
    try testing.expect(w.node.push_in.isEmpty() and w.node.push_out.isEmpty());
}

test "upkeep grafts up to the floor and the target, and prunes past the cap" {
    var config = support.smallConfig();
    config.capacities.max_queue_entries_per_peer = 32;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.type_params.f_lo = 2;
    w.policy.type_params.f_hi = 3;
    w.policy.type_params.d_out = 1;
    w.policy.type_params.d_out_fast = 1;
    try linkAll(&w, 6);
    w.node.maintainRelations(object_type, w.now, w.catalog());
    // The first candidates in peer id order.
    try testing.expectEqual(@as(usize, 2), w.node.grafted_in.len());
    try testing.expect(w.node.grafted_in.contains(.{ 1, object_type, 0, 0 }));
    try testing.expect(w.node.grafted_in.contains(.{ 2, object_type, 0, 0 }));
    try testing.expectEqual(@as(usize, 1), w.node.grafted_out.len());

    for (1..7) |peer| graft(&w, @intCast(peer), 0, 0, .out, false);
    try testing.expectEqual(@as(usize, 3), w.node.push_in.len());
    for (4..7) |peer| _ = try w.node.push_in.insert(.{ @intCast(peer), object_type, 0, 0 });
    for (1..7) |peer| _ = w.take(@intCast(peer));
    w.node.maintainRelations(object_type, w.now, w.catalog());
    try testing.expectEqual(@as(usize, 3), w.node.push_in.len());
    for (1..7) |peer| {
        const sent = w.take(@intCast(peer));
        try testing.expectEqual(@as(usize, if (peer > 3) 1 else 0), sent.prunes.len);
        if (peer > 3) try testing.expect(sent.prunes.data[0].direction == .in);
    }

    // A node without duty for the type holds no relations.
    w.policy.join.duty = .none;
    try testing.expect(!w.node.keepsRelations(object_type, w.catalog()));
    const before = w.node.grafted_in.len() + w.node.grafted_out.len();
    w.policy.type_params.f_lo = 6;
    w.node.maintainRelations(object_type, w.now, w.catalog());
    try testing.expectEqual(before, w.node.grafted_in.len() + w.node.grafted_out.len());
}

test "a graft that cannot be sent is not counted" {
    var config = support.smallConfig();
    config.capacities.max_queue_entries_per_peer = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    const families = [_]FamilyId{ 0, 1, 2, 3 };
    w.policy.known_families = &families;
    w.policy.duty_families = &families;
    w.policy.type_params.d_out = 0;
    w.policy.type_params.d_out_fast = 0;
    try linkAll(&w, 1);
    fillQueue(&w, 1);
    w.node.maintainRelations(object_type, w.now, w.catalog());
    // One GRAFT is owed, and no more can be: the others wait for upkeep.
    try testing.expectEqual(@as(usize, 1), owed(&w, 1));
    try testing.expectEqual(@as(usize, 1), w.node.grafted_in.len());
    _ = w.take(1);
    w.node.maintainRelations(object_type, w.now, w.catalog());
    try testing.expect(w.node.grafted_in.len() > 1);
}

test "the host keeps the relations of a type that is its own" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    w.policy.type_params.host_relations = true;
    try linkAll(&w, 2);
    w.beat();
    graft(&w, 1, 0, 0, .both, false);
    const sent = w.take(1);
    try testing.expectEqual(@as(usize, 0), sent.grafts.len + sent.prunes.len);
    try testing.expect(w.node.push_in.isEmpty() and w.node.push_out.isEmpty());

    // A peer that has not joined the type is refused, and a relation that
    // is not known.
    try testing.expect(!w.node.relationAdded(5, object_type, 0, 0, w.now, w.catalog()));
    try testing.expect(!w.node.relationAdded(1, object_type, 9, 0, w.now, w.catalog()));
    try testing.expect(!w.node.relationAdded(1, 9, 0, 0, w.now, w.catalog()));
    try testing.expect(w.node.relationAdded(1, object_type, 0, 0, w.now, w.catalog()));
    try testing.expect(w.node.relationAdded(1, object_type, 0, 0, w.now, w.catalog()));
    try testing.expect(w.node.push_in.contains(relation) and w.node.push_out.contains(relation));
    try testing.expectEqual(@as(usize, 1), w.node.push_out.len());

    // A PRUNE of the peer's is not honoured: the relation is the host's.
    prune(&w, 1, 0, 0, .both);
    try testing.expect(w.node.push_in.contains(relation) and w.node.push_out.contains(relation));
    try testing.expect(w.node.backoff.isEmpty());

    // A chunk from peer 2 is pushed to peer 1, in the relation.
    const g = group(1);
    try w.store(g, 0, 10);
    w.node.forward(&support.chunkOf(g, 0, 10), 2, &.{.{ g, 0 }}, w.now, w.catalog());
    try testing.expectEqual(@as(usize, 1), w.take(1).chunks);

    w.node.relationRemoved(1, object_type, 0, 0);
    try testing.expect(!w.node.isRelated(1));
    try w.store(g, 1, 10);
    w.node.forward(&support.chunkOf(g, 1, 10), 2, &.{.{ g, 1 }}, w.now, w.catalog());
    try testing.expectEqual(@as(usize, 0), w.take(1).chunks);
    w.beat();
    try testing.expectEqual(@as(usize, 0), w.take(1).grafts.len + w.take(2).grafts.len);
}

test "a join taken back ends the link and its relations" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    graft(&w, 1, 0, 0, .both, false);
    graft(&w, 2, 0, 0, .in, false);
    _ = w.take(1);
    _ = w.take(2);
    try testing.expect(w.node.push_in.contains(relation) and w.node.push_out.contains(relation));
    w.node.onLeave(w.node.slots.stamp(1), object_type);
    try testing.expect(!w.node.isLinked(1, object_type) and w.node.isLinked(2, object_type));
    // Its relations count no more, before the tables are cleared of them.
    try testing.expectEqual(@as(usize, 0), w.node.countOf(w.node.inPushers(object_type, 0, 0)));
    try testing.expectEqual(@as(usize, 1), w.node.countOf(w.node.outPushees(object_type, 0, 0)));
    try testing.expect(!w.node.isRelated(1) and w.node.isRelated(2));

    // Nothing is pushed to it, and its GRAFT is not taken.
    const g = group(1);
    try w.store(g, 0, 10);
    w.node.forward(&support.chunkOf(g, 0, 10), null, &.{.{ g, 0 }}, w.now, w.catalog());
    graft(&w, 1, 0, 0, .both, false);
    const sent = w.take(1);
    try testing.expectEqual(@as(usize, 0), sent.chunks + sent.offers + sent.grafts.len + sent.prunes.len);
    try testing.expectEqual(@as(usize, 1), w.take(2).chunks);

    // A later JOIN links it again, and ours is not sent twice.
    try w.join(1, w.policy.ourJoin(object_type));
    w.settle();
    try testing.expectEqual(@as(usize, 0), w.node.push_in.len());
    try testing.expectEqual(@as(usize, 1), w.node.push_out.len());
    try testing.expect(w.node.isLinked(1, object_type));
    try testing.expectEqual(@as(usize, 0), w.take(1).joins);
}

test "a peer's interest is its join's" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 1);
    const g = group(1);
    const catalog = w.catalog();
    try testing.expect(w.node.interestOfPeer(1, &g, catalog).eql(&Bitmap.every_index));
    try testing.expect(w.node.interestOfPeer(2, &g, catalog).isEmpty());
    try testing.expect(w.node.interestOfPeer(1, &types.GroupId.init(9, @splat(1), 0), catalog).isEmpty());

    // What it wants of us: its interest, but what it holds and was pushed.
    try w.node.pairs.setPeerHas(.{ 1, g }, .{ .bits = .singleton(2), .ttl = 3 });
    w.node.notePush(1, g, 4, w.now, catalog);
    const wants = w.node.wantsFromMe(1, &g, catalog);
    try testing.expect(wants.has(0) and !wants.has(2) and !wants.has(4));
    try w.node.pairs.setPeerHas(.{ 1, g }, .{ .bits = .singleton(2), .ttl = 3, .complete = true });
    try testing.expect(w.node.wantsFromMe(1, &g, catalog).isEmpty());

    // Declared: only what it asked us for.
    var declared = w.policy.ourJoin(object_type);
    declared.interest = .declared;
    try w.join(1, declared);
    try testing.expect(w.node.interestOfPeer(1, &group(2), catalog).isEmpty());
    try w.node.pairs.setWantP(.{ 1, group(2) }, .fromIndices(&.{ 1, 5 }));
    const asked = w.node.interestOfPeer(1, &group(2), catalog);
    try testing.expect(asked.has(1) and asked.has(5) and !asked.has(0));
    try testing.expect(!w.node.linkCovers(1, object_type, 0, catalog));
}

test "a set of peers is read of the connections that are open" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    for (1..4) |peer| graft(&w, @intCast(peer), 0, 0, .both, false);
    try testing.expectEqual(@as(usize, 3), w.node.countOf(w.node.inPushers(object_type, 0, 0)));
    w.node.disconnectPeer(w.node.slots.stamp(2), w.now);
    // The tables still hold the peer until they are cleared.
    try testing.expect(w.node.push_in.contains(.{ 2, object_type, 0, 0 }));
    try testing.expectEqual(@as(usize, 2), w.node.countOf(w.node.inPushers(object_type, 0, 0)));
    try testing.expectEqual(@as(usize, 2), w.node.countOf(w.node.outPushees(object_type, 0, 0)));
    try testing.expect(!w.node.inSet(w.node.suppressionScope(&group(1), w.catalog()), 2));
    w.node.maintainRelations(object_type, w.now, w.catalog());
    try testing.expect(!w.node.grafted_in.contains(.{ 2, object_type, 0, 0 }));
    w.settle();
    try testing.expectEqual(@as(usize, 2), w.node.push_in.len());
}

test "a link's room for relations counts each pair once, in one pass over what is owed" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    w.policy.known_families = &.{ 0, 1, 2 };
    w.policy.duty_families = &.{ 0, 1, 2 };
    w.policy.type_params.m = 2;
    w.policy.type_params.max_relations = 2;
    try linkAll(&w, 1);
    const catalog = w.catalog();
    // Six known relations and two a link: the pairs are counted. With the
    // lane full every GRAFT and PRUNE of ours is owed.
    for (0..64) |_| {
        if (!w.node.sends.send(1, .{ .control = .{ .prune = .{ .family = 9 } } }, false)) break;
    }
    const graft_of: message.Graft = .{ .family = 0, .colour = 1, .direction = .in };
    try testing.expect(w.node.sends.sendRelation(1, .{ .graft = graft_of }));
    try testing.expect(w.node.sends.sendRelation(1, .{ .prune = .{ .family = 0, .colour = 1, .direction = .in } }));
    try testing.expect(w.node.sends.sendRelation(1, .{ .graft = graft_of }));
    // One pair, owed three times over: a second pair has room.
    try testing.expect(w.node.relationRoom(1, object_type, 1, 0, w.now, catalog));
    _ = try w.node.grafted_out.insert(.{ 1, object_type, 2, 0 });
    try testing.expect(!w.node.relationRoom(1, object_type, 1, 0, w.now, catalog));
    // A pair that has state already has room, kept or owed.
    try testing.expect(w.node.relationRoom(1, object_type, 0, 1, w.now, catalog));
    try testing.expect(w.node.relationRoom(1, object_type, 2, 0, w.now, catalog));
    // A relation that is kept and owed counts once.
    _ = w.node.grafted_out.remove(.{ 1, object_type, 2, 0 });
    _ = try w.node.grafted_in.insert(.{ 1, object_type, 0, 1 });
    try testing.expect(w.node.relationRoom(1, object_type, 1, 0, w.now, catalog));
}

test "a graft of a family or a colour the type does not have is answered no, once, and keeps nothing" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    // A family the policy does not name, and a colour past the type's.
    graft(&w, 1, 7, 0, .out, false);
    graft(&w, 1, 0, 3, .in, false);
    graft(&w, 1, 7, 5, .both, false);
    try testing.expect(w.node.push_in.isEmpty() and w.node.push_out.isEmpty());
    try testing.expect(w.node.backoff.isEmpty() and w.node.grafted_in.isEmpty() and w.node.grafted_out.isEmpty());
    const sent = w.take(1);
    try testing.expectEqual(@as(usize, 3), sent.prunes.len);
    try testing.expectEqual(@as(usize, 0), sent.grafts.len);
    // Each direction named from our side.
    try testing.expect(sent.prunes.constSlice()[0].family == 7 and sent.prunes.constSlice()[0].direction == .in);
    try testing.expect(sent.prunes.constSlice()[1].colour == 3 and sent.prunes.constSlice()[1].direction == .out);
    try testing.expect(sent.prunes.constSlice()[2].direction == .both);
    // Said again and again while the answer waits, it is answered once;
    // and what a flood of them is owed is bounded by the link's queue.
    for (0..50) |_| graft(&w, 1, 7, 0, .out, false);
    try testing.expectEqual(@as(usize, 1), w.take(1).prunes.len);
    for (0..2000) |family| graft(&w, 1, @intCast(100 + family), 0, .out, false);
    const q = w.node.sends.queue.get(1).?;
    try testing.expect(q.len() + q.owed_relations.len <= 2 * q.max_entries);
    try testing.expectEqual(@as(usize, 0), w.take(2).prunes.len);
    try testing.expect(w.node.popPenalty() == null);
}

test "the noes owed to grafts of relations the type does not have are within the link's limit of relations" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    w.policy.type_params.max_relations = 2;
    try linkAll(&w, 1);
    fillQueue(&w, 1);
    for (0..10) |family| graft(&w, 1, @intCast(100 + family), 0, .out, false);
    try testing.expectEqual(@as(usize, 2), owed(&w, 1));
    // One owed already is said again in another direction, and a
    // relation the type has is answered as before.
    graft(&w, 1, 100, 0, .in, false);
    try testing.expectEqual(@as(usize, 3), owed(&w, 1));
    graft(&w, 1, 0, 0, .out, false);
    try testing.expectEqual(@as(usize, 4), owed(&w, 1));
    try testing.expect(w.node.push_in.contains(relation));
    const sent = w.take(1);
    try testing.expectEqual(@as(usize, 3), sent.prunes.len);
    // What was owed is written: the link has room again.
    graft(&w, 1, 109, 0, .out, false);
    try testing.expectEqual(@as(usize, 1), w.take(1).prunes.len);
    try testing.expect(w.node.popPenalty() == null);
}
