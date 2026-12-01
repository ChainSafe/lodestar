const std = @import("std");
const testing = std.testing;

const Bitmap = @import("bitmap.zig").Bitmap;
const support = @import("test_support.zig");
const World = support.LabWorld;
const Chunk = support.Chunk;
const group = support.group;
const labChunk = support.labChunk;
const types = @import("types.zig");
const GroupId = types.GroupId;
const PeerId = types.PeerId;

const gpa = testing.allocator;
const object_type = support.object_type;

fn relate(w: *World, peer: PeerId) !void {
    _ = try w.node.push_out.insert(.{ peer, object_type, 0, 0 });
}

fn linkAll(w: *World, peers: PeerId) !void {
    for (1..peers + 1) |peer| try w.link(peer);
}

/// Every place that stores a chunk counts it: received or rebuilt, and
/// held (rule R7).
fn expectCounted(w: *World) !void {
    var stored = w.node.chunks.iterator();
    while (stored.next()) |entry| {
        const of = entry.key[0];
        const index = entry.key[1];
        const counted = w.node.groups.hasBit(&of, .received, index) or w.node.groups.hasBit(&of, .rebuilt, index) or
            w.node.groups.hasBits(&of, .origin);
        try testing.expect(counted and w.node.groups.hasBit(&of, .mine, index));
        try testing.expect(w.node.known_id.containsKey(entry.key.*));
    }
}

test "a chunk that passes level 1 is stored, told to its sender and forwarded" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    try relate(&w, 2);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 3, 0)));
    try testing.expectEqual(types.GroupState.collecting, w.node.groupState(&g).?);
    try testing.expect(w.node.accepted(&g, 3) and w.node.held(.init(g, 3)));
    try testing.expect(w.node.groups.hasBit(&g, .received, 3));
    try testing.expect(w.node.seen_ids.contains(labChunk(g, 3, 0).cached_id));
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept);
    const to_sender = w.take(1);
    try testing.expect(to_sender.holdings == 1 and to_sender.held.has(3) and to_sender.chunks == 0);
    const to_relation = w.take(2);
    try testing.expect(to_relation.chunks == 1 and to_relation.pushed.has(3));
    // The domain was asked once for the group, and is not asked again.
    try testing.expect(w.recv(1, labChunk(g, 4, 0)));
    try testing.expectEqual(@as(usize, 1), w.domain.asked);
    try testing.expectEqual(@as(usize, 2), w.codec.proofs_checked);
    try expectCounted(&w);
}

test "nothing is known of a chunk, by its id or its sender, before the codec's check passes" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    w.codec.bad_tag = 99;

    // A frame that fails the check, of a group nobody told of: nothing is
    // kept of it, and the domain is not asked.
    var junk = labChunk(g, 0, 0);
    junk.frame.tag = 99;
    try testing.expect(!w.recv(1, junk));
    try testing.expect(w.node.seen_ids.isEmpty() and w.node.groups.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.domain.asked + w.penalties());

    // The honest frame of the same id is taken.
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    _ = w.take(1);

    // A frame that fails the check under the id of the chunk now held is
    // no duplicate: it is not acknowledged, and its sender is to blame,
    // the group being the domain's.
    try testing.expect(!w.recv(2, junk));
    try testing.expectEqual(@as(usize, 0), w.take(2).holdings);
    try testing.expectEqual(@as(usize, 1), w.penalties());

    // An id whose bytes name another group than the chunk's is of no
    // chunk: never recorded.
    var forged = labChunk(g, 1, 0);
    forged.cached_id = labChunk(group(2), 1, 0).cached_id;
    try testing.expect(!w.node.onChunk(2, forged, w.now, w.catalog()));
    try testing.expectEqual(@as(usize, 1), w.node.seen_ids.len());
    try testing.expect(w.node.groups.get(&group(2)) == null and !w.node.accepted(&g, 1));
    try testing.expectEqual(@as(usize, 1), w.domain.asked);

    // A chunk whose proof fails is kept out by its id, against its own
    // group, and goes when that group goes.
    w.codec.proof = .reject;
    const bad = labChunk(g, 2, 0);
    try testing.expect(!w.recv(2, bad));
    try testing.expect(w.node.seen_ids.contains(bad.cached_id) and !w.node.accepted(&g, 2));
    try testing.expectEqual(@as(usize, 1), w.penalties());
    const checked = w.codec.proofs_checked;
    try testing.expect(!w.recv(1, bad));
    try testing.expectEqual(checked, w.codec.proofs_checked);
    try w.node.endGroup(g, w.now);
    w.settle();
    try testing.expect(w.node.seen_ids.isEmpty());
}

test "a failure of level 1 is its sender's only against a group the domain told of" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    // An index the group does not have fails the check: of no group this
    // node knows, nobody is penalised and no id is kept.
    for (0..40) |tag| try testing.expect(!w.recv(1, labChunk(group(@intCast(tag)), 8, 0)));
    try testing.expect(w.node.seen_ids.isEmpty() and w.node.groups.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.penalties());
    // The domain's own refusal keeps nothing either.
    w.domain.rejects = true;
    try testing.expect(!w.recv(1, labChunk(group(1), 0, 0)));
    w.domain.rejects = false;
    w.domain.too_early = true;
    try testing.expect(!w.recv(1, labChunk(group(1), 0, 0)));
    try testing.expect(w.node.seen_ids.isEmpty() and w.node.groups.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.penalties());
    // And the chunk is taken once the domain takes its group.
    w.domain.too_early = false;
    try testing.expect(w.recv(1, labChunk(group(1), 0, 0)));
    try testing.expectEqual(@as(usize, 1), w.node.chunks.len());
}

test "a chunk a full table refuses is kept nowhere, told to nobody, and taken when room returns" {
    var config = support.smallConfig();
    config.capacities.max_stored_chunks = 2;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    try relate(&w, 2);
    const full = group(1);
    const g = group(2);
    for (0..2) |index| try testing.expect(w.recv(1, labChunk(full, @intCast(index), 0)));
    _ = w.take(1);
    _ = w.take(2);

    const refused = labChunk(g, 0, 0);
    try testing.expect(!w.recv(1, refused));
    // Neither stored nor counted, on any axis; not marked seen; nothing
    // of it forwarded, offered or acknowledged; nobody to blame.
    try testing.expect(!w.node.accepted(&g, 0) and !w.node.seen_ids.contains(refused.cached_id));
    try testing.expect(!w.node.groups.hasBits(&g, .received) and !w.node.groups.hasBits(&g, .mine));
    try testing.expect(w.node.groupState(&g) == null);
    try testing.expectEqual(@as(usize, 2), w.node.buffers_kept);
    const quiet = w.take(2);
    try testing.expectEqual(@as(usize, 0), quiet.chunks + quiet.offers + w.take(1).holdings);
    try testing.expectEqual(@as(usize, 0), w.penalties());
    try testing.expect(w.node.gossip_history.len() == 1);
    try expectCounted(&w);

    // Room returns, and a later copy is accepted and counts.
    try w.node.endGroup(full, w.now);
    w.settle();
    try testing.expect(w.recv(2, refused));
    try testing.expect(w.node.accepted(&g, 0) and w.node.groups.hasBit(&g, .received, 0));
    try testing.expect(w.take(2).held.has(0));
    try expectCounted(&w);
}

test "a chunk past index 63 is kept with its row for receipt bits, or not at all" {
    var config = support.smallConfig();
    config.capacities.max_wide_groups = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    w.codec.n = 100;
    w.codec.k = 100;
    const first = group(1);
    const second = group(2);
    try testing.expect(w.recv(1, labChunk(first, 70, 0)));
    try testing.expect(w.node.groups.hasBit(&first, .received, 70));
    // The one row is taken: a chunk of another group has no receipt bit
    // to be counted with, and is not stored.
    const waiting = labChunk(second, 70, 0);
    try testing.expect(!w.recv(1, waiting));
    try testing.expect(!w.node.accepted(&second, 70) and !w.node.seen_ids.contains(waiting.cached_id));
    try testing.expect(w.node.groupState(&second) == null);
    try expectCounted(&w);
    try w.node.endGroup(first, w.now);
    w.settle();
    try testing.expect(w.recv(1, waiting));
    try testing.expect(w.node.groups.hasBit(&second, .received, 70) and w.node.held(.init(second, 70)));
    try expectCounted(&w);
}

test "a chunk waits for its verdict, which is taken once" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.proof = .pending;
    const g = group(1);
    const good = labChunk(g, 0, 0);
    const forged = labChunk(g, 1, 0);
    try testing.expect(w.recv(1, good));
    // A second copy is not verified again, and its buffer not kept.
    try testing.expect(!w.recv(2, good));
    try testing.expect(w.recv(1, forged));
    // An index outside the group fails the inline check: never handed
    // out.
    try testing.expect(!w.recv(1, labChunk(g, 8, 0)));
    try testing.expectEqual(@as(usize, 1), w.penalties());
    // The group is known to be authentic and nothing more: it has no
    // state.
    try testing.expect(w.node.chunks.isEmpty() and w.node.groupState(&g) == null);
    try testing.expect(w.take(1).holdings == 0 and w.take(2).holdings == 0);
    try testing.expectEqual(@as(usize, 2), w.node.buffers_kept);

    // A verdict for a job the host was not given is not taken.
    const token = w.node.groups.token(&g).?;
    try testing.expect(!w.node.onValidated(w.node.slots.stamp(1), token, good, .accept, w.now, w.catalog()));
    try testing.expect(w.node.chunks.isEmpty());

    const first = w.node.popUnverified().?;
    const second = w.node.popUnverified().?;
    try testing.expect(w.node.popUnverified() == null);
    try testing.expect(first.peer.peerId() == 1 and first.chunk.index == 0 and second.chunk.index == 1);
    try testing.expect(w.node.onValidated(first.peer, first.token, first.chunk, .accept, w.now, w.catalog()));
    try testing.expect(!w.node.onValidated(second.peer, second.token, second.chunk, .reject, w.now, w.catalog()));
    try testing.expect(w.node.accepted(&g, 0) and !w.node.accepted(&g, 1));
    try testing.expect(w.node.verifying.isEmpty());
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept);
    try testing.expectEqual(@as(usize, 1), w.penalties());
    try testing.expectEqual(@as(usize, 0), w.node.accounts.ledger(.unverified).bytes);

    // Delivered twice: no effect, whatever it says.
    try testing.expect(!w.node.onValidated(first.peer, first.token, first.chunk, .reject, w.now, w.catalog()));
    try testing.expect(!w.node.onValidated(second.peer, second.token, second.chunk, .accept, w.now, w.catalog()));
    try testing.expect(w.node.accepted(&g, 0) and !w.node.accepted(&g, 1));
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept);
    try testing.expectEqual(@as(usize, 0), w.penalties());

    // The accepted chunk is told to its sender; the rejected one is seen,
    // so another copy of it is not verified again.
    try testing.expect(w.take(1).held.has(0));
    try testing.expect(!w.recv(2, forged));
    try testing.expect(w.node.popUnverified() == null);
    try expectCounted(&w);
}

test "a chunk the verification queue has no room for is dropped unseen, and taken when it comes again" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.proof = .pending;
    const g = group(1);
    const share = w.node.accounts.ledger(.unverified).limits.count_per_peer;
    for (0..share) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    // Past its node's share: not kept, not seen, and nobody to blame.
    const late = labChunk(g, 7, 0);
    try testing.expect(!w.recv(1, late));
    try testing.expect(!w.node.verifying.containsKey(late.cached_id) and !w.node.seen_ids.contains(late.cached_id));
    try testing.expectEqual(share, w.node.buffers_kept);
    try testing.expectEqual(@as(usize, 0), w.penalties());
    // Another node's share is its own.
    try testing.expect(w.recv(2, late));
    for (0..share + 1) |_| try testing.expect(w.verifyNext(.accept).?);
    try testing.expect(w.verifyNext(.accept) == null);
    try testing.expect(w.recv(1, labChunk(g, 6, 0)));
    try testing.expect(w.verifyNext(.accept).?);
    try testing.expectEqual(share + 2, w.node.chunks.len());
    try testing.expectEqual(@as(usize, 0), w.node.accounts.ledger(.unverified).count);
    try expectCounted(&w);
    w.node.accounts.assertSound();
}

test "a verdict for a connection that closed, or a group that ended, has no effect" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.proof = .pending;
    const g = group(1);
    const ended = group(2);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    try testing.expect(w.recv(2, labChunk(ended, 0, 0)));
    const closed = w.node.popUnverified().?;
    const late = w.node.popUnverified().?;

    // The connection closes and another takes its id: the verdict is not
    // the next one's.
    w.node.disconnectPeer(1, w.now);
    w.settle();
    try w.link(1);
    try testing.expect(w.node.slots.resolve(closed.peer) == null);
    try testing.expect(!w.node.onValidated(closed.peer, closed.token, closed.chunk, .reject, w.now, w.catalog()));
    try testing.expect(!w.node.seen_ids.contains(closed.chunk.cached_id));
    try testing.expectEqual(@as(usize, 0), w.penalties());

    // The group ends while the host has the job: the hold stays for the
    // verdict, which does not reopen the group, with its tombstone or
    // after it.
    try w.node.endGroup(ended, w.now);
    w.settle();
    try testing.expect(w.node.verifying.containsKey(late.chunk.cached_id));
    try testing.expect(!w.node.onValidated(late.peer, late.token, late.chunk, .accept, w.now, w.catalog()));
    try testing.expect(w.node.expired(&ended) and w.node.groups.get(&ended) == null);
    try testing.expect(w.node.chunks.isEmpty() and w.node.verifying.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.node.buffers_kept);
    try testing.expectEqual(@as(usize, 0), w.node.accounts.ledger(.unverified).bytes);

    // A later record of the group's id is another: a verdict under the
    // old one is not its.
    _ = w.advance(w.node.config.tombstone_ttl + 1, 1 << 20);
    w.beat();
    w.beat();
    try testing.expect(!w.node.expired(&ended));
    try testing.expect(w.recv(2, labChunk(ended, 1, 0)));
    const again = w.node.popUnverified().?;
    try testing.expect(again.token.generation != late.token.generation);
    try testing.expect(!w.node.onValidated(again.peer, late.token, again.chunk, .accept, w.now, w.catalog()));
    try testing.expect(w.node.chunks.isEmpty() and w.node.groupState(&ended) == null);
    w.node.accounts.assertSound();
}

test "nothing is done for a group past the domain's deadline" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    const g = group(1);
    w.domain.ends_at = w.now + 10;
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    w.codec.proof = .pending;
    try testing.expect(w.recv(1, labChunk(g, 1, 0)));
    const job = w.node.popUnverified().?;
    w.now += 11;
    w.node.tick(w.now);
    const checked = w.codec.proofs_checked;
    // A chunk, a verdict and a decode of it: none is taken.
    try testing.expect(!w.recv(1, labChunk(g, 2, 0)));
    try testing.expectEqual(checked, w.codec.proofs_checked);
    try testing.expect(!w.node.onValidated(job.peer, job.token, job.chunk, .accept, w.now, w.catalog()));
    try testing.expect(!w.node.accepted(&g, 1));
    // A group whose deadline has passed when its first chunk comes is not
    // taken up.
    try testing.expect(!w.recv(1, labChunk(group(2), 0, 0)));
    try testing.expect(w.node.groups.get(&group(2)) == null);
    w.beat();
    try testing.expect(w.node.groups.isEmpty());
}

test "a chunk whose group the domain cannot tell of yet waits, within its sender's share" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.domain.installed = @splat(9);
    w.domain.gate_open = false;
    const g = group(1);
    const share = w.node.accounts.ledger(.deferred).limits.count_per_peer;
    for (0..share) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 5)));
    // Past the share nothing is kept, and nobody is to blame.
    try testing.expect(!w.recv(1, labChunk(g, 7, 5)));
    try testing.expectEqual(share, w.node.pending.len);
    try testing.expectEqual(@as(usize, 0), w.penalties());
    try testing.expect(w.node.tiedToRoot(1, .init(g, 0)) and w.node.chunks.isEmpty());
    // Another sender's copy of one that waits ties it, and is not kept.
    try testing.expect(!w.recv(2, labChunk(g, 0, 5)));
    try testing.expect(w.node.tiedToRoot(2, .init(g, 0)));
    try testing.expectEqual(share, w.node.buffers_kept);

    // The domain can tell now: each is taken up once, the ties go, and
    // the sender tied to a chunk this node still lacks is an announcer.
    w.node.tie(2, g, 6);
    w.domain.installed = null;
    w.domain.gate_open = true;
    w.node.onGroupsAuthenticated(&.{g}, w.now, w.catalog());
    for (0..share) |index| try testing.expect(w.node.accepted(&g, @intCast(index)));
    try testing.expect(w.node.pending.isEmpty() and w.node.pending_ids.isEmpty());
    try testing.expect(w.node.tied.isEmpty() and w.node.tied_bits.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.node.slots.get(1).?.tie_count + w.node.slots.get(2).?.tie_count);
    try testing.expectEqual(share, w.node.buffers_kept);
    try testing.expectEqual(@as(usize, 0), w.node.accounts.ledger(.deferred).bytes);
    try testing.expect(w.asksOf(2, g).has(6));
    try expectCounted(&w);
}

test "a validated header resumes its deferred chunks" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    const cell = group(1);
    const other = group(2);
    w.domain.installed = @splat(9);
    w.domain.cells = &.{cell};
    try testing.expect(w.recv(1, labChunk(cell, 0, 5)));
    try testing.expect(w.recv(1, labChunk(other, 0, 5)));
    try testing.expectEqual(@as(usize, 2), w.node.pending.len);
    w.domain.header_validated = true;
    w.node.onGroupsAuthenticated(&.{cell}, w.now, w.catalog());
    try testing.expect(w.node.accepted(&cell, 0));
    try testing.expectEqual(@as(usize, 1), w.node.pending.len);
    try testing.expectEqual(@as(usize, 1), w.node.pending_ids.len());
    try testing.expect(!w.node.tiedToRoot(1, .init(cell, 0)) and w.node.tiedToRoot(1, .init(other, 0)));
}

test "a chunk that waited from a peer that left can still come from another" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.domain.installed = @splat(9);
    const g = group(1);
    const waiting = labChunk(g, 0, 5);
    try testing.expect(w.recv(1, waiting));
    w.node.disconnectPeer(1, w.now);
    // The domain tells of the group before the tables are cleared: the
    // chunk of the connection that closed is not taken up.
    w.domain.installed = null;
    w.node.onGroupsAuthenticated(&.{g}, w.now, w.catalog());
    try testing.expect(w.node.chunks.isEmpty() and w.node.pending.isEmpty());
    w.settle();
    try testing.expect(w.node.popRelease() != null and w.node.buffers_kept == 0);
    try testing.expect(w.recv(2, waiting));
    try testing.expect(w.node.accepted(&g, 0));
}

test "a duplicate is settled by its head, and no id is taken from a head" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const held = group(1);
    const waiting = group(2);
    try testing.expect(w.recv(1, labChunk(held, 0, 5)));
    _ = w.take(2);
    const catalog = w.catalog();
    try testing.expect(!w.node.onChunkHead(2, &held, 0, null, w.now, catalog));
    try testing.expect(w.take(2).holdings == 1);
    try testing.expect(w.node.onChunkHead(2, &held, 1, null, w.now, catalog));
    var other = held;
    other.type_id = object_type + 1;
    try testing.expect(!w.node.onChunkHead(2, &other, 1, null, w.now, catalog));

    w.domain.installed = @splat(9);
    const deferred = labChunk(waiting, 0, 5);
    try testing.expect(w.recv(1, deferred));
    try testing.expect(!w.node.onChunkHead(1, &waiting, 0, null, w.now, catalog));
    try testing.expect(w.node.onChunkHead(2, &waiting, 0, null, w.now, catalog));
    // The id a head names is not checked against any frame: the body is
    // read, and ties its sender once it has passed the check.
    try testing.expect(w.node.onChunkHead(2, &waiting, 0, &deferred.cached_id, w.now, catalog));
    try testing.expect(!w.node.tiedToRoot(2, .init(waiting, 0)));
    try testing.expect(!w.recv(2, deferred));
    try testing.expect(w.node.tiedToRoot(2, .init(waiting, 0)));
}

test "groups that peers only name have their own room" {
    var config = support.smallConfig();
    config.max_pending_groups = 8;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 4);
    const max_groups = w.node.config.capacities.max_groups;
    for (1..5) |peer| {
        for (0..8) |tag| w.offer(peer, group(@intCast(peer * 20 + tag)), support.allBits(8));
    }
    try testing.expectEqual(max_groups, w.node.groups.len());
    try testing.expectEqual(@as(usize, 0), w.node.groups.openCount());
    for (0..10) |tag| try testing.expect(w.recv(1, labChunk(group(@intCast(200 + tag)), 0, 0)));
    try testing.expectEqual(@as(usize, 10), w.node.groups.openCount());
    try testing.expectEqual(@as(usize, 10), w.node.chunks.len());
}

test "a group decodes at K, once, and its rebuilt chunks are stored, served and pushed" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    try relate(&w, 2);
    _ = try w.node.push_in.insert(.{ 1, object_type, 0, 0 });
    w.codec.n = 8;
    w.codec.k = 4;
    const g = group(1);
    // A standing request and a probe of our claim come while we decode.
    w.want(3, .initStanding(g, .singleton(7)));
    for (0..4) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
    try testing.expect(w.take(1).claim_all);
    _ = w.take(2);
    _ = w.take(3);
    try testing.expect(w.node.gated(.init(g, 5)));
    // A peer that enters the relation with nothing of the group.
    try w.link(4);
    try relate(&w, 4);

    const job = w.node.popDecodeJob().?;
    try testing.expectEqual(@as(usize, 4), job.chunks.len);
    try testing.expect(job.shape.n == 8 and job.shape.k == 4);
    var rebuilt: [8]Chunk = undefined;
    for (&rebuilt, 0..) |*made, index| made.* = labChunk(g, @intCast(index), 0);
    const object: support.TestBuffer = .{ .tag = 7, .size = 16 };
    const catalog = w.catalog();

    // A result under another record, or for a group not decoding, is not
    // taken.
    var stale = job.token;
    stale.generation += 1;
    try testing.expect(!(try w.node.onDecoded(stale, object, &rebuilt, w.now, catalog)).taken);
    const kept_before = w.node.buffers_kept;
    const decoded = try w.node.onDecoded(job.token, object, &rebuilt, w.now, catalog);
    try testing.expect(decoded.taken and decoded.object);
    try testing.expect(decoded.chunks.eql(&Bitmap.fromIndices(&.{ 4, 5, 6, 7 })));
    try testing.expectEqual(kept_before + 5, w.node.buffers_kept);
    try testing.expectEqual(types.GroupState.complete, w.node.groupState(&g).?);
    try testing.expectEqual(@as(usize, 8), w.node.chunks.len());
    try testing.expect(w.node.groups.bits(&g, .rebuilt).?.eql(&Bitmap.fromIndices(&.{ 4, 5, 6, 7 })));
    try expectCounted(&w);
    // Delivered twice: nothing is taken, and nothing is delivered again.
    const twice = try w.node.onDecoded(job.token, object, &rebuilt, w.now, catalog);
    try testing.expect(!twice.taken and !twice.object and twice.chunks.isEmpty());
    const delivery = w.node.popDelivery().?;
    try testing.expect(delivery.group.eql(&g) and delivery.object.tag == 7);
    try testing.expect(w.node.popDelivery() == null and w.node.popDecodeJob() == null);

    // The standing request is answered with the rebuilt chunk, and the
    // relation is repaired up to what it lacks to decode.
    var answered: usize = 0;
    for (0..64) |_| {
        const entry = switch (w.next(3)) {
            .send => |entry| entry,
            .again => continue,
            .wait, .empty => break,
        };
        if (entry.chunk) |*sent| answered += @intFromBool(entry.solicited and sent.index == 7);
    }
    try testing.expectEqual(@as(usize, 1), answered);
    // One that was pushed what it takes to decode is pushed no more.
    try testing.expectEqual(@as(usize, 0), w.take(2).chunks);
    try testing.expect(w.take(4).chunks > 0);
}

test "a decode result with no room is refused whole, and taken once there is room" {
    var config = support.smallConfig();
    config.capacities.max_deliveries = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    w.codec.n = 4;
    w.codec.k = 2;
    const first = group(1);
    const second = group(2);
    for ([_]GroupId{ first, second }) |g| {
        for (0..2) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    }
    try testing.expect(w.decodeNext().?.object);
    const job = w.node.popDecodeJob().?;
    var rebuilt: [4]Chunk = undefined;
    for (&rebuilt, 0..) |*made, index| made.* = labChunk(second, @intCast(index), 0);
    const object: support.TestBuffer = .{ .tag = 7, .size = 16 };
    const kept = w.node.buffers_kept;
    try testing.expectError(error.Full, w.node.onDecoded(job.token, object, &rebuilt, w.now, w.catalog()));
    try testing.expectEqual(kept, w.node.buffers_kept);
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&second).?);
    try testing.expectEqual(@as(usize, 2 + 4), w.node.chunks.len());
    _ = w.node.popDelivery().?;
    try testing.expect((try w.node.onDecoded(job.token, object, &rebuilt, w.now, w.catalog())).object);
    try expectCounted(&w);
}

test "a group that fails level 2 is dropped: nothing of it is stored, served or forwarded again" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    try relate(&w, 2);
    w.codec.n = 4;
    w.codec.k = 2;
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    try testing.expectEqual(@as(usize, 1), w.node.gossip_history.len());
    w.node.announce(2, g, .singleton(0), w.catalog());
    try testing.expect(w.recv(1, labChunk(g, 1, 0)));
    const job = w.node.popDecodeJob().?;
    const decoded = try w.node.onDecoded(job.token, null, &.{}, w.now, w.catalog());
    try testing.expect(decoded.taken and !decoded.object);
    try testing.expectEqual(types.GroupState.invalid, w.node.groupState(&g).?);
    try testing.expectEqual(@as(usize, 0), w.node.gossip_history.len());
    // What waited of it is not written; a chunk of it is not acted on;
    // an ask for it is not answered.
    const quiet = w.take(2);
    try testing.expectEqual(@as(usize, 0), quiet.chunks + quiet.offers);
    try testing.expect(!w.recv(1, labChunk(g, 2, 0)));
    try testing.expect(!w.node.accepted(&g, 2) and !w.node.accepted(&g, 0));
    w.want(2, .initDirect(g, .singleton(0)));
    try testing.expectEqual(@as(usize, 0), w.take(2).chunks);
    try testing.expectEqual(@as(usize, 0), w.node.gossip_history.len());
    // A result for it now is not taken.
    try testing.expect(!(try w.node.onDecoded(job.token, null, &.{}, w.now, w.catalog())).taken);
}

test "one chunk fills its column and its row, with one buffer between them" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.n = 4;
    w.codec.k = 2;
    const row = group(9);
    w.codec.cross_group = row;
    w.domain.shaped = row;
    const column = group(1);
    const cell = labChunk(column, 3, 0);
    try testing.expect(w.recv(1, cell));
    for ([_]GroupId{ column, row }) |g| {
        try testing.expect(w.node.accepted(&g, 3) and w.node.groups.hasBit(&g, .received, 3));
        try testing.expectEqual(types.GroupState.collecting, w.node.groupState(&g).?);
        try testing.expect(w.node.resolveChunk(&g, 3).?.frame.tag == cell.frame.tag);
    }
    try testing.expectEqual(@as(usize, 2), w.node.chunks.len());
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept);
    try testing.expectEqual(@as(u32, 1), w.node.shared.get(cell.cached_id).?.*);
    try expectCounted(&w);
    // A cell of another column completes the row, which decodes.
    try testing.expect(w.recv(1, labChunk(group(2), 2, 0)));
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&row).?);
    try testing.expectEqual(types.GroupState.collecting, w.node.groupState(&column).?);

    // The buffer goes back once, with the last place that held it.
    try w.node.endGroup(column, w.now);
    w.settle();
    try testing.expect(w.node.popRelease() == null);
    try testing.expect(w.node.resolveChunk(&row, 3) != null and !w.node.shared.containsKey(cell.cached_id));
    try w.node.endGroup(row, w.now);
    w.settle();
    var released: usize = 0;
    while (w.node.popRelease()) |_| released += 1;
    try testing.expectEqual(@as(usize, 1), released);
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept);
    try testing.expectEqual(@as(usize, 1), w.node.chunks.len());
}

test "a second id for an index received is acknowledged and not forwarded; one held only as rebuilt is" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    for (1..4) |peer| try relate(&w, peer);
    w.codec.n = 4;
    w.codec.k = 2;
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 1)));
    try testing.expect(w.take(2).chunks == 1 and w.take(3).chunks == 1);
    _ = w.take(1);
    try testing.expect(!w.recv(2, labChunk(g, 0, 2)));
    try testing.expect(w.take(2).held.has(0));
    const quiet = w.take(3);
    try testing.expectEqual(@as(usize, 0), quiet.chunks + quiet.offers);
    try testing.expect(w.node.seen_ids.contains(labChunk(g, 0, 2).cached_id));
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept);

    // An index held only as rebuilt is forwarded when it is received.
    try testing.expect(w.recv(1, labChunk(g, 1, 1)));
    try testing.expect(w.decodeNext().?.object);
    for (1..4) |peer| _ = w.take(peer);
    try testing.expect(w.node.groups.hasBit(&g, .rebuilt, 2) and !w.node.groups.hasBit(&g, .received, 2));
    try testing.expect(!w.recv(1, labChunk(g, 2, 3)));
    const second = w.take(2);
    const third = w.take(3);
    try testing.expect(second.chunks + second.offers + third.chunks + third.offers > 0);
    try expectCounted(&w);
}

test "a projected index no bitmap can name is dropped, and the group completes" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    w.codec.stray_index = 5000;
    const g = group(1);
    for (0..8) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
    try testing.expect(!w.node.chunks.containsKey(.{ g, 5000 }));
    // An index the group does not have is no place either.
    w.codec.stray_index = 9;
    try testing.expect(w.recv(1, labChunk(group(2), 0, 0)));
    try testing.expect(!w.node.chunks.containsKey(.{ group(2), 9 }));
    try expectCounted(&w);
}

test "a group expires and leaves a tombstone, which goes in its turn" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    var rpc: World.NodeType.Rpc = .{};
    try rpc.haves.push(.initOffer(g, support.allBits(8)));
    try rpc.haves.push(.initHolding(g, .singleton(3), false, false));
    _ = w.frame(2, &rpc);
    try testing.expect(!w.node.offers.isEmpty() and !w.node.seen_ids.isEmpty());
    w.node.start(w.now);

    // Short of the lifetime: still there.
    _ = w.advance(w.node.config.group_ttl - types.seconds(1), 1 << 20);
    w.settle();
    try testing.expectEqual(types.GroupState.collecting, w.node.groupState(&g).?);
    w.beat();
    w.beat();
    w.beat();
    try testing.expect(w.node.expired(&g) and w.node.groupState(&g) == null);
    const node = &w.node;
    try testing.expect(node.chunks.isEmpty() and node.known_id.isEmpty() and node.groups.isEmpty());
    try testing.expect(node.offers.isEmpty() and node.pairs.isEmpty() and node.tried.isEmpty());
    try testing.expect(node.asked_at.isEmpty() and node.promises.isEmpty() and node.seen_ids.isEmpty());
    try testing.expect(node.holders.isEmpty() and node.retry_armed.isEmpty());
    try testing.expectEqual(@as(u32, 0), node.accounts.count(2, .offers) + node.accounts.count(2, .asked));
    try testing.expect(node.popRelease() != null and node.buffers_kept == 0);

    // Expired for good: a chunk, an offer and a holding of it are
    // ignored.
    try testing.expect(!w.recv(1, labChunk(g, 1, 0)));
    _ = w.frame(2, &rpc);
    try testing.expect(node.chunks.isEmpty() and node.offers.isEmpty() and node.groups.isEmpty());
    try testing.expect(node.pairs.isEmpty());

    _ = w.advance(w.node.config.tombstone_ttl + types.seconds(1), 1 << 20);
    w.settle();
    w.beat();
    try testing.expect(!w.node.expired(&g) and w.node.tombstones.isEmpty());
}

test "the domain ends a group and its deferred chunks" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    w.domain.installed = @splat(9);
    const held = group(1);
    const waiting = group(2);
    const other = group(3);
    try testing.expect(w.recv(1, labChunk(held, 0, 9)));
    try testing.expect(w.recv(1, labChunk(waiting, 0, 5)));
    try testing.expect(w.recv(1, labChunk(other, 0, 5)));
    try testing.expectEqual(@as(usize, 2), w.node.pending.len);
    for ([_]GroupId{ held, waiting }) |g| try w.node.endGroup(g, w.now);
    try testing.expect(w.node.groupState(&held) == null);
    try testing.expect(w.node.expired(&held) and w.node.expired(&waiting));
    // Ended, a chunk that waited is not taken up, though the domain now
    // tells of its group.
    w.domain.installed = @splat(5);
    w.node.onGroupsAuthenticated(&.{waiting}, w.now, w.catalog());
    try testing.expect(w.node.chunks.len() <= 1 and !w.node.accepted(&waiting, 0));
    w.settle();
    try testing.expectEqual(@as(usize, 1), w.node.pending.len);
    try testing.expectEqual(@as(usize, 1), w.node.pending_ids.len());

    // A chunk waiting for a group nothing ends goes `GROUP_TTL` after it
    // came.
    w.domain.installed = @splat(9);
    w.node.start(w.now);
    _ = w.advance(w.node.config.group_ttl + types.seconds(1), 1 << 20);
    w.settle();
    w.beat();
    try testing.expect(w.node.pending.isEmpty() and w.node.pending_ids.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.node.accounts.ledger(.deferred).bytes);
    w.node.accounts.assertSound();
}

test "a deadline ends a group and bounds its tombstone" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    w.domain.installed = @splat(9);
    const ttl = w.node.config.group_ttl;
    try testing.expect(w.node.config.tombstone_ttl <= ttl);
    w.node.start(w.now);
    w.domain.ends_at = w.now + 4 * ttl;
    const ended = group(1);
    const waiting = group(2);
    try testing.expect(w.recv(1, labChunk(ended, 0, 9)));
    try w.node.endGroup(ended, w.now);
    _ = w.advance(2 * ttl, 1 << 20);
    w.settle();
    w.beat();
    // Kept out until its deadline, longer than `tombstone_ttl`.
    try testing.expect(w.node.expired(&ended));

    w.domain.ends_at = w.now + types.seconds(2);
    const held = group(3);
    try testing.expect(w.recv(1, labChunk(held, 0, 9)));
    try testing.expect(w.recv(1, labChunk(waiting, 0, 5)));
    try testing.expectEqual(types.GroupState.collecting, w.node.groupState(&held).?);
    try testing.expectEqual(@as(usize, 1), w.node.pending.len);
    _ = w.advance(types.seconds(3), 1 << 20);
    w.settle();
    w.beat();
    w.beat();
    try testing.expect(w.node.groupState(&held) == null);
    try testing.expect(w.node.chunks.isEmpty() and w.node.pending.isEmpty() and w.node.pending_ids.isEmpty());
    // Past its deadline a group needs no tombstone: nothing of it is
    // taken.
    try testing.expect(!w.node.expired(&held) and w.node.expired(&ended));
    try testing.expect(!w.recv(1, labChunk(held, 1, 9)));
    try testing.expect(w.node.groups.isEmpty());

    w.domain.ends_at = null;
    _ = w.advance(2 * ttl, 1 << 20);
    w.settle();
    w.beat();
    try testing.expect(w.node.tombstones.isEmpty());
}

test "groups end in steps of any budget, and a lap of the pass is finished before the next begins" {
    var config = support.smallConfig();
    config.group_ttl = 3 * config.heartbeat;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    w.domain.installed = @splat(9);
    for (0..12) |tag| try testing.expect(w.recv(1, labChunk(group(@intCast(tag)), 0, 9)));
    for (0..3) |index| try testing.expect(w.recv(1, labChunk(group(40), @intCast(index), 5)));
    try testing.expectEqual(@as(usize, 12), w.node.groups.openCount());
    w.node.start(w.now);
    _ = w.advance(4 * w.node.config.heartbeat, 0);
    var steps: usize = 0;
    for (0..100_000) |_| {
        steps += 1;
        const more = w.advance(0, 2);
        try testing.expect(w.node.upkeep.groups_phase < 3);
        if (!more.upkeep and !more.reclaiming and !more.due) break;
    }
    try testing.expect(steps > 12);
    try testing.expect(w.node.groups.isEmpty() and w.node.chunks.isEmpty() and w.node.pending.isEmpty());
    try testing.expectEqual(@as(usize, 12), w.node.tombstones.len());
    var released: usize = 0;
    while (w.node.popRelease()) |_| released += 1;
    try testing.expectEqual(@as(usize, 15), released);
    try testing.expectEqual(@as(usize, 0), w.node.buffers_kept);
}
