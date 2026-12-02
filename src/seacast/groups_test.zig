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
    w.node.auditBuffers();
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
    try testing.expect(w.node.rejected_ids.containsKey(bad.cached_id) and !w.node.accepted(&g, 2));
    try testing.expect(!w.node.seen_ids.contains(bad.cached_id));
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
    // The domain's own refusal keeps nothing either: its no is the
    // sender's, with no id kept against a group it did not tell of, and
    // its "not yet" is nobody's.
    w.domain.rejects = true;
    try testing.expect(!w.recv(1, labChunk(group(1), 0, 0)));
    try testing.expectEqual(types.PenaltyReason.invalid_chunk_level1, w.node.popPenalty().?.reason);
    try testing.expectEqual(@as(usize, 0), w.penalties());
    w.domain.rejects = false;
    w.domain.too_early = true;
    try testing.expect(!w.recv(1, labChunk(group(1), 0, 0)));
    try testing.expect(w.node.seen_ids.isEmpty() and w.node.rejected_ids.isEmpty() and w.node.groups.isEmpty());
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

    // A verdict for a job the host was not given is not taken: one that
    // still waits in the line, and one the node never made.
    const queued = w.node.verifying.get(good.cached_id).?.*;
    const not_out: types.JobToken = .{ .node = w.node.instance, .slot = queued, .generation = w.node.verify_jobs.buf[queued].generation };
    try testing.expectEqual(types.Validated.stale, w.node.onValidated(not_out, .accept, w.now, w.catalog()));
    try testing.expectEqual(types.Validated.stale, w.node.onValidated(.{ .node = w.node.instance, .slot = 999, .generation = 1 }, .accept, w.now, w.catalog()));
    try testing.expect(w.node.chunks.isEmpty());
    try testing.expectEqual(@as(usize, 2), w.node.buffers_kept);

    const first = w.node.popUnverified().job;
    const second = w.node.popUnverified().job;
    try testing.expect(w.node.popUnverified() == .empty);
    try testing.expect(first.peer.peerId() == 1 and first.chunk.index == 0 and second.chunk.index == 1);
    try testing.expect(first.job.generation != second.job.generation);
    try testing.expectEqual(types.Validated.kept, w.node.onValidated(first.job, .accept, w.now, w.catalog()));
    try testing.expectEqual(types.Validated.returned, w.node.onValidated(second.job, .reject, w.now, w.catalog()));
    try testing.expect(w.node.accepted(&g, 0) and !w.node.accepted(&g, 1));
    try testing.expect(w.node.verifying.isEmpty());
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept);
    try testing.expectEqual(@as(usize, 1), w.penalties());
    try testing.expectEqual(@as(usize, 0), w.node.accounts.ledger(.unverified).bytes);

    // Delivered twice: no effect, whatever it says, and no buffer changes
    // hands.
    try testing.expectEqual(types.Validated.stale, w.node.onValidated(first.job, .reject, w.now, w.catalog()));
    try testing.expectEqual(types.Validated.stale, w.node.onValidated(second.job, .accept, w.now, w.catalog()));
    try testing.expect(w.node.accepted(&g, 0) and !w.node.accepted(&g, 1));
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept);
    try testing.expectEqual(@as(usize, 0), w.penalties());

    // The accepted chunk is told to its sender; the rejected one is seen,
    // so another copy of it is not verified again.
    try testing.expect(w.take(1).held.has(0));
    try testing.expect(!w.recv(2, forged));
    try testing.expect(w.node.popUnverified() == .empty);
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
    const closed = w.node.popUnverified().job;
    const late = w.node.popUnverified().job;

    // The connection closes and another takes its id: the verdict is not
    // the next one's.
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    w.settle();
    try w.link(1);
    try testing.expect(w.node.slots.resolve(closed.peer) == null);
    // The node cancelled the job as it cleared its tables of the
    // connection: the verdict is stale, and is the host's word that the
    // job's worker has stopped.
    try testing.expect(std.meta.eql(w.node.popCancelled().?.verify, closed.job));
    try testing.expectEqual(types.Validated.stale, w.node.onValidated(closed.job, .reject, w.now, w.catalog()));
    try testing.expect(!w.node.onCancelled(.{ .verify = closed.job }));
    try testing.expect(w.node.popRelease() != null);
    try testing.expect(!w.node.seen_ids.contains(closed.chunk.cached_id));
    try testing.expect(!w.node.rejected_ids.containsKey(closed.chunk.cached_id));
    try testing.expectEqual(@as(usize, 0), w.penalties());

    // The group ends while the host has the job: the job is cancelled,
    // and its verdict does not reopen the group, with its tombstone or
    // after it.
    try w.node.endGroup(ended, w.now);
    w.settle();
    try testing.expect(!w.node.verifying.containsKey(late.chunk.cached_id));
    try testing.expect(std.meta.eql(w.node.popCancelled().?.verify, late.job));
    try testing.expectEqual(types.Validated.stale, w.node.onValidated(late.job, .accept, w.now, w.catalog()));
    try testing.expect(!w.node.onCancelled(.{ .verify = late.job }));
    try testing.expect(w.node.popRelease() != null);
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
    const again = w.node.popUnverified().job;
    try testing.expect(again.token.generation != late.token.generation);
    try testing.expectEqual(types.Validated.stale, w.node.onValidated(late.job, .accept, w.now, w.catalog()));
    try testing.expect(w.node.chunks.isEmpty() and w.node.groupState(&ended) == null);
    try testing.expectEqual(types.Validated.kept, w.node.onValidated(again.job, .accept, w.now, w.catalog()));
    try testing.expect(w.node.accepted(&ended, 1));
    w.node.auditBuffers();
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
    const job = w.node.popUnverified().job;
    w.now += 11;
    w.node.tick(w.now);
    const checked = w.codec.proofs_checked;
    // A chunk, a verdict and a decode of it: none is taken.
    try testing.expect(!w.recv(1, labChunk(g, 2, 0)));
    try testing.expectEqual(checked, w.codec.proofs_checked);
    try testing.expectEqual(types.Validated.returned, w.node.onValidated(job.job, .accept, w.now, w.catalog()));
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
    try testing.expectEqual(share, w.node.pending.len());
    try testing.expectEqual(@as(usize, 0), w.penalties());
    try testing.expect(w.node.tiedToRoot(1, .init(g, 0)) and w.node.chunks.isEmpty());
    // Another sender's copy of one that waits ties it, and is not kept.
    try testing.expect(!w.recv(2, labChunk(g, 0, 5)));
    try testing.expect(w.node.tiedToRoot(2, .init(g, 0)));
    try testing.expectEqual(share, w.node.buffers_kept);

    // The domain can tell now: each is taken up once, the ties go, and
    // the sender tied to a chunk this node still lacks is an announcer.
    w.node.tie(2, g, 6, null);
    w.domain.installed = null;
    w.domain.gate_open = true;
    try w.node.onGroupsAuthenticated(&.{g}, w.now, w.catalog());
    for (0..share) |index| try testing.expect(w.node.accepted(&g, @intCast(index)));
    try testing.expect(w.node.pending.isEmpty());
    try testing.expect(w.node.tied.isEmpty() and w.node.tied_of.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .ties) + w.node.accounts.count(2, .ties));
    try testing.expectEqual(share, w.node.buffers_kept);
    try testing.expectEqual(@as(usize, 0), w.node.accounts.ledger(.deferred).bytes);
    try testing.expect(w.asksOf(2, g).has(6));
    try expectCounted(&w);
}

test "a tie's release unparks its sender, and takes no other record of how its node did" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    w.domain.installed = @splat(9);
    w.domain.gate_open = false;
    const g = group(1);
    const until = w.now + w.node.config.park_ttl;
    for (1..4) |peer| w.node.tie(peer, g, @intCast(peer - 1), null);
    try testing.expect(w.node.putPark(.{ w.policy.nodeId(1), g }, .{ .state = .parked, .until = until }));
    try testing.expect(w.node.putPark(.{ w.policy.nodeId(2), g }, .{ .state = .proven, .until = until }));
    try testing.expect(w.node.putPark(.{ w.policy.nodeId(3), g }, .{ .state = .asked, .until = until }));
    try w.node.asked_parked.insert(.{ g, 0 }, 1);
    try testing.expect(w.node.parked(1, &g, w.now));

    w.domain.installed = null;
    w.domain.gate_open = true;
    try w.node.onGroupsAuthenticated(&.{g}, w.now, w.catalog());
    try testing.expect(w.node.tied.isEmpty());
    // The park was for a chunk that waited on this node: it goes, with
    // its charge and with the mark of the ask made while it stood.
    try testing.expect(!w.node.parked(1, &g, w.now));
    try testing.expect(w.node.kept_parks.get(.{ w.policy.nodeId(1), g }) == null);
    try testing.expectEqual(@as(u32, 0), w.node.accounts.countNode(w.policy.nodeId(1), .parks));
    try testing.expect(!w.node.asked_parked.contains(.{ g, 0 }, 1));
    // A node that proved itself, and one that was asked and has yet to
    // answer, are on record as before.
    try testing.expect(w.node.kept_parks.get(.{ w.policy.nodeId(2), g }).?.state == .proven);
    try testing.expect(w.node.kept_parks.get(.{ w.policy.nodeId(3), g }).?.state == .asked);
    // Each is an announcer of what it sent.
    for (1..4) |peer| try testing.expect(w.node.offers.get(.init(g, @intCast(peer - 1))).?.contains(peer));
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
    try testing.expectEqual(@as(usize, 2), w.node.pending.len());
    w.domain.header_validated = true;
    try w.node.onGroupsAuthenticated(&.{cell}, w.now, w.catalog());
    try testing.expect(w.node.accepted(&cell, 0));
    try testing.expectEqual(@as(usize, 1), w.node.pending.len());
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
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    // The domain tells of the group before the tables are cleared: the
    // chunk of the connection that closed is not taken up.
    w.domain.installed = null;
    try w.node.onGroupsAuthenticated(&.{g}, w.now, w.catalog());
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
    try testing.expect(!w.node.onChunkHead(w.node.slots.stamp(2), &held, 0, null, w.now, catalog));
    try testing.expect(w.take(2).holdings == 1);
    try testing.expect(w.node.onChunkHead(w.node.slots.stamp(2), &held, 1, null, w.now, catalog));
    var other = held;
    other.type_id = object_type + 1;
    try testing.expect(!w.node.onChunkHead(w.node.slots.stamp(2), &other, 1, null, w.now, catalog));

    w.domain.installed = @splat(9);
    const deferred = labChunk(waiting, 0, 5);
    try testing.expect(w.recv(1, deferred));
    try testing.expect(!w.node.onChunkHead(w.node.slots.stamp(1), &waiting, 0, null, w.now, catalog));
    try testing.expect(w.node.onChunkHead(w.node.slots.stamp(2), &waiting, 0, null, w.now, catalog));
    // The id a head names is not checked against any frame: the body is
    // read, and ties its sender once it has passed the check.
    try testing.expect(w.node.onChunkHead(w.node.slots.stamp(2), &waiting, 0, &deferred.cached_id, w.now, catalog));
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

    const job = w.node.popDecodeJob(&w.inputs).?;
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
    try testing.expect(delivery.token.group.eql(&g) and delivery.object.tag == 7);
    try testing.expect(w.node.popDelivery() == null and w.node.popDecodeJob(&w.inputs) == null);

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
    const job = w.node.popDecodeJob(&w.inputs).?;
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
    const job = w.node.popDecodeJob(&w.inputs).?;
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
    try testing.expectEqual(@as(u32, 2), w.node.stored.get(cell.cached_id).?.places);
    w.node.auditBuffers();
    try expectCounted(&w);
    // A cell of another column completes the row, which decodes.
    try testing.expect(w.recv(1, labChunk(group(2), 2, 0)));
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&row).?);
    try testing.expectEqual(types.GroupState.collecting, w.node.groupState(&column).?);

    // The buffer goes back once, with the last place that held it.
    try w.node.endGroup(column, w.now);
    w.settle();
    try testing.expect(w.node.popRelease() == null);
    try testing.expect(w.node.resolveChunk(&row, 3) != null);
    try testing.expectEqual(@as(u32, 1), w.node.stored.get(cell.cached_id).?.places);
    w.node.auditBuffers();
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
    try testing.expect(node.reserved.isEmpty() and node.promises.isEmpty() and node.seen_ids.isEmpty());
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
    try testing.expectEqual(@as(usize, 2), w.node.pending.len());
    for ([_]GroupId{ held, waiting }) |g| try w.node.endGroup(g, w.now);
    try testing.expect(w.node.groupState(&held) == null);
    try testing.expect(w.node.expired(&held) and w.node.expired(&waiting));
    // Ended, a chunk that waited is not taken up, though the domain now
    // tells of its group.
    w.domain.installed = @splat(5);
    try w.node.onGroupsAuthenticated(&.{waiting}, w.now, w.catalog());
    try testing.expect(w.node.chunks.len() <= 1 and !w.node.accepted(&waiting, 0));
    w.settle();
    try testing.expectEqual(@as(usize, 1), w.node.pending.len());

    // A chunk waiting for a group nothing ends goes `GROUP_TTL` after it
    // came.
    w.domain.installed = @splat(9);
    w.node.start(w.now);
    _ = w.advance(w.node.config.group_ttl + types.seconds(1), 1 << 20);
    w.settle();
    w.beat();
    try testing.expect(w.node.pending.isEmpty());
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
    try testing.expectEqual(@as(usize, 1), w.node.pending.len());
    _ = w.advance(types.seconds(3), 1 << 20);
    w.settle();
    w.beat();
    w.beat();
    try testing.expect(w.node.groupState(&held) == null);
    try testing.expect(w.node.chunks.isEmpty() and w.node.pending.isEmpty());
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
        try testing.expect(w.node.upkeep.groups_phase < 5);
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

test "one buffer is kept of a chunk's id, whatever places hold it and whatever is published over them" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    const column = group(1);
    const row = group(9);
    w.codec.cross_group = row;
    w.codec.stray_index = 5;
    w.domain.shaped = row;
    w.domain.shape = .{ .n = 8, .k = 8 };
    var cell = labChunk(column, 3, 0);
    cell.frame.tag = 0xa;
    try testing.expect(w.recv(1, cell));
    try testing.expectEqual(@as(usize, 3), w.node.chunks.len());
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept);
    try testing.expectEqual(@as(u32, 3), w.node.stored.get(cell.cached_id).?.places);
    w.node.auditBuffers();

    // The same chunk published under another handle: the node takes the
    // handle and gives it straight back, and every place keeps the first.
    var shard = cell;
    shard.frame.tag = 0xb;
    try w.node.publish(column, .{ .n = 8, .k = 8 }, &.{shard}, w.now, w.catalog());
    w.node.auditBuffers();
    try testing.expectEqual(@as(u32, 0xb), w.node.popRelease().?.tag);
    try testing.expect(w.node.popRelease() == null);
    for ([_]types.GroupIndex{ .{ column, 3 }, .{ column, 5 }, .{ row, 3 } }) |place| {
        try testing.expectEqual(@as(u32, 0xa), w.node.chunks.get(place).?.frame.tag);
    }
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept);

    // The places go in any order: the buffer comes back once, with the
    // last of them.
    try w.node.endGroup(column, w.now);
    w.settle();
    w.node.auditBuffers();
    try testing.expect(w.node.popRelease() == null);
    try w.node.endGroup(row, w.now);
    w.settle();
    try testing.expectEqual(@as(u32, 0xa), w.node.popRelease().?.tag);
    try testing.expect(w.node.popRelease() == null);
    try testing.expectEqual(@as(usize, 0), w.node.buffers_kept);
    w.node.auditBuffers();
}

test "a verdict is the job's whose token it bears: an old one settles no later job of the same chunk" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.proof = .pending;
    const g = group(1);
    const chunk = labChunk(g, 0, 0);
    try testing.expect(w.recv(1, chunk));
    const first = w.node.popUnverified().job;
    try testing.expectEqual(types.Validated.returned, w.node.onValidated(first.job, .ignore, w.now, w.catalog()));
    try testing.expectEqual(@as(usize, 0), w.node.buffers_kept);

    // The chunk comes again, and is handed out again: in the same place,
    // under another number.
    try testing.expect(w.recv(2, chunk));
    const second = w.node.popUnverified().job;
    try testing.expectEqual(first.job.slot, second.job.slot);
    try testing.expect(first.job.generation != second.job.generation);
    try testing.expectEqual(types.Validated.stale, w.node.onValidated(first.job, .accept, w.now, w.catalog()));
    try testing.expect(w.node.verifying.containsKey(chunk.cached_id) and w.node.chunks.isEmpty());
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept);
    w.node.auditBuffers();
    try testing.expectEqual(types.Validated.kept, w.node.onValidated(second.job, .accept, w.now, w.catalog()));
    try testing.expect(w.node.accepted(&g, 0) and w.node.verifying.isEmpty());
    w.node.auditBuffers();
}

test "a decode's result is taken under the number of its handing out, and no other" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    w.codec.n = 4;
    w.codec.k = 2;
    const g = group(1);
    for (0..2) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    const job = w.node.popDecodeJob(&w.inputs).?;
    var rebuilt: [4]Chunk = undefined;
    for (&rebuilt, 0..) |*made, index| made.* = labChunk(g, @intCast(index), 0);
    const object: support.TestBuffer = .{ .tag = 7, .size = 16 };
    var other = job.token;
    other.job += 1;
    try testing.expect(!(try w.node.onDecoded(other, object, &rebuilt, w.now, w.catalog())).taken);
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
    try testing.expectEqual(@as(usize, 2), w.node.buffers_kept);
    try testing.expect((try w.node.onDecoded(job.token, object, &rebuilt, w.now, w.catalog())).object);
    try testing.expect(!(try w.node.onDecoded(job.token, object, &rebuilt, w.now, w.catalog())).taken);
    w.node.auditBuffers();
}

test "the domain is asked once of a group: a copy that names another root is not put to it again" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    w.domain.installed = @splat(1);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 1)));
    try testing.expectEqual(@as(usize, 1), w.domain.asked);
    // Another block of the slot commits the same group, and its copies
    // name that block's root, which the domain has not installed: the
    // group is authentic by its key already, and the copy is kept.
    try testing.expect(w.recv(1, labChunk(g, 1, 2)));
    try testing.expectEqual(@as(usize, 1), w.domain.asked);
    try testing.expect(w.node.accepted(&g, 1) and w.node.pending.isEmpty());
    // Of a group not yet authentic such a copy waits for its root.
    const other = group(2);
    try testing.expect(w.recv(1, labChunk(other, 0, 2)));
    try testing.expect(!w.node.accepted(&other, 0) and w.node.pending.len() == 1);
    try testing.expectEqual(@as(usize, 2), w.domain.asked);
}

test "a decode keeps every place of its group or none, and offers only the places it kept" {
    for ([_]usize{ 5, 6 }) |room| {
        var config = support.smallConfig();
        config.capacities.max_stored_chunks = room;
        var w = try World.init(gpa, config);
        defer w.deinit(gpa);
        w.policy.type_params.eager = false;
        try linkAll(&w, 2);
        try relate(&w, 2);
        const g = group(1);
        const row = group(9);
        w.codec.n = 4;
        w.codec.k = 2;
        w.codec.cross_group = row;
        w.domain.shaped = row;
        w.domain.shape = .{ .n = 4, .k = 4 };
        for (0..2) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
        try testing.expectEqual(@as(usize, 4), w.node.chunks.len());
        try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
        _ = w.take(1);
        _ = w.take(2);
        const job = w.node.popDecodeJob(&w.inputs).?;
        var rebuilt: [4]Chunk = undefined;
        for (&rebuilt, 0..) |*made, index| made.* = labChunk(g, @intCast(index), 0);
        const object: support.TestBuffer = .{ .tag = 0xaa, .size = 16 };
        if (room == 5) {
            // One of the group's two places has no room: none is kept.
            try testing.expectError(error.Full, w.node.onDecoded(job.token, object, &rebuilt, w.now, w.catalog()));
            try testing.expectEqual(@as(usize, 4), w.node.chunks.len());
            try testing.expectEqual(@as(usize, 2), w.node.buffers_kept);
            try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
            w.node.auditBuffers();
            continue;
        }
        const decoded = try w.node.onDecoded(job.token, object, &rebuilt, w.now, w.catalog());
        try testing.expect(decoded.object and decoded.chunks.eql(&Bitmap.fromIndices(&.{ 2, 3 })));
        // The group's places took the room: the row's found none.
        try testing.expectEqual(@as(usize, 6), w.node.chunks.len());
        try testing.expect(!w.node.accepted(&row, 2) and !w.node.accepted(&row, 3));
        w.node.auditBuffers();
        var offered_row: Bitmap = .empty;
        var offered_group: Bitmap = .empty;
        for (0..64) |_| {
            const entry = switch (w.next(2)) {
                .send => |entry| entry,
                .again => continue,
                .wait, .empty => break,
            };
            for (entry.haves.constSlice()) |*have| {
                if (!have.offer) continue;
                const into = if (have.group.eql(&row)) &offered_row else &offered_group;
                into.bitOrAssign(&have.bits.toBitmap());
            }
        }
        try testing.expect(offered_group.has(2) and offered_group.has(3));
        try testing.expect(!offered_row.has(2) and !offered_row.has(3));
    }
}

test "a group at K whose decode has no room is taken up when there is, by a duplicate or by advance" {
    var config = support.smallConfig();
    config.capacities.max_decode_jobs = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    w.codec.n = 4;
    w.codec.k = 2;
    const groups = [_]GroupId{ group(1), group(2), group(3) };
    for (groups) |g| {
        for (0..2) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    }
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&groups[0]).?);
    for (groups[1..]) |g| {
        try testing.expectEqual(types.GroupState.collecting, w.node.groupState(&g).?);
        try testing.expect(w.node.groups.get(&g).?.ready);
    }
    // No room yet: nothing is due, and a duplicate changes nothing.
    try testing.expect(!w.node.promptDue());
    try testing.expect(!w.recv(1, labChunk(groups[1], 0, 0)));
    try testing.expectEqual(types.GroupState.collecting, w.node.groupState(&groups[1]).?);

    // The host takes the job: a duplicate of the second group's chunk
    // finds the room.
    try testing.expect(w.node.popDecodeJob(&w.inputs).?.token.group.eql(&groups[0]));
    try testing.expect(!w.recv(1, labChunk(groups[1], 0, 0)));
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&groups[1]).?);
    try testing.expect(!w.node.promptDue());
    // And the next time it does, `advance` is due at once for the third.
    try testing.expect(w.node.popDecodeJob(&w.inputs).?.token.group.eql(&groups[1]));
    try testing.expectEqual(@as(?types.Timestamp, w.now), w.node.nextDeadline());
    _ = w.advance(0, 64);
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&groups[2]).?);
    try testing.expect(!w.node.groups.get(&groups[2]).?.ready and !w.node.promptDue());
}

test "a promise is not held against a peer whose answer waits for this node's verdict" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    try testing.expect(w.recv(2, labChunk(g, 7, 0)));
    _ = w.take(2);
    w.offer(1, g, .singleton(0));
    try testing.expect(w.asksOf(1, g).has(0));
    try testing.expect(w.node.promises.contains(.init(g, 0), 1));
    w.codec.proof = .pending;
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    try testing.expect(!w.node.promises.contains(.init(g, 0), 1));
    _ = w.advance(w.policy.type_params.promise, 64);
    try testing.expect(!w.node.parked(1, &g, w.now));
    try testing.expectEqual(@as(?bool, true), w.verifyNext(.accept));
    try testing.expect(w.node.accepted(&g, 0));
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "a group has no open place before a chunk of it passes its proof" {
    var config = support.smallConfig();
    config.capacities.max_groups = 2;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    w.codec.proof = .pending;
    // More groups wait for their first proof than there are open places:
    // none of them takes one.
    const waiting = [_]GroupId{ group(1), group(2), group(3) };
    for (waiting) |g| try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    try testing.expectEqual(@as(usize, 0), w.node.groups.openCount());
    try testing.expectEqual(@as(usize, 3), w.node.provisional.len());
    try testing.expectEqual(@as(usize, 1), w.domain.asked - 2);
    // One whose proof passes here and now finds the places free.
    w.codec.proof = .accept;
    const proven = group(4);
    try testing.expect(w.recv(1, labChunk(proven, 0, 0)));
    try testing.expect(w.node.accepted(&proven, 0));
    try testing.expectEqual(@as(usize, 1), w.node.groups.openCount());
    // The others are verified in their turn: the first takes the place
    // left, and the rest find none, and give way to nobody.
    var kept: usize = 0;
    for (0..3) |_| kept += @intFromBool(w.verifyNext(.accept) orelse false);
    try testing.expectEqual(@as(usize, 1), kept);
    try testing.expect(w.node.provisional.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .provisional));
    try testing.expect(!w.recv(1, labChunk(group(5), 0, 0)));
    try testing.expectEqual(@as(usize, 2), w.node.chunks.len());
    try testing.expectEqual(@as(usize, 2), w.node.groups.openCount());
    while (w.node.popRelease()) |_| {}
    w.node.auditBuffers();
    w.node.accounts.assertSound();
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "ids that failed their proof take no room of the ids that passed" {
    var config = support.smallConfig();
    config.capacities.max_seen_ids = 16;
    config.capacities.max_penalties = 64;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    w.codec.proof = .reject;
    for (1..40) |root| try testing.expect(!w.recv(1, labChunk(g, 1, @intCast(root))));
    try testing.expectEqual(@as(usize, 39), w.penalties());
    try testing.expect(w.node.rejected_ids.len() <= 2);
    try testing.expectEqual(@as(usize, 1), w.node.seen_ids.len());
    w.codec.proof = .accept;
    for (1..8) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    try testing.expectEqual(@as(usize, 8), w.node.chunks.len());
}

test "a deferred chunk past its time is not taken up at the domain's word" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    w.domain.installed = @splat(9);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 5)));
    // Its time runs out, and the upkeep has not run since.
    w.now += w.node.config.group_ttl + 1;
    w.node.tick(w.now);
    w.domain.installed = @splat(5);
    try w.node.onGroupsAuthenticated(&.{g}, w.now, w.catalog());
    w.settle();
    try testing.expect(w.node.chunks.isEmpty() and w.node.pending.isEmpty());
    try testing.expect(w.node.popRelease() != null);
    try testing.expectEqual(@as(usize, 0), w.node.buffers_kept);
    w.node.auditBuffers();
}

test "a group idle past its lifetime is not brought back by what comes for it" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    _ = w.take(1);
    // Its lifetime runs out, and the upkeep has not run since.
    w.now += w.node.config.group_ttl + 1;
    w.node.tick(w.now);
    try testing.expect(w.node.ended(&g) and !w.node.expired(&g));
    try testing.expect(!w.recv(1, labChunk(g, 1, 0)));
    try testing.expect(w.node.resolveChunk(&g, 0) == null and !w.node.accepted(&g, 1));
    w.offer(1, g, support.allBits(8));
    try testing.expect(w.node.reserved.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.take(1).holdings);
    w.beat();
    try testing.expect(w.node.expired(&g) and w.node.groups.get(&g) == null);
}

test "a group that cannot be cleared yet ends in place, and is kept out as by a tombstone" {
    var config = support.smallConfig();
    config.capacities.max_groups = 2;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    _ = w.take(1);
    // As many groups are being cleared as the tables take.
    for (0..4) |tag| try w.node.retireGroup(group(@intCast(100 + tag)), w.now + 1);
    try testing.expect(!w.node.canRetire(&g));
    try w.node.endGroup(g, w.now);
    try testing.expect(w.node.expired(&g) and w.node.ended(&g));
    try testing.expect(w.node.groups.get(&g).?.ended_until != null);
    // Nothing is stored, served or published of it.
    try testing.expect(!w.recv(1, labChunk(g, 1, 0)));
    try testing.expect(w.node.resolveChunk(&g, 0) == null);
    w.want(1, .initDirect(g, .singleton(0)));
    try testing.expectEqual(@as(usize, 0), w.take(1).chunks);
    try testing.expectError(error.Ended, w.node.publish(g, .{ .n = 8, .k = 8 }, &.{labChunk(g, 2, 0)}, w.now, w.catalog()));
    // With room it is cleared, and its tombstone keeps it out from then.
    w.settle();
    w.beat();
    try testing.expect(w.node.groups.get(&g) == null and w.node.expired(&g));
    try testing.expect(w.node.chunks.isEmpty());
    try testing.expect(w.node.popRelease() != null);
    w.node.auditBuffers();
}

test "what waited for the domain's word is taken up in steps of any budget" {
    var config = support.smallConfig();
    config.capacities.fill_quorum = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    w.domain.installed = @splat(9);
    const g = group(1);
    for (0..8) |index| try testing.expect(w.recv(1 + @as(PeerId, @intCast(index % 3)), labChunk(g, @intCast(index), 5)));
    try testing.expectEqual(@as(usize, 8), w.node.pending.len());
    w.domain.installed = @splat(5);
    _ = try w.node.authing.put(.{ .group = g }, .{ .lap = w.node.auth_pass.doom() });
    try testing.expectEqual(@as(?types.Timestamp, w.now), w.node.nextDeadline());
    var calls: usize = 0;
    for (0..10_000) |_| {
        if (!w.node.auth_pass.active) break;
        var two: u32 = 2;
        w.node.runAuth(&two, w.now, w.catalog());
        calls += 1;
    }
    try testing.expect(calls > 4 and !w.node.auth_pass.active);
    try testing.expectEqual(@as(usize, 8), w.node.chunks.len());
    try testing.expect(w.node.pending.isEmpty() and w.node.tied.isEmpty() and w.node.authing.isEmpty());
    for (1..4) |peer| try testing.expectEqual(@as(u32, 0), w.node.accounts.count(peer, .ties));
    w.node.auditBuffers();
}

test "a chunk is forwarded along the places it is held at, and no other" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    try relate(&w, 2);
    const g = group(1);
    const row = group(9);
    w.codec.cross_group = row;
    w.domain.shaped = row;
    w.domain.shape = .{ .n = 2, .k = 2 };
    // The row has no such index: the chunk is kept at its own place alone.
    try testing.expect(w.recv(1, labChunk(g, 5, 0)));
    try testing.expect(w.node.accepted(&g, 5) and !w.node.accepted(&row, 5));
    try testing.expectEqual(@as(usize, 1), w.node.sends.queue.get(2).?.normal.len);
    try testing.expectEqual(@as(usize, 1), w.take(2).chunks);
}

test "a chunk a decode rebuilt that another group holds too lends that group its one buffer" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    const g = group(1);
    const row = group(9);
    w.codec.n = 4;
    w.codec.k = 2;
    w.codec.cross_group = row;
    w.domain.shaped = row;
    w.domain.shape = .{ .n = 4, .k = 4 };
    for (0..2) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    try testing.expect(w.decodeNext().?.object);
    try testing.expectEqual(@as(usize, 8), w.node.chunks.len());
    try testing.expect(w.node.popDelivery() != null);
    try testing.expectEqual(@as(usize, 4), w.node.buffers_kept);
    try testing.expectEqual(@as(u32, 2), w.node.stored.get(labChunk(g, 3, 0).cached_id).?.places);
    w.node.auditBuffers();
}

test "a copy of a chunk that waits past its time ties nobody" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.domain.installed = @splat(9);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 5)));
    try testing.expect(w.node.tiedToRoot(1, .init(g, 0)));
    w.now += w.node.config.group_ttl + 1;
    w.node.tick(w.now);
    try testing.expect(!w.recv(2, labChunk(g, 0, 5)));
    try testing.expect(!w.node.tiedToRoot(2, .init(g, 0)));
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(2, .ties));
}

test "a chunk whose second group finds no open place is kept nowhere, and its own group is as it was" {
    var config = support.smallConfig();
    config.capacities.max_groups = 2;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    const proven = group(1);
    const own = group(2);
    const across = group(9);
    try testing.expect(w.recv(1, labChunk(proven, 0, 0)));
    w.codec.proof = .pending;
    try testing.expect(w.recv(1, labChunk(own, 0, 0)));
    // The next chunk of the group passes its proof at once, and fills a
    // second group besides: there is a place for one of the two only.
    w.codec.proof = .accept;
    w.codec.cross_group = across;
    try testing.expect(!w.recv(1, labChunk(own, 1, 0)));
    try testing.expectEqual(@as(usize, 1), w.node.chunks.len());
    try testing.expect(!w.node.accepted(&own, 1) and !w.node.seen_ids.contains(labChunk(own, 1, 0).cached_id));
    try testing.expect(w.node.groups.get(&across) == null);
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept - w.node.verifying.len());
    // What was refused changed nothing: the proof that was pending is
    // taken when it comes, and the chunk refused when it comes again.
    w.codec.cross_group = null;
    try testing.expect(w.verifyNext(.accept).?);
    try testing.expect(w.node.accepted(&own, 0));
    try testing.expect(w.recv(1, labChunk(own, 1, 0)));
    try testing.expectEqual(@as(usize, 3), w.node.chunks.len());
    try expectCounted(&w);
    w.node.accounts.assertSound();
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "a first proof that is pending is not given up for the groups admitted meanwhile" {
    var config = support.smallConfig();
    config.capacities.max_groups = 2;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    const waiting = group(1);
    w.codec.proof = .pending;
    try testing.expect(w.recv(1, labChunk(waiting, 0, 0)));
    const job = w.node.popUnverified().job;
    w.codec.proof = .accept;
    try testing.expect(w.recv(1, labChunk(group(2), 0, 0)));
    try testing.expect(w.recv(1, labChunk(group(3), 0, 0)));
    try testing.expectEqual(@as(usize, 2), w.node.groups.openCount());
    // A place comes free before the verdict: the proof was not wasted.
    try w.node.endGroup(group(2), w.now);
    w.settle();
    try testing.expectEqual(types.Validated.kept, w.node.onValidated(job.job, .accept, w.now, w.catalog()));
    try testing.expect(w.node.accepted(&waiting, 0));
    try testing.expectEqual(job.token.generation, w.node.groups.get(&waiting).?.generation);
    while (w.node.popRelease()) |_| {}
    w.node.auditBuffers();
}

test "an id that failed its proof is kept out for its group's time and no longer" {
    var config = support.smallConfig();
    config.capacities.max_groups = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    w.codec.proof = .reject;
    const bad = labChunk(group(1), 0, 0);
    try testing.expect(!w.recv(1, bad));
    try testing.expectEqual(@as(usize, 1), w.node.rejected_ids.len());
    try testing.expectEqual(@as(usize, 1), w.penalties());
    // A group in which nothing was verified holds no open place.
    try testing.expectEqual(@as(usize, 0), w.node.groups.openCount());
    const checked = w.codec.proofs_checked;
    try testing.expect(!w.recv(1, bad));
    try testing.expectEqual(checked, w.codec.proofs_checked);
    w.codec.proof = .accept;
    try testing.expect(w.recv(1, labChunk(group(2), 0, 0)));
    // The id belongs to no record that ends: its own time ends it.
    w.node.start(w.now);
    _ = w.advance(w.node.config.group_ttl + 1, 1 << 20);
    w.settle();
    w.beat();
    w.beat();
    try testing.expect(w.node.rejected_ids.isEmpty());
}

test "one node's groups waiting for a first proof leave another's its turn" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.proof = .pending;
    // One node sends the first chunk of more groups than there are open
    // places, every proof still to come.
    var taken: usize = 0;
    for (0..40) |tag| taken += @intFromBool(w.recv(1, labChunk(group(@intCast(100 + tag)), 0, 0)));
    const share = w.node.accounts.limit(.provisional);
    try testing.expectEqual(@as(usize, share), taken);
    try testing.expectEqual(share, w.node.accounts.count(1, .provisional));
    try testing.expectEqual(@as(usize, 0), w.node.groups.len());
    // Another's first chunk of a group is taken for its proof, and kept
    // when the proof passes.
    const honest = group(1);
    try testing.expect(w.recv(2, labChunk(honest, 0, 0)));
    for (0..taken) |_| try testing.expect(!w.verifyNext(.reject).?);
    try testing.expect(w.verifyNext(.accept).?);
    try testing.expect(w.node.accepted(&honest, 0));
    try testing.expectEqual(@as(usize, 1), w.node.groups.openCount());
    try testing.expectEqual(taken, w.penalties());
    // A proof that fails gives the place back at once.
    try testing.expect(w.node.provisional.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .provisional));
    while (w.node.popRelease()) |_| {}
    w.node.auditBuffers();
    w.node.accounts.assertSound();
}

test "a provisional place goes at once with a job that is refused, and with the group's end" {
    var config = support.smallConfig();
    config.capacities.max_unverified_bytes_per_peer = 150;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    w.codec.proof = .pending;
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    // The node's bytes are taken: the next group's first chunk has no
    // job, and so no place.
    try testing.expect(!w.recv(1, labChunk(group(2), 0, 0)));
    try testing.expectEqual(@as(usize, 1), w.node.provisional.len());
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(1, .provisional));
    try testing.expectEqual(@as(usize, 0), w.penalties());
    // The group ends while the host has the job: the place goes, and the
    // verdict changes nothing.
    const job = w.node.popUnverified().job;
    try w.node.endGroup(g, w.now);
    try testing.expect(w.node.provisional.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .provisional));
    try testing.expectEqual(types.Validated.returned, w.node.onValidated(job.job, .accept, w.now, w.catalog()));
    try testing.expect(w.node.chunks.isEmpty() and w.node.groups.openCount() == 0);
    try testing.expectEqual(@as(usize, 0), w.node.buffers_kept);
    w.node.accounts.assertSound();
}

test "a job names the provisional place it was made for, and the record that takes the place over" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.proof = .pending;
    const g = group(1);
    // A place outlives its time with the host silent: the next chunk has
    // the domain asked again, and a place of its own.
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    const old = w.node.popUnverified().job;
    w.now += w.node.config.group_ttl + 1;
    try testing.expect(w.recv(2, labChunk(g, 1, 0)));
    try testing.expectEqual(@as(usize, 2), w.domain.asked);
    try testing.expect(w.recv(2, labChunk(g, 2, 0)));
    const first = w.node.popUnverified().job;
    const second = w.node.popUnverified().job;
    try testing.expect(first.token.generation != old.token.generation);
    try testing.expectEqual(first.token.generation, second.token.generation);
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .provisional));
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(2, .provisional));
    // The verdict under the old place is taken and changes nothing.
    try testing.expectEqual(types.Validated.returned, w.node.onValidated(old.job, .accept, w.now, w.catalog()));
    try testing.expect(w.node.chunks.isEmpty() and w.node.provisional.len() == 1);
    // The first that passes opens the group, whose record the second's
    // job names too.
    try testing.expectEqual(types.Validated.kept, w.node.onValidated(first.job, .accept, w.now, w.catalog()));
    try testing.expect(w.node.provisional.isEmpty());
    try testing.expectEqual(first.token.generation, w.node.groups.get(&g).?.generation);
    try testing.expect(w.node.groups.get(&g).?.authentic);
    try testing.expectEqual(types.Validated.kept, w.node.onValidated(second.job, .accept, w.now, w.catalog()));
    try testing.expect(w.node.accepted(&g, 1) and w.node.accepted(&g, 2));
    try testing.expectEqual(@as(usize, 2), w.domain.asked);
    try expectCounted(&w);
    w.node.accounts.assertSound();
}

test "an id that failed its proof under a provisional place is kept out under the record that takes it over" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    w.codec.proof = .pending;
    const g = group(1);
    const bad = labChunk(g, 1, 7);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    try testing.expect(w.recv(1, bad));
    const good_job = w.node.popUnverified().job;
    try testing.expect(!w.verifyNext(.reject).?);
    try testing.expectEqual(good_job.token.generation, w.node.rejected_ids.get(bad.cached_id).?.owner);
    try testing.expectEqual(types.Validated.kept, w.node.onValidated(good_job.job, .accept, w.now, w.catalog()));
    const checked = w.codec.proofs_checked;
    try testing.expect(!w.recv(1, bad));
    try testing.expectEqual(checked, w.codec.proofs_checked);
    try testing.expect(w.node.verifying.isEmpty());
    // Under another record of the group's id it is forgotten.
    w.node.groups.getMut(&g).?.generation += 1000;
    try testing.expect(w.recv(1, bad));
    try testing.expect(w.node.verifying.containsKey(bad.cached_id));
    try testing.expect(!w.verifyNext(.reject).?);
    try testing.expectEqual(@as(usize, 2), w.penalties());
}

test "a chunk that finds no room for its buffer leaves nothing charged" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    const g = group(1);
    try w.open(g);
    const kept = w.node.buffers_kept;
    w.node.buffers_kept = w.node.releases.capacity();
    try testing.expectError(error.Full, w.node.admitDeferred(1, support.chunkOf(group(2), 0, 50), null, w.now + 9));
    try testing.expectError(error.Full, w.node.admitUnverified(1, w.node.groups.token(&g).?, support.chunkOf(g, 0, 50)));
    w.node.buffers_kept = kept;
    try testing.expectEqual(@as(usize, 0), w.node.accounts.ledger(.deferred).count);
    try testing.expectEqual(@as(usize, 0), w.node.accounts.ledger(.unverified).count);
    try testing.expect(w.node.pending.isEmpty() and w.node.verifying.isEmpty());
    w.node.accounts.assertSound();
    w.node.auditBuffers();
}

test "the groups the domain tells of are noted all or none, each once" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    const room = w.node.authing.capacity();
    // One group named more often than there are places is one group.
    var same: [64]GroupId = undefined;
    try testing.expect(same.len > room);
    @memset(&same, group(1));
    try w.node.onGroupsAuthenticated(&same, w.now, w.catalog());
    w.settle();
    try testing.expect(w.node.authing.isEmpty());
    // With one place left, the second of two new groups waits in the
    // node's line, and `advance` takes it up.
    for (0..room - 1) |tag| _ = try w.node.authing.put(.{ .group = group(@intCast(100 + tag)) }, .{ .lap = w.node.auth_pass.doom() });
    const two = [_]GroupId{ group(2), group(3), group(2) };
    try w.node.onGroupsAuthenticated(&two, w.now, w.catalog());
    try testing.expect(w.node.authing.containsKey(.{ .group = group(2) }) and w.node.installs.len == 1);
    w.settle();
    try testing.expect(w.node.authing.isEmpty() and w.node.installs.isEmpty() and !w.node.auth_pass.active);
    // With one place left and the line full, both are refused and neither
    // is noted; the same call is taken once there is room.
    for (0..room) |tag| _ = try w.node.authing.put(.{ .group = group(@intCast(100 + tag)) }, .{ .lap = w.node.auth_pass.doom() });
    for (0..w.node.installs.capacity()) |tag| {
        var root: types.Bytes32 = @splat(9);
        root[0] = @intCast(tag);
        try w.node.onAuthorityInstalled(root, w.now, w.catalog());
    }
    _ = w.node.authing.remove(.{ .group = group(100) });
    try testing.expectError(error.Full, w.node.onGroupsAuthenticated(&two, w.now, w.catalog()));
    try testing.expectEqual(room - 1, w.node.authing.len());
    try testing.expect(!w.node.authing.containsKey(.{ .group = group(2) }) and !w.node.authing.containsKey(.{ .group = group(3) }));
    w.settle();
    try w.node.onGroupsAuthenticated(&two, w.now, w.catalog());
    w.settle();
    try testing.expect(w.node.authing.isEmpty() and !w.node.auth_pass.active);
}

fn rebuiltOf(g: GroupId, comptime n: u32) [n]Chunk {
    var rebuilt: [n]Chunk = undefined;
    for (&rebuilt, 0..) |*made, index| made.* = labChunk(g, @intCast(index), 0);
    return rebuilt;
}

/// A node that decodes `g`, of four chunks, holding two.
fn decoding(w: *World, g: GroupId) !void {
    try w.link(1);
    w.codec.n = 4;
    w.codec.k = 2;
    for (0..2) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
}

test "a level 3 that fails drops the record its object was rebuilt under, and no later one of the group" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const g = group(1);
    try decoding(&w, g);
    try testing.expect(w.decodeNext().?.object);
    const delivery = w.node.popDelivery().?;
    try testing.expect(delivery.token.group.eql(&g));
    try testing.expectEqual(w.node.groups.get(&g).?.generation, delivery.token.generation);

    // The group ends and comes again, under another record, before the
    // application's verdict on the first.
    try w.node.endGroup(g, w.now);
    w.settle();
    w.now += w.node.config.tombstone_ttl + 1;
    w.beat();
    w.beat();
    try testing.expect(!w.node.expired(&g) and w.node.groups.get(&g) == null);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    try testing.expect(w.node.groups.get(&g).?.generation != delivery.token.generation);
    try testing.expect(!w.node.dropDelivered(delivery.token, w.now));
    try testing.expect(!w.node.dropped(&g) and w.node.accepted(&g, 0));
    // The later record delivered nothing: a token made up for it is not
    // one the node gave.
    var forged = delivery.token;
    forged.generation = w.node.groups.get(&g).?.generation;
    try testing.expect(!w.node.dropDelivered(forged, w.now));
    try testing.expect(!w.node.dropped(&g) and w.node.accepted(&g, 0));
    w.node.auditBuffers();
}

test "the inputs of a decode are leased until its result, whatever becomes of the group" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const g = group(1);
    try decoding(&w, g);
    const job = w.node.popDecodeJob(&w.inputs).?;
    try testing.expectEqual(@as(usize, 2), job.chunks.len);
    for (job.chunks) |*chunk| try testing.expectEqual(@as(u32, 1), w.node.stored.get(chunk.cached_id).?.leases);
    try testing.expectEqual(@as(usize, 2), w.node.leases.len());
    w.node.auditBuffers();

    // The group ends and its places go: the buffers the host decodes from
    // do not come back yet.
    try w.node.endGroup(g, w.now);
    w.settle();
    try testing.expect(w.node.chunks.isEmpty());
    try testing.expect(w.node.popRelease() == null);
    try testing.expectEqual(@as(usize, 2), w.node.buffers_kept);
    w.node.auditBuffers();

    // The node cancelled the job when the group ended, and the lease
    // ends when the host says its worker has stopped, not before and
    // only once. A result that comes after is stale: nothing of it is
    // taken.
    try testing.expectEqual(@as(u32, 1), w.node.cancelsOutstanding());
    try testing.expect(!w.node.onCancelled(.{ .decode = job.token }));
    const stopped = w.node.popCancelled().?;
    try testing.expect(std.meta.eql(stopped.decode, job.token) and w.node.popCancelled() == null);
    var other = job.token;
    other.node +%= 1;
    try testing.expect(!w.node.onCancelled(.{ .decode = other }));
    try testing.expectEqual(@as(usize, 2), w.node.leases.len());
    try testing.expect(w.node.popRelease() == null);
    try testing.expect(w.node.onCancelled(stopped));
    try testing.expect(!w.node.onCancelled(stopped));
    try testing.expect(w.node.leases.isEmpty() and w.node.decode_out.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.cancelsOutstanding());
    const rebuilt = rebuiltOf(g, 4);
    const object: support.TestBuffer = .{ .tag = 7, .size = 16 };
    const stale = try w.node.onDecoded(job.token, object, &rebuilt, w.now, w.catalog());
    try testing.expect(!stale.taken and !stale.object and stale.chunks.isEmpty());
    var back: usize = 0;
    while (w.node.popRelease()) |_| back += 1;
    try testing.expectEqual(@as(usize, 2), back);
    try testing.expectEqual(@as(usize, 0), w.node.buffers_kept);
    w.node.auditBuffers();
}

test "a stale decode result transfers nothing, before the result that is taken or after it" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const g = group(1);
    try decoding(&w, g);
    const job = w.node.popDecodeJob(&w.inputs).?;
    const rebuilt = rebuiltOf(g, 4);
    const object: support.TestBuffer = .{ .tag = 7, .size = 16 };

    // Before: under a number the node gave to no job. The lease stays.
    var other = job.token;
    other.job += 1;
    const before = try w.node.onDecoded(other, object, &rebuilt, w.now, w.catalog());
    try testing.expect(!before.taken and !before.object and before.chunks.isEmpty());
    try testing.expectEqual(@as(usize, 2), w.node.buffers_kept);
    try testing.expectEqual(@as(usize, 2), w.node.leases.len());
    try testing.expect(w.node.deliveries.isEmpty());
    w.node.auditBuffers();

    const taken = try w.node.onDecoded(job.token, object, &rebuilt, w.now, w.catalog());
    try testing.expect(taken.taken and taken.object);
    try testing.expectEqual(@as(u32, 2), taken.chunks.popcount());
    try testing.expectEqual(@as(usize, 5), w.node.buffers_kept);
    try testing.expect(w.node.leases.isEmpty());

    // After: the same result again moves no buffer, though the first
    // moved three.
    const after = try w.node.onDecoded(job.token, object, &rebuilt, w.now, w.catalog());
    try testing.expect(!after.taken and !after.object and after.chunks.isEmpty());
    try testing.expectEqual(@as(usize, 5), w.node.buffers_kept);
    try testing.expectEqual(@as(usize, 1), w.node.deliveries.len);
    try testing.expect(w.node.popRelease() == null);
    w.node.auditBuffers();
}

test "a result no decode gives is refused whole with an error, and its job is awaited still" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const g = group(1);
    try decoding(&w, g);
    const job = w.node.popDecodeJob(&w.inputs).?;
    const object: support.TestBuffer = .{ .tag = 7, .size = 16 };
    const good = rebuiltOf(g, 4);
    // Too few chunks, and too many.
    for ([_]usize{ 0, 3 }) |given| {
        try testing.expectError(error.Malformed, w.node.onDecoded(job.token, object, good[0..given], w.now, w.catalog()));
    }
    const long = rebuiltOf(g, 5);
    try testing.expectError(error.Malformed, w.node.onDecoded(job.token, object, &long, w.now, w.catalog()));
    // A chunk that stands at a place it does not fill.
    var swapped = good;
    swapped[2] = good[3];
    swapped[3] = good[2];
    try testing.expectError(error.Malformed, w.node.onDecoded(job.token, object, &swapped, w.now, w.catalog()));
    // A chunk of another group, and one whose id is another group's.
    var foreign = good;
    foreign[3] = labChunk(group(2), 3, 0);
    try testing.expectError(error.Malformed, w.node.onDecoded(job.token, object, &foreign, w.now, w.catalog()));
    var misnamed = good;
    misnamed[3].cached_id = labChunk(group(2), 3, 0).cached_id;
    try testing.expectError(error.Malformed, w.node.onDecoded(job.token, object, &misnamed, w.now, w.catalog()));

    // Nothing was taken: no place was filled, the group decodes still,
    // and the lease is the job's.
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
    try testing.expect(!w.node.dropped(&g) and w.node.deliveries.isEmpty());
    try testing.expectEqual(@as(usize, 2), w.node.buffers_kept);
    try testing.expectEqual(@as(usize, 2), w.node.chunks.len());
    try testing.expectEqual(@as(usize, 2), w.node.leases.len());
    try testing.expect(!w.node.accepted(&g, 2) and !w.node.accepted(&g, 3));
    w.node.auditBuffers();
    // The same job is answered again, well formed, and taken.
    const taken = try w.node.onDecoded(job.token, object, &good, w.now, w.catalog());
    try testing.expect(taken.taken and taken.object and w.node.leases.isEmpty());
    try testing.expect(w.node.accepted(&g, 2) and w.node.accepted(&g, 3));
    w.node.auditBuffers();
}

test "a result is judged only once its token is: a stale one of any length is stale" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const g = group(1);
    try decoding(&w, g);
    const job = w.node.popDecodeJob(&w.inputs).?;
    const object: support.TestBuffer = .{ .tag = 7, .size = 16 };
    const many = try gpa.alloc(support.Chunk, @import("bitmap.zig").max_bitmap_bits + 1);
    defer gpa.free(many);
    for (many, 0..) |*chunk, i| chunk.* = labChunk(g, @intCast(i % 4), 0);
    var other = job.token;
    other.job += 1;
    const stale = try w.node.onDecoded(other, object, many, w.now, w.catalog());
    try testing.expect(!stale.taken and !stale.object and stale.chunks.isEmpty());
    // Under the job's own token it is malformed, and no more.
    try testing.expectError(error.Malformed, w.node.onDecoded(job.token, object, many, w.now, w.catalog()));
    try testing.expectEqual(@as(usize, 2), w.node.leases.len());
    w.node.auditBuffers();
}

test "a rebuild that does not cover the group is a decode that failed" {
    // A chunk no bitmap can name, where the node holds none.
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const g = group(1);
    try decoding(&w, g);
    const job = w.node.popDecodeJob(&w.inputs).?;
    var rebuilt = rebuiltOf(g, 4);
    rebuilt[3].index = @import("bitmap.zig").max_bitmap_bits;
    // It fills the place it stands at, as a chunk of two groups may.
    w.codec.stray_index = 3;
    const object: support.TestBuffer = .{ .tag = 7, .size = 16 };
    const holed = try w.node.onDecoded(job.token, object, &rebuilt, w.now, w.catalog());
    try testing.expect(holed.taken and !holed.object and w.node.dropped(&g));
    try testing.expectEqual(@as(usize, 2), w.node.chunks.len());
}

test "the verifier's pop tells a line that is empty from one it has not seen the end of" {
    var config = support.smallConfig();
    config.capacities.max_unverified_chunks = 64;
    config.capacities.max_unverified_per_peer = 64;
    config.capacities.max_stored_chunks = 256;
    config.capacities.fill_quorum = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.n = 64;
    w.codec.k = 64;
    w.codec.proof = .pending;
    const g = group(1);
    try testing.expect(w.node.popUnverified() == .empty);
    const stale_jobs = @import("node.zig").pop_unverified_bound + 4;
    for (0..stale_jobs) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    try testing.expect(w.recv(2, labChunk(g, 63, 0)));
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);

    try testing.expect(w.node.popUnverified() == .again);
    try testing.expectEqual(@as(usize, 5), w.node.unverified.len);
    const live = w.node.popUnverified().job;
    try testing.expectEqual(@as(u32, 63), live.chunk.index);
    try testing.expect(w.node.popUnverified() == .empty);
    try testing.expectEqual(types.Validated.returned, w.node.onValidated(live.job, .ignore, w.now, w.catalog()));
    while (w.node.popRelease()) |_| {}
    try testing.expectEqual(@as(usize, 0), w.node.buffers_kept);
}

test "a job's token is its node's: another node made with the same seeds takes no result under it" {
    var config = support.smallConfig();
    config.instance = 1;
    var first = try World.init(gpa, config);
    defer first.deinit(gpa);
    config.instance = 2;
    var second = try World.init(gpa, config);
    defer second.deinit(gpa);
    const g = group(1);
    var tokens: [2]types.DecodeToken = undefined;
    var jobs: [2]types.JobToken = undefined;
    for ([_]*World{ &first, &second }, 0..) |w, at| {
        try decoding(w, g);
        tokens[at] = w.node.popDecodeJob(&w.inputs).?.token;
        w.codec.proof = .pending;
        try testing.expect(w.recv(1, labChunk(g, 2, 0)));
        jobs[at] = w.node.popUnverified().job.job;
    }
    try testing.expectEqual(jobs[0].slot, jobs[1].slot);
    try testing.expectEqual(jobs[0].generation, jobs[1].generation);
    try testing.expectEqual(tokens[0].job, tokens[1].job);
    try testing.expect(jobs[0].node != jobs[1].node and tokens[0].node != tokens[1].node);

    const w = &second;
    try testing.expectEqual(types.Validated.stale, w.node.onValidated(jobs[0], .accept, w.now, w.catalog()));
    try testing.expect(w.node.jobOut(jobs[1]) != null and !w.node.accepted(&g, 2));
    const rebuilt = rebuiltOf(g, 4);
    const object: support.TestBuffer = .{ .tag = 7, .size = 16 };
    const foreign = try w.node.onDecoded(tokens[0], object, &rebuilt, w.now, w.catalog());
    try testing.expect(!foreign.taken and !foreign.object and foreign.chunks.isEmpty());
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
    try testing.expectEqual(@as(usize, 2), w.node.leases.len());
    try testing.expectEqual(types.Validated.kept, w.node.onValidated(jobs[1], .accept, w.now, w.catalog()));
    try testing.expect((try w.node.onDecoded(tokens[1], object, &rebuilt, w.now, w.catalog())).object);
    w.node.auditBuffers();
}

test "before deinit the host takes back every buffer the node holds, each once" {
    var config = support.smallConfig();
    config.capacities.fill_quorum = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.n = 4;
    w.codec.k = 2;
    // Stored, and delivered but not popped.
    try decoding(&w, group(1));
    try testing.expect(w.decodeNext().?.object);
    // Leased with a decode the host has, its group gone.
    for (0..2) |index| try testing.expect(w.recv(1, labChunk(group(2), @intCast(index), 0)));
    _ = w.node.popDecodeJob(&w.inputs).?;
    try w.node.endGroup(group(2), w.now);
    // Waiting for the domain's word.
    w.domain.installed = @splat(9);
    try testing.expect(w.recv(1, labChunk(group(3), 0, 5)));
    w.domain.installed = null;
    // With the host for a verdict, and in the line for one.
    w.codec.proof = .pending;
    try testing.expect(w.recv(1, labChunk(group(4), 0, 0)));
    try testing.expect(w.recv(1, labChunk(group(4), 1, 0)));
    _ = w.node.popUnverified().job;
    // Stored and then let go, not yet popped.
    w.codec.proof = .accept;
    try testing.expect(w.recv(1, labChunk(group(5), 0, 0)));
    try w.node.endGroup(group(5), w.now);
    w.settle();
    try testing.expect(w.node.releases.len == 1 and w.node.leases.len() == 2);
    try testing.expect(w.node.pending.len() == 1 and w.node.verifying.len() == 2);
    w.node.auditBuffers();

    const held = w.node.buffers_kept;
    try testing.expectEqual(@as(usize, 4 + 1 + 2 + 1 + 2 + 1), held);
    var drained: usize = 0;
    while (w.node.drainBuffer()) |_| drained += 1;
    try testing.expectEqual(held, drained);
    try testing.expectEqual(@as(usize, 0), w.node.buffers_kept);
    try testing.expect(w.node.drainBuffer() == null);
}

test "a decode whose inputs cannot all be leased waits, first in the line, with none leased" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const g = group(1);
    try decoding(&w, g);
    var filled: u32 = 0;
    while (w.node.leases.len() + 1 < w.node.leases.capacity()) : (filled += 1) {
        _ = w.node.leases.put(.{ 999, filled }, 0) catch break;
    }
    try testing.expect(w.node.popDecodeJob(&w.inputs) == null);
    try testing.expectEqual(@as(usize, 1), w.node.decode_jobs.len);
    try testing.expect(w.node.decode_out.isEmpty());
    try testing.expectEqual(@as(usize, filled), w.node.leases.len());
    for (0..2) |index| {
        try testing.expectEqual(@as(u32, 0), w.node.stored.get(labChunk(g, @intCast(index), 0).cached_id).?.leases);
    }
    for (0..filled) |at| _ = w.node.leases.remove(.{ 999, @intCast(at) });
    try testing.expectEqual(@as(usize, 2), w.node.popDecodeJob(&w.inputs).?.chunks.len);
    w.node.auditBuffers();
}

test "a group published while its first proof is awaited keeps no place, and no charge, past its jobs" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.n = 4;
    w.codec.k = 2;
    w.codec.proof = .pending;
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    try testing.expect(w.recv(2, labChunk(g, 1, 0)));
    try testing.expectEqual(@as(usize, 1), w.node.provisional.len());
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(1, .provisional));

    // The node publishes the group itself: the record is its own, and the
    // jobs still name the provisional place.
    const shards = rebuiltOf(g, 4);
    try w.node.publish(g, .{ .n = 4, .k = 2 }, &shards, w.now, w.catalog());
    const record = w.node.groups.get(&g).?.generation;
    try testing.expect(record != w.node.provisional.get(g).?.generation);
    try testing.expectEqual(@as(usize, 6), w.node.buffers_kept);

    // The first verdict: the chunk is held already, its buffer goes back.
    // The place stays for the job that is left.
    try testing.expect(!w.verifyNext(.accept).?);
    try testing.expectEqual(@as(usize, 1), w.node.provisional.len());
    // The last: the place goes, and its charge with it.
    try testing.expect(!w.verifyNext(.reject).?);
    try testing.expect(w.node.provisional.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .provisional));
    try testing.expectEqual(record, w.node.groups.get(&g).?.generation);
    try testing.expectEqual(@as(usize, 4), w.node.buffers_kept);
    // The id that failed its proof under the place is kept out no more
    // than the place: the node's own chunk is the one it holds.
    try testing.expect(w.node.accepted(&g, 1));
    w.node.auditBuffers();
    w.node.accounts.assertSound();

    // With a job the host never answers, the place goes with the group.
    const other = group(2);
    try testing.expect(w.recv(1, labChunk(other, 0, 0)));
    const more = [_]Chunk{labChunk(other, 1, 0)};
    try w.node.publish(other, .{ .n = 4, .k = 2 }, &more, w.now, w.catalog());
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(1, .provisional));
    try w.node.endGroup(other, w.now);
    try testing.expect(w.node.provisional.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .provisional));
    w.settle();
    w.node.auditBuffers();
    w.node.accounts.assertSound();
}

test "a chunk whose buffer only a decode's lease still holds is kept again under that buffer" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const g = group(1);
    try decoding(&w, g);
    const job = w.node.popDecodeJob(&w.inputs).?;
    const leased = job.chunks[0].frame;
    try w.node.endGroup(g, w.now);
    w.settle();
    w.now += w.node.config.tombstone_ttl + 1;
    w.beat();
    w.beat();
    try testing.expect(!w.node.expired(&g) and w.node.chunks.isEmpty());
    const held = w.node.stored.get(labChunk(g, 0, 0).cached_id).?;
    try testing.expect(held.places == 0 and held.leases == 1);
    try testing.expectEqual(@as(usize, 2), w.node.buffers_kept);

    // The group comes again while the host still decodes the old one: the
    // chunk takes its place under the buffer the node holds, and the
    // copy's own stays the host's.
    var copy = labChunk(g, 0, 0);
    copy.frame.tag = 77;
    try testing.expect(!w.recv(1, copy));
    try testing.expect(w.node.accepted(&g, 0));
    try testing.expectEqual(leased, w.node.chunks.get(.{ g, 0 }).?.frame);
    const again = w.node.stored.get(copy.cached_id).?;
    try testing.expect(again.places == 1 and again.leases == 1);
    try testing.expectEqual(@as(usize, 2), w.node.buffers_kept);
    w.node.auditBuffers();

    // The old decode's result is stale, and ends the job the node
    // cancelled before the host was told to stop it: the lease ends, the
    // buffer the place holds stays and the other comes back.
    const rebuilt = rebuiltOf(g, 4);
    const object: support.TestBuffer = .{ .tag = 7, .size = 16 };
    const stale = try w.node.onDecoded(job.token, object, &rebuilt, w.now, w.catalog());
    try testing.expect(!stale.taken and stale.chunks.isEmpty());
    try testing.expect(w.node.popCancelled() == null and w.node.cancelsOutstanding() == 0);
    try testing.expect(w.node.leases.isEmpty());
    try testing.expectEqual(@as(u32, 1), w.node.stored.get(copy.cached_id).?.places);
    var back: usize = 0;
    while (w.node.popRelease()) |_| back += 1;
    try testing.expectEqual(@as(usize, 1), back);
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept);
    w.node.auditBuffers();
}

test "a copy is decided by the authority it names: one whose authority is not installed waits, though its group is told of, and is taken up when it installs" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    try relate(&w, 3);
    w.codec.per_copy = true;
    w.codec.roots[0] = @splat(1);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 1)));
    try testing.expect(w.node.accepted(&g, 0));
    try testing.expect(w.take(1).held.has(0) and w.take(3).pushed.has(0));

    // The node keeps the copy and nothing follows from it: no place, no
    // word to its sender, no forwarding, and the domain is not asked.
    try testing.expect(w.recv(1, labChunk(g, 1, 2)));
    try testing.expect(!w.node.accepted(&g, 1) and w.node.pending.len() == 1);
    try testing.expectEqual(@as(usize, 1), w.domain.asked);
    try testing.expect(w.take(1).holdings == 0 and w.take(3).chunks == 0);
    // The group is told of: a copy that names another authority answers
    // nothing, and ties nobody, neither its sender nor another's.
    try testing.expect(!w.node.tiedToRoot(1, .init(g, 1)));
    try testing.expect(!w.recv(2, labChunk(g, 1, 2)));
    try testing.expect(w.recv(1, labChunk(g, 2, 3)));
    try testing.expect(w.node.tied.isEmpty() and w.node.tied_of.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .ties));

    // The domain's word on the group has them taken up again, and they
    // wait as before: their authorities are not installed.
    try w.node.onGroupsAuthenticated(&.{g}, w.now, w.catalog());
    w.settle();
    try testing.expect(w.node.pending.len() == 2 and w.node.tied.isEmpty());
    try testing.expect(!w.node.accepted(&g, 1) and !w.node.accepted(&g, 2));

    // One authority installs: its copy is taken up, the other's waits.
    w.codec.roots[1] = @splat(2);
    try w.node.onAuthorityInstalled(@splat(2), w.now, w.catalog());
    w.settle();
    try testing.expect(w.node.accepted(&g, 1) and !w.node.accepted(&g, 2));
    try testing.expect(w.node.pending.len() == 1 and w.node.tied.isEmpty());
    try testing.expect(w.take(1).held.has(1) and w.take(3).pushed.has(1));
    try testing.expectEqual(@as(usize, 0), w.penalties());

    // The other installs and does not commit the group: its copy is
    // refused, and is its sender's.
    w.codec.refused = @splat(3);
    try w.node.onAuthorityInstalled(@splat(3), w.now, w.catalog());
    w.settle();
    try testing.expect(!w.node.accepted(&g, 2));
    try testing.expect(w.node.pending.isEmpty() and w.node.tied.isEmpty() and w.node.tied_of.isEmpty());
    try testing.expect(w.node.authing.isEmpty() and !w.node.auth_pass.active);
    try testing.expectEqual(@as(usize, 1), w.penalties());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .ties) + w.node.accounts.count(2, .ties));
    try testing.expectEqual(@as(usize, 0), w.node.accounts.ledger(.deferred).bytes);
    try expectCounted(&w);
}

test "copies that wait for authorities are charged to their sender's node, and leave another's its share" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.per_copy = true;
    w.codec.roots[0] = @splat(1);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 1)));
    const share = w.node.accounts.ledger(.deferred).limits.count_per_peer;
    var kept: usize = 0;
    for (0..64) |root| {
        if (w.recv(1, labChunk(g, 1, @intCast(100 + root)))) kept += 1;
    }
    try testing.expectEqual(share, kept);
    try testing.expectEqual(share, w.node.pending.len());
    try testing.expect(w.node.accounts.count(1, .ties) <= w.node.config.max_pending_groups);
    try testing.expectEqual(@as(usize, w.node.accounts.count(1, .ties)), w.node.tied.len());
    try testing.expect(w.recv(2, labChunk(g, 1, 99)));
    try testing.expectEqual(@as(usize, 0), w.penalties());
    w.node.accounts.assertSound();
}

test "the authorities installed are taken up in steps of any budget" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.per_copy = true;
    w.codec.roots[0] = @splat(1);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 1)));
    try testing.expect(w.recv(1, labChunk(g, 1, 2)));
    try testing.expect(w.recv(2, labChunk(g, 2, 2)));
    w.codec.roots[1] = @splat(2);
    _ = try w.node.authing.put(.{ .authority = @as(types.Bytes32, @splat(2)) }, .{
        .lap = w.node.auth_pass.doom(),
        .outside_next = null,
        .retry_next = null,
    });
    var calls: usize = 0;
    while (w.node.auth_pass.active) : (calls += 1) {
        try testing.expect(calls < 64);
        try testing.expect(w.node.promptDue());
        _ = w.advance(0, 1);
    }
    try testing.expect(calls > 2);
    try testing.expect(w.node.accepted(&g, 1) and w.node.accepted(&g, 2));
    try testing.expect(w.node.pending.isEmpty() and w.node.tied.isEmpty() and w.node.authing.isEmpty());
}

test "an install the node has no room for waits in its line, and is refused only when the line is full" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    const room = w.node.authing.capacity();
    const line = w.node.installs.capacity();
    for (0..room) |tag| {
        var root: types.Bytes32 = @splat(7);
        root[0] = @intCast(tag);
        _ = try w.node.authing.put(.{ .authority = root }, .{ .lap = w.node.auth_pass.doom() });
    }
    // No room among what is being taken up: each waits in the line, and
    // the host does nothing more.
    for (0..line) |tag| {
        var root: types.Bytes32 = @splat(9);
        root[0] = @intCast(tag);
        try w.node.onAuthorityInstalled(root, w.now, w.catalog());
    }
    try testing.expectEqual(line, w.node.installs.len);
    try testing.expectEqual(room, w.node.authing.len());
    // The line is full: the call is refused and changes nothing.
    try testing.expectError(error.Full, w.node.onAuthorityInstalled(@splat(8), w.now, w.catalog()));
    try testing.expectError(error.Full, w.node.onGroupsAuthenticated(&.{group(5)}, w.now, w.catalog()));
    try testing.expectEqual(line, w.node.installs.len);
    try testing.expect(!w.node.authing.containsKey(.{ .group = group(5) }));
    try testing.expect(w.node.promptDue());
    // `advance` takes the line up, and says once that the call refused
    // has room now.
    var told: usize = 0;
    for (0..64) |_| {
        const result = w.advance(0, 1 << 20);
        told += @intFromBool(result.refused);
        if (!result.prompt and !result.installs) break;
    }
    try testing.expectEqual(@as(usize, 1), told);
    try testing.expect(w.node.installs.isEmpty() and w.node.authing.isEmpty() and !w.node.auth_pass.active);
    try w.node.onAuthorityInstalled(@splat(8), w.now, w.catalog());
    w.settle();
    try testing.expect(!w.advance(0, 16).refused);
}

test "a proof's verdict is acted on by what the copy's authority is then" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    w.codec.per_copy = true;
    w.codec.roots[0] = @splat(1);
    w.codec.proof = .pending;
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 1)));
    // The authority goes while the host has the proof: the copy waits.
    w.codec.roots[0] = null;
    try testing.expectEqual(@as(?bool, true), w.verifyNext(.accept));
    try testing.expect(!w.node.accepted(&g, 0) and w.node.pending.len() == 1);
    try testing.expect(w.node.chunks.isEmpty() and w.node.groups.openCount() == 0);
    w.codec.roots[0] = @splat(1);
    try w.node.onAuthorityInstalled(@splat(1), w.now, w.catalog());
    w.settle();
    try testing.expectEqual(@as(?bool, true), w.verifyNext(.accept));
    try testing.expect(w.node.accepted(&g, 0) and w.node.pending.isEmpty());

    // One that no longer commits the group: nothing is kept, and nobody
    // is to blame for what changed here.
    try testing.expect(w.recv(1, labChunk(g, 1, 1)));
    w.codec.roots[0] = null;
    w.codec.refused = @splat(1);
    try testing.expectEqual(@as(?bool, false), w.verifyNext(.accept));
    try testing.expect(!w.node.accepted(&g, 1) and w.node.pending.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.penalties());
    try expectCounted(&w);
}

test "a group the domain withdraws is fenced at once, though there is no room to clear it" {
    var config = support.smallConfig();
    config.capacities.max_groups = 2;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    w.codec.proof = .pending;
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    const job = w.node.popUnverified().job;
    try testing.expectEqual(@as(usize, 1), w.node.provisional.len());
    for (0..4) |tag| try w.node.retireGroup(group(@intCast(100 + tag)), w.now + 1);
    try testing.expect(!w.node.canRetire(&g) and w.node.groups.get(&g) == null);
    // The tombstone has to wait, the fence does not: the group ends in
    // place, under a record made to say so.
    try w.node.endGroup(g, w.now);
    try testing.expect(w.node.expired(&g) and w.node.groups.get(&g).?.ended_until != null);
    try testing.expect(w.node.provisional.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .provisional));
    try testing.expectEqual(types.Validated.returned, w.node.onValidated(job.job, .accept, w.now, w.catalog()));
    try testing.expect(w.node.chunks.isEmpty() and w.node.groups.openCount() == 0);
    try testing.expectEqual(@as(usize, 0), w.node.buffers_kept);
    w.settle();
    w.beat();
    try w.node.endGroup(g, w.now);
    try testing.expect(w.node.expired(&g));
    w.node.accounts.assertSound();
}

test "nothing is kept of a group outside the domain's window, whether or not the domain commits it" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    w.domain.outside = true;
    const g = group(1);
    try testing.expect(!w.recv(1, labChunk(g, 0, 0)));
    try testing.expectEqual(@as(usize, 0), w.codec.proofs_checked);
    try testing.expectError(error.Ended, w.node.publish(g, .{ .n = 8, .k = 8 }, &.{labChunk(g, 3, 0)}, w.now, w.catalog()));
    w.domain.installed = @splat(9);
    try testing.expect(!w.recv(1, labChunk(g, 1, 0)));
    w.codec.per_copy = true;
    try testing.expect(!w.recv(1, labChunk(g, 2, 5)));
    try testing.expect(w.node.groups.get(&g) == null and w.node.provisional.isEmpty());
    try testing.expect(w.node.pending.isEmpty() and w.node.tied.isEmpty() and w.node.named.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.penalties() + w.node.buffers_kept);
}

test "an id that failed its proof is charged to the node that sent it, and is held only against the place it failed under" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    w.codec.proof = .reject;
    const room = w.node.rejected_ids.capacity();
    for (0..room + 8) |i| _ = w.recv(1, labChunk(group(@intCast(10 + i / 8)), @intCast(i % 8), 0));
    const held = w.node.accounts.count(1, .rejected);
    try testing.expect(held > 0 and held < room);
    try testing.expectEqual(@as(usize, held), w.node.rejected_ids.len());
    // Another node's has room still.
    try testing.expect(!w.recv(2, labChunk(g, 7, 9)));
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(2, .rejected));
    w.node.start(w.now);
    _ = w.advance(w.node.config.group_ttl + 1, 1 << 20);
    w.settle();
    w.beat();
    w.beat();
    try testing.expect(w.node.rejected_ids.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .rejected) + w.node.accounts.count(2, .rejected));

    // An id that failed under a provisional place goes with that place: a
    // later place of the group, with another generation, does not answer
    // for it.
    _ = w.penalties();
    w.codec.proof = .pending;
    const bad = labChunk(g, 0, 0);
    try testing.expect(w.recv(1, bad));
    try testing.expectEqual(@as(?bool, false), w.verifyNext(.reject));
    try testing.expect(w.node.provisional.isEmpty() and w.node.rejected_ids.len() == 1);
    try testing.expect(w.recv(1, labChunk(g, 1, 0)));
    try testing.expectEqual(@as(usize, 1), w.node.provisional.len());
    const checked = w.codec.proofs_checked;
    try testing.expect(w.recv(1, bad));
    try testing.expectEqual(checked + 1, w.codec.proofs_checked);
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .rejected));
    w.node.accounts.assertSound();
}

test "a reply the domain ignores answers nothing: only one this node cannot decide yet closes its sender's promise" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    const waits = group(2);
    for ([_]GroupId{ g, waits }) |of| {
        w.offer(1, of, .singleton(0));
        try testing.expect(w.asksOf(1, of).has(0));
        try testing.expect(w.node.promises.contains(.init(of, 0), 1));
    }
    w.domain.too_early = true;
    try testing.expect(!w.recv(1, labChunk(g, 0, 0)));
    try testing.expect(w.node.promises.contains(.init(g, 0), 1));
    // The domain cannot tell of the other yet: its sender has answered.
    w.domain.too_early = false;
    w.domain.installed = @splat(9);
    try testing.expect(w.recv(1, labChunk(waits, 0, 0)));
    try testing.expect(!w.node.promises.contains(.init(waits, 0), 1));
    _ = w.advance(w.policy.type_params.promise, 64);
    try testing.expect(w.node.parked(1, &g, w.now) and !w.node.parked(1, &waits, w.now));
}

test "a first proof the host never answers is cancelled with its group: its id goes at once, its place, its charge and its buffer when the host says its worker stopped" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.proof = .pending;
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    const job = w.node.popUnverified().job;
    const ledger = w.node.accounts.ledger(.unverified);
    try testing.expectEqual(@as(usize, 1), ledger.count);
    try testing.expect(w.node.popCancelled() == null);

    try w.node.endGroup(g, w.now);
    try testing.expect(w.node.provisional.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .provisional));
    w.settle();
    // The job's id is off the record, though the host has said nothing:
    // its place, its buffer and its sender's charge are the job's still.
    try testing.expect(w.node.verifying.isEmpty());
    try testing.expectEqual(@as(usize, 1), ledger.count);
    try testing.expectEqual(@as(u32, 1), w.node.cancelsOutstanding());
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept);
    try testing.expect(w.node.popRelease() == null);
    w.node.auditBuffers();

    // An acknowledgement is of a job the node said to stop.
    try testing.expect(!w.node.onCancelled(.{ .verify = job.job }));
    const stopped = w.node.popCancelled().?;
    try testing.expect(std.meta.eql(stopped.verify, job.job) and w.node.popCancelled() == null);
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept);
    try testing.expect(w.node.popRelease() == null and w.node.chunks.isEmpty());
    var other = job.job;
    other.generation += 1;
    try testing.expect(!w.node.onCancelled(.{ .verify = other }));
    other = job.job;
    other.node +%= 1;
    try testing.expect(!w.node.onCancelled(.{ .verify = other }));
    try testing.expectEqual(w.node.verify_jobs.len - 1, w.node.verify_free.len);

    try testing.expect(w.node.onCancelled(stopped));
    try testing.expect(!w.node.onCancelled(stopped));
    try testing.expectEqual(w.node.verify_jobs.len, w.node.verify_free.len);
    try testing.expectEqual(@as(usize, 0), ledger.count + ledger.bytes + w.node.cancelsOutstanding());
    try testing.expect(w.node.popRelease() != null and w.node.popRelease() == null);
    // A verdict that comes after is stale, and moves no buffer.
    try testing.expectEqual(types.Validated.stale, w.node.onValidated(job.job, .accept, w.now, w.catalog()));
    try testing.expect(w.node.popRelease() == null and w.node.chunks.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.node.buffers_kept);
    try testing.expectEqual(@as(usize, 0), w.penalties());
    w.node.auditBuffers();
    w.node.accounts.assertSound();
}

test "a job of a lifetime that is over does not keep the same chunk of a later one out" {
    for ([_]bool{ true, false }) |handed_out| {
        var w = try World.init(gpa, support.smallConfig());
        defer w.deinit(gpa);
        try linkAll(&w, 2);
        w.codec.proof = .pending;
        const g = group(1);
        try testing.expect(w.recv(1, labChunk(g, 0, 0)));
        const old = if (handed_out) w.node.popUnverified().job.job else null;
        // The place outlives its time with nothing said of the job. The
        // same chunk comes again: it is a new job under a new place.
        w.now += w.node.config.group_ttl + 1;
        try testing.expect(w.recv(2, labChunk(g, 0, 0)));
        try testing.expectEqual(@as(usize, 1), w.node.verifying.len());
        try testing.expectEqual(@as(usize, 1), w.node.provisional.len());
        try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .provisional));
        // A job the host has keeps its sender's charge until the host
        // says its worker stopped.
        const charged: usize = if (handed_out) 2 else 1;
        try testing.expectEqual(charged, w.node.accounts.ledger(.unverified).count);
        const fresh = w.node.popUnverified().job;
        try testing.expectEqual(@as(types.PeerId, 2), fresh.peer.peerId());
        try testing.expect(w.node.popUnverified() == .empty);
        if (old) |token| {
            try testing.expect(!std.meta.eql(token, fresh.job));
            try testing.expect(std.meta.eql(w.node.popCancelled().?.verify, token));
            try testing.expectEqual(types.Validated.stale, w.node.onValidated(token, .accept, w.now, w.catalog()));
            try testing.expect(!w.node.onCancelled(.{ .verify = token }));
        } else {
            try testing.expect(w.node.popCancelled() == null);
        }
        try testing.expect(w.node.popRelease() != null and w.node.popRelease() == null);
        try testing.expectEqual(types.Validated.kept, w.node.onValidated(fresh.job, .accept, w.now, w.catalog()));
        try testing.expect(w.node.accepted(&g, 0));
        try testing.expectEqual(w.node.verify_jobs.len, w.node.verify_free.len);
        w.node.auditBuffers();
        w.node.accounts.assertSound();
    }
}

test "the upkeep gives up a provisional place past its time, and cancels the job nobody answered" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    w.codec.proof = .pending;
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    const job = w.node.popUnverified().job;
    w.beat();
    try testing.expectEqual(@as(usize, 1), w.node.provisional.len());
    try testing.expect(w.node.popCancelled() == null);
    w.now += w.node.config.group_ttl + 1;
    w.beat();
    try testing.expect(w.node.provisional.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .provisional));
    try testing.expect(w.node.verifying.isEmpty());
    try testing.expectEqual(@as(usize, 1), w.node.accounts.ledger(.unverified).count);
    try testing.expect(std.meta.eql(w.node.popCancelled().?.verify, job.job));
    try testing.expect(w.node.onCancelled(.{ .verify = job.job }));
    try testing.expectEqual(@as(usize, 0), w.node.accounts.ledger(.unverified).count);
    try testing.expect(w.node.popRelease() != null);
    w.node.auditBuffers();
    w.node.accounts.assertSound();
}

test "a job whose connection closed is cancelled as the tables are cleared of it" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    try w.open(g);
    w.codec.proof = .pending;
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    try testing.expect(w.recv(2, labChunk(g, 1, 0)));
    const first = w.node.popUnverified().job;
    const second = w.node.popUnverified().job;
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    for (0..1_000_000) |_| {
        if (!w.advance(0, 1).reclaiming) break;
    }
    try testing.expect(std.meta.eql(w.node.popCancelled().?.verify, first.job));
    try testing.expect(w.node.popCancelled() == null);
    try testing.expectEqual(@as(usize, 1), w.node.verifying.len());
    try testing.expect(w.node.onCancelled(.{ .verify = first.job }));
    try testing.expectEqual(types.Validated.kept, w.node.onValidated(second.job, .accept, w.now, w.catalog()));
    while (w.node.popRelease()) |_| {}
    w.node.auditBuffers();
    w.node.accounts.assertSound();
}

test "a decode of a group that is dropped is cancelled, and its lease ends at the host's word" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const g = group(1);
    try decoding(&w, g);
    const job = w.node.popDecodeJob(&w.inputs).?;
    w.node.dropGroup(g, w.now);
    const stopped = w.node.popCancelled().?;
    try testing.expect(std.meta.eql(stopped.decode, job.token) and w.node.popCancelled() == null);
    const rebuilt = rebuiltOf(g, 4);
    const object: support.TestBuffer = .{ .tag = 7, .size = 16 };
    const stale = try w.node.onDecoded(job.token, object, &rebuilt, w.now, w.catalog());
    // The result of a job the node cancelled is the host's word that its
    // worker has stopped: the lease ends with it, once.
    try testing.expect(!stale.taken and !w.node.onCancelled(stopped));
    try testing.expect(w.node.leases.isEmpty() and w.node.decode_out.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.cancelsOutstanding());
    w.node.auditBuffers();
}

test "a level 3 verdict is taken once, from the node that gave the object, for an object the host has" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const g = group(1);
    try decoding(&w, g);
    try testing.expect(w.decodeNext().?.object);
    const made_up: types.DeliveryToken = .{
        .node = w.node.instance,
        .group = g,
        .generation = w.node.groups.get(&g).?.generation,
    };
    // The object waits in the node still: no verdict on it can be the
    // host's.
    try testing.expect(!w.node.dropDelivered(made_up, w.now));
    try testing.expect(!w.node.dropped(&g));
    const delivery = w.node.popDelivery().?;
    try testing.expect(std.meta.eql(delivery.token, made_up));
    // Another node's token of the same group and record.
    var foreign = delivery.token;
    foreign.node +%= 1;
    try testing.expect(!w.node.dropDelivered(foreign, w.now));
    try testing.expect(!w.node.dropped(&g));
    try testing.expect(w.node.dropDelivered(delivery.token, w.now));
    try testing.expect(w.node.dropped(&g));
    try testing.expect(!w.node.dropDelivered(delivery.token, w.now));
}

test "an object whose group ended before the host took it is not delivered" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const g = group(1);
    try decoding(&w, g);
    try testing.expect(w.decodeNext().?.object);
    try testing.expectEqual(@as(usize, 1), w.node.deliveries.len);
    try w.node.endGroup(g, w.now);
    try testing.expect(w.node.popDelivery() == null);
    try testing.expect(w.node.deliveries.isEmpty());
    // Nor one whose group was dropped, its record kept.
    var other = try World.init(gpa, support.smallConfig());
    defer other.deinit(gpa);
    try decoding(&other, g);
    try testing.expect(other.decodeNext().?.object);
    other.node.dropGroup(g, other.now);
    try testing.expect(other.node.popDelivery() == null and other.node.deliveries.isEmpty());
    try testing.expect(other.node.popRelease() != null);
    var object_back = false;
    while (w.node.popRelease()) |buffer| object_back = object_back or buffer.tag == 0xaa;
    try testing.expect(object_back);
    w.settle();
    while (w.node.popRelease()) |_| {}
    try testing.expectEqual(@as(usize, 0), w.node.buffers_kept);
    w.node.auditBuffers();
}

test "a job under a provisional place that another took over is cancelled, whatever chunk came for the new one" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.proof = .pending;
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    const old = w.node.popUnverified().job;
    w.now += w.node.config.group_ttl + 1;
    try testing.expect(w.recv(2, labChunk(g, 1, 0)));
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .provisional));
    w.settle();
    try testing.expect(std.meta.eql(w.node.popCancelled().?.verify, old.job));
    try testing.expect(w.node.popCancelled() == null);
    try testing.expectEqual(@as(usize, 1), w.node.verifying.len());
    try testing.expectEqual(@as(usize, 2), w.node.accounts.ledger(.unverified).count);
    try testing.expect(w.node.onCancelled(.{ .verify = old.job }));
    try testing.expectEqual(@as(usize, 1), w.node.accounts.ledger(.unverified).count);
    while (w.node.popRelease()) |_| {}
    w.node.auditBuffers();
    w.node.accounts.assertSound();
}

test "the provisional place of a group goes with the last of its jobs that is cancelled" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.proof = .pending;
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    const job = w.node.popUnverified().job;
    try testing.expectEqual(@as(usize, 1), w.node.provisional.len());
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    w.settle();
    try testing.expect(std.meta.eql(w.node.popCancelled().?.verify, job.job));
    try testing.expect(w.node.provisional.isEmpty());
    w.node.accounts.assertSound();
    try testing.expect(w.node.onCancelled(.{ .verify = job.job }));
    while (w.node.popRelease()) |_| {}
    w.node.auditBuffers();
}

test "a job cancelled and not yet given up is drained with the node's buffers, once" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    w.codec.proof = .pending;
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    _ = w.node.popUnverified().job;
    try w.node.endGroup(g, w.now);
    w.settle();
    try testing.expect(w.node.popCancelled() != null);
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept);
    try testing.expect(w.node.drainBuffer() != null and w.node.drainBuffer() == null);
}

test "a sender tied to an authority that installs is asked for what it sent only where a copy of its own passes the check" {
    var config = support.smallConfig();
    config.capacities.max_deferred_per_peer = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    w.node.start(w.now);
    w.codec.per_copy = true;
    const g = group(1);
    // Nothing is told of the group yet: copies that name a root not
    // installed tie their senders. Of the first sender's two, one is
    // kept; the second sender's is a copy of it, and waits nowhere.
    try testing.expect(w.recv(1, labChunk(g, 1, 2)));
    try testing.expect(!w.recv(1, labChunk(g, 2, 2)));
    try testing.expect(!w.recv(2, labChunk(g, 1, 2)));
    w.node.tie(2, g, 3, @as(types.Bytes32, @splat(2)));
    try testing.expect(w.node.tiedToRoot(1, .init(g, 2)) and w.node.tiedToRoot(2, .init(g, 1)));
    try testing.expectEqual(@as(usize, 1), w.node.pending.len());

    w.codec.roots[1] = @splat(2);
    try w.node.onAuthorityInstalled(@splat(2), w.now, w.catalog());
    w.settle();
    // The first sender's copy passed: it is asked for the other it sent.
    try testing.expect(w.node.accepted(&g, 1) and w.node.tied.isEmpty() and w.node.tied_of.isEmpty());
    try testing.expectEqual(@as(?PeerId, 1), w.node.reservedFor(.init(g, 2)));
    // The second sender had none to pass: its tie goes, and nothing is
    // asked of it.
    try testing.expect((w.node.pairs.offered(.{ 2, g }) orelse Bitmap.empty).isEmpty());
    try testing.expect(!w.node.tiedToRoot(2, .init(g, 1)) and !w.node.tiedToRoot(2, .init(g, 3)));
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "a tie on an authority that does not commit its group unparks nobody and offers nothing" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.node.start(w.now);
    w.codec.per_copy = true;
    const g = group(1);
    // The sender names a root before anything is told of the group, and
    // is tied to it.
    try testing.expect(w.recv(2, labChunk(g, 5, 9)));
    try testing.expect(w.node.tiedToRoot(2, .init(g, 5)));
    // The group is told of under another root; the sender offers it
    // whole, answers nothing and is parked.
    w.codec.roots[0] = @splat(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 1)));
    _ = w.advance(types.millis(50), 1 << 20);
    w.offer(2, g, support.allBits(8));
    try testing.expect(w.asksOf(2, g).popcount() > 0);
    _ = w.advance(types.millis(450), 1 << 20);
    w.settle();
    try testing.expect(w.node.parked(2, &g, w.now));
    // The root it named installs, for another group: the copy is refused
    // and is its sender's, which stays parked and is offered nothing.
    w.codec.refused = @splat(9);
    try w.node.onAuthorityInstalled(@splat(9), w.now, w.catalog());
    w.settle();
    try testing.expect(w.node.tied.isEmpty() and w.node.pending.isEmpty());
    try testing.expect(w.node.parked(2, &g, w.now));
    try testing.expect(!(w.node.pairs.offered(.{ 2, g }) orelse Bitmap.empty).has(5));
    try testing.expect(!w.node.accepted(&g, 5));
    try testing.expectEqual(@as(usize, 1), w.penalties());
}

test "a copy that names a root never installed answers no promise of a group the domain has told of" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    w.node.start(w.now);
    w.codec.per_copy = true;
    w.codec.roots[0] = @splat(1);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 1)));
    _ = w.advance(types.millis(50), 1 << 20);
    w.offer(2, g, support.allBits(8));
    const asked = w.asksOf(2, g).finite().?;
    try testing.expect(asked.popcount() > 0);
    // Every ask is answered with a frame that names a root nobody
    // installs: each waits, and none is an answer.
    var answers = asked.iterator();
    while (answers.next()) |index| {
        _ = w.recv(2, labChunk(g, index, 7));
        try testing.expect(w.node.promises.contains(.init(g, index), 2));
        try testing.expect(!w.node.tiedToRoot(2, .init(g, index)));
    }
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(2, .ties));
    _ = w.advance(types.millis(450), 1 << 20);
    w.settle();
    try testing.expect(w.node.parked(2, &g, w.now));
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "a tie that ends takes no index another tie of its sender holds" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.per_copy = true;
    w.domain.gate_open = false;
    const g = group(1);
    // The sender's copies wait for the domain's word at 1 and 2, and for
    // an authority at 2 and 3.
    w.node.tie(1, g, 1, null);
    w.node.tie(1, g, 2, null);
    w.node.tie(1, g, 2, @as(types.Bytes32, @splat(4)));
    w.node.tie(1, g, 3, @as(types.Bytes32, @splat(4)));
    w.offer(1, g, support.allBits(8));
    try testing.expectEqual(@as(usize, 2), w.node.tied.len());
    try testing.expect(w.node.tiedToRoot(1, .init(g, 1)) and w.node.tiedToRoot(1, .init(g, 3)));
    // The authority installs while the gate is closed: its tie goes. The
    // index the other tie holds is tied still, and its offer stays.
    try w.node.onAuthorityInstalled(@splat(4), w.now, w.catalog());
    w.settle();
    try testing.expectEqual(@as(usize, 1), w.node.tied.len());
    try testing.expect(w.node.tiedToRoot(1, .init(g, 1)) and w.node.tiedToRoot(1, .init(g, 2)));
    try testing.expect(!w.node.tiedToRoot(1, .init(g, 3)));
    const offered = w.node.pairs.offered(.{ 1, g }).?;
    try testing.expect(offered.has(2) and !offered.has(3) and offered.has(1));
}

test "the ties released are taken apart an index a unit of budget, and one cut short is seen again" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.per_copy = true;
    w.codec.n = 64;
    w.codec.k = 64;
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 2)));
    for (1..40) |index| w.node.tie(1, g, @intCast(index), @as(types.Bytes32, @splat(2)));
    w.codec.roots[1] = @splat(2);
    _ = try w.node.authing.put(.{ .authority = @as(types.Bytes32, @splat(2)) }, .{
        .lap = w.node.auth_pass.doom(),
        .outside_next = null,
        .retry_next = null,
    });
    // No call of `advance` does more of it than its budget and the first
    // index of a tie: the tie's indices take as many calls as they are.
    var calls: usize = 0;
    var most: usize = 0;
    while (w.node.auth_pass.active) : (calls += 1) {
        try testing.expect(calls < 4096);
        const before = (w.node.pairs.offered(.{ 1, g }) orelse Bitmap.empty).popcount();
        _ = w.advance(0, 4);
        most = @max(most, (w.node.pairs.offered(.{ 1, g }) orelse Bitmap.empty).popcount() - before);
    }
    try testing.expect(most <= 5 and calls >= 8);
    try testing.expect(w.node.tied.isEmpty() and w.node.accepted(&g, 0));
    try testing.expectEqual(@as(u32, 39), w.node.pairs.offered(.{ 1, g }).?.popcount());
}

test "an install that comes before the catalog answers for it uses nothing up: the copies wait, and are taken up at the group's word" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.per_copy = true;
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 2)));
    try testing.expect(w.recv(1, labChunk(g, 1, 2)));
    try testing.expect(w.node.tiedToRoot(1, .init(g, 0)));
    // The host says the root is installed while the type's check still
    // has its copies wait: they wait on, and their sender is tied still.
    try w.node.onAuthorityInstalled(@splat(2), w.now, w.catalog());
    w.settle();
    try testing.expectEqual(@as(usize, 2), w.node.pending.len());
    try testing.expect(w.node.tiedToRoot(1, .init(g, 0)) and w.node.tiedToRoot(1, .init(g, 1)));
    try testing.expectEqual(@as(usize, 0), w.penalties());
    // The catalog answers, and the group's word alone has them taken up.
    w.codec.roots[1] = @splat(2);
    try w.node.onGroupsAuthenticated(&.{g}, w.now, w.catalog());
    w.settle();
    try testing.expect(w.node.accepted(&g, 0) and w.node.accepted(&g, 1));
    try testing.expect(w.node.pending.isEmpty() and w.node.tied.isEmpty() and w.node.tied_of.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "a job cancelled holds its place and its sender's charge until the host says its worker stopped: connecting again gives a node no more" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    w.codec.proof = .pending;
    w.codec.n = 64;
    w.codec.k = 64;
    try w.link(2);
    const g = group(1);
    const ledger = w.node.accounts.ledger(.unverified);
    const share = ledger.limits.count_per_peer;
    try testing.expect(share * 4 < w.node.verify_jobs.len);
    // One node sends chunks whose proofs are the host's, closes, and
    // connects again, eight times over; the host is told to stop each
    // job and says nothing.
    var index: u32 = 0;
    var first: ?types.JobToken = null;
    for (0..8) |_| {
        try w.link(1);
        const sent = index;
        while (index < 64 and w.recv(1, labChunk(g, index, 0))) index += 1;
        while (true) switch (w.node.popUnverified()) {
            .job => |job| first = first orelse job.job,
            .again => {},
            .empty => break,
        };
        w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
        w.settle();
        // `advance` says that jobs are to be stopped.
        try testing.expectEqual(index > sent, w.advance(0, 16).cancels);
        while (w.node.popCancelled()) |_| {}
        try testing.expect(!w.advance(0, 16).cancels);
    }
    // It holds its share of the places and no more, charged to it still.
    try testing.expectEqual(share, index);
    try testing.expectEqual(share, w.node.cancelsOutstanding());
    try testing.expectEqual(share, ledger.count);
    try testing.expectEqual(w.node.verify_jobs.len - share, w.node.verify_free.len);
    // Another node's chunk has its place.
    try testing.expect(w.recv(2, labChunk(group(2), 0, 0)));
    // A verdict for a cancelled job is the host's word that it stopped:
    // the place, the charge and the buffer are free, and no second word
    // is needed, or taken.
    try testing.expectEqual(types.Validated.stale, w.node.onValidated(first.?, .accept, w.now, w.catalog()));
    try testing.expectEqual(share - 1, w.node.cancelsOutstanding());
    try testing.expectEqual(share, ledger.count);
    try testing.expect(w.node.popRelease() != null);
    try testing.expect(!w.node.onCancelled(.{ .verify = first.? }));
    try testing.expectEqual(types.Validated.stale, w.node.onValidated(first.?, .accept, w.now, w.catalog()));
    try testing.expectEqual(share - 1, w.node.cancelsOutstanding());
    w.node.auditBuffers();
    w.node.accounts.assertSound();
}

test "a sender whose copies named authorities that never installed while their group lived has one strike of the group" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    w.node.start(w.now);
    w.codec.per_copy = true;
    w.domain.ends_at = w.now + types.seconds(2);
    const g = group(1);
    // Before anything is told of the group, one sender names two roots
    // nobody installs and another the root that is installed next.
    try testing.expect(w.recv(2, labChunk(g, 5, 9)));
    try testing.expect(w.recv(2, labChunk(g, 6, 8)));
    try testing.expect(w.recv(3, labChunk(g, 1, 1)));
    try testing.expectEqual(@as(usize, 3), w.node.tied.len());
    w.codec.roots[0] = @splat(1);
    try w.node.onAuthorityInstalled(@splat(1), w.now, w.catalog());
    w.settle();
    try testing.expect(w.node.accepted(&g, 1));
    try testing.expectEqual(@as(usize, 2), w.node.tied.len());
    try testing.expectEqual(@as(u8, 0), w.node.strikesOf(2, w.now) + w.node.strikesOf(3, w.now));
    // The group's time runs out with the other roots never installed.
    _ = w.advance(types.seconds(2), 1 << 20);
    w.beat();
    w.settle();
    try testing.expect(w.node.tied.isEmpty() and w.node.tied_of.isEmpty());
    try testing.expectEqual(@as(u8, 1), w.node.strikesOf(2, w.now));
    try testing.expectEqual(@as(u8, 0), w.node.strikesOf(3, w.now));
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "the asks of a sender whose copy passed under an authority, of a group with no record yet, are made at once" {
    var config = support.smallConfig();
    config.capacities.max_deferred_per_peer = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 1);
    w.node.start(w.now);
    w.codec.per_copy = true;
    w.codec.proof = .pending;
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 1, 2)));
    try testing.expect(!w.recv(1, labChunk(g, 2, 2)));
    w.codec.roots[1] = @splat(2);
    try w.node.onAuthorityInstalled(@splat(2), w.now, w.catalog());
    // The copy is with the host for its proof and its group has no open
    // place: what its sender sent besides is asked for without waiting
    // for a heartbeat.
    for (0..8) |_| {
        if (!w.advance(0, 1 << 20).prompt) break;
    }
    try testing.expectEqual(@as(usize, 1), w.node.verifying.len());
    try testing.expect(!w.node.upkeep.active and w.node.upkeep.beat == 0);
    try testing.expectEqual(@as(?PeerId, 1), w.node.reservedFor(.init(g, 2)));
}
