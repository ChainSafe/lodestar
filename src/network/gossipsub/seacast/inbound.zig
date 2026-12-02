//! Gossipsub's hand-over of what it receives for SEACAST to the binding: the
//! messages of the segment topic and the control IDs that are SEACAST's. None of
//! it enters the stock message path, and none is counted against the stock
//! per-heartbeat IHAVE and IDONTWANT quotas: the node has its own limits.
//!
//! An item is charged to the turn's work before anything is changed, so one
//! refused for credits is offered again whole.

const std = @import("std");
const seacast = @import("seacast");
const snappy = @import("snappy");
const Gossipsub = @import("../Gossipsub.zig");
const constants = @import("../constants.zig");
const protobuf = @import("../protobuf.zig");
const topic_mod = @import("../topic.zig");
const turn_mod = @import("../turn.zig");
const binding_mod = @import("binding.zig");
const control = @import("control.zig");
const wire = @import("wire.zig");

const Binding = binding_mod.Binding;
const Credits = turn_mod.Credits;
const Progress = turn_mod.Progress;
const Turn = turn_mod.Turn;
const payload = seacast.eth.payload;

/// The IDs of one list, as the schema bounds them.
const ids_max: usize = constants.max_iwant_ids_per_rpc;

fn controlWork(body_len: usize) usize {
    return 4 * body_len;
}

fn begin(g: *Gossipsub, binding: *Binding, index: u16, now_ns: u64) void {
    if (g.sessions.rows[index].io.rpc) |*rpc| {
        if (rpc.seacast) return;
        rpc.seacast = true;
    }
    binding.frameBegin(index, now_ns);
}

/// An item given outside an RPC is an RPC of its own.
fn end(g: *Gossipsub, binding: *Binding, index: u16, now_ns: u64) void {
    if (g.sessions.rows[index].io.rpc == null) binding.frameEnd(index, now_ns);
}

fn belowGossip(g: *Gossipsub, index: u16, now_ms: u64) bool {
    return g.peers.score(g.logical(index), now_ms) < g.options.score_params.gossip_threshold;
}

/// A message on a segment topic.
pub fn message(g: *Gossipsub, binding: *Binding, index: u16, topic: u16, data: []const u8, turn: *Turn, peer: *Credits) Progress {
    const now = turn.now;
    if (topic != binding.topic or !g.overlay.subscribed(topic)) return .done;
    const declared = if (data.len > wire.chunk_data_max) 0 else snappy.raw.uncompressedLength(data) catch 0;
    const workspace = turn.workspace(peer);
    if (!workspace.charge(&g.options, @min(data.len, wire.chunk_data_max), @min(declared, payload.max_frame_bytes))) return .credits;
    begin(g, binding, index, now.nanos());
    if (binding.chunk(index, data, now.nanos()) == .malformed) {
        const conn = g.sessions.rows[index].conn;
        std.log.scoped(.network_gossip).debug("invalid_segment connection={d}:{d} compressed_bytes={d}", .{ conn.index, conn.generation, data.len });
        g.peers.invalid(g.logical(index), topic);
    }
    end(g, binding, index, now.nanos());
    return .done;
}

/// An IHAVE. Null: not on a segment topic, and the stock handler's. One on a segment topic
/// the binding does not follow, as that of the fork digest before, is taken and not read.
pub fn ihave(g: *Gossipsub, binding: *Binding, index: u16, item: protobuf.IHave, turn: *Turn, peer: *Credits) ?Progress {
    const now = turn.now;
    const match = g.overlay.namespace.lookup(item.topic) orelse return null;
    if (match.kind != .execution_payload_segment) return null;
    const topic = match.ordinal;
    const workspace = turn.workspace(peer);
    if (!workspace.chargeWork(&g.options, controlWork(item.body.len))) return .credits;
    if (topic != binding.topic or !g.overlay.subscribed(topic) or belowGossip(g, index, now.millis())) return .done;
    begin(g, binding, index, now.nanos());
    var part: binding_mod.Node.Rpc = .{};
    var ids = item.ids();
    for (0..ids_max + 1) |_| {
        const id = (ids.next() catch break) orelse break;
        binding.offer(index, &part, id, now.nanos());
    }
    binding.takePart(index, &part, now.nanos());
    end(g, binding, index, now.nanos());
    return .done;
}

/// The IDs of an IWANT that are SEACAST's. The stock handler passes them over.
pub fn iwant(g: *Gossipsub, binding: *Binding, index: u16, item: protobuf.IdList, turn: *Turn) void {
    const now = turn.now;
    if (belowGossip(g, index, now.millis())) return;
    var part: binding_mod.Node.Rpc = .{};
    var begun = false;
    var ids = item.ids();
    for (0..ids_max + 1) |_| {
        const id = (ids.next() catch break) orelse break;
        if (!control.isSeacast(id)) continue;
        if (!begun) begin(g, binding, index, now.nanos());
        begun = true;
        binding.want(index, &part, id, now.nanos());
    }
    if (!begun) return;
    binding.takePart(index, &part, now.nanos());
    end(g, binding, index, now.nanos());
}

/// The IDs of an IDONTWANT that are SEACAST's. The stock handler passes them over. The
/// list is charged before it is read, whatever its IDs are.
pub fn idontwant(g: *Gossipsub, binding: *Binding, index: u16, item: protobuf.IdList, turn: *Turn, peer: *Credits) Progress {
    const now = turn.now;
    const workspace = turn.workspace(peer);
    if (!workspace.chargeWork(&g.options, controlWork(item.body.len))) return .credits;
    var probe = item.ids();
    const any = for (0..ids_max + 1) |_| {
        const id = (probe.next() catch break false) orelse break false;
        if (control.isSeacast(id)) break true;
    } else false;
    if (!any) return .done;
    begin(g, binding, index, now.nanos());
    var ids = item.ids();
    for (0..ids_max + 1) |_| {
        const id = (ids.next() catch break) orelse break;
        if (control.isSeacast(id)) binding.holding(index, id);
    }
    end(g, binding, index, now.nanos());
    return .done;
}

/// `index`'s RPC has no more items.
pub fn frameEnd(g: *Gossipsub, binding: *Binding, index: u16, now_ns: u64) void {
    const rpc = &(g.sessions.rows[index].io.rpc orelse return);
    if (rpc.seacast) binding.frameEnd(index, now_ns);
}

/// After `Binding.advance`: where the segment topic changed, the binding is told what
/// gossipsub holds of every session on the topic it follows now.
pub fn resync(g: *Gossipsub, binding: *Binding, now_ms: u64) void {
    if (!binding.takeResync()) return;
    const context = g.overlayContext(now_ms);
    for (g.sessions.rows, 0..) |*row, index| {
        if (row.active) g.overlay.seacastChanged(&context, binding.topic, @intCast(index));
    }
}

/// The turn's end: the node's penalties go to the peers' scores, and what else it
/// hands back to the binding.
pub fn drain(g: *Gossipsub, binding: *Binding) void {
    const bound = binding.node.config.capacities.max_penalties;
    for (0..bound + 1) |_| {
        const penalty = binding.popPenalty() orelse break;
        const ref = penalty.ref orelse continue;
        if (!g.peers.matches(ref)) {
            binding.counters.penalties_stale +|= 1;
            continue;
        }
        switch (penalty.reason) {
            .invalid_chunk_level1 => g.peers.invalid(ref, binding.topic),
            .invalid_have_bitmap => g.peers.penalize(ref, .malformed_rpc),
            // An ask its asker's own holding overtook: counted, not scored, as pq-silver and Prysm do.
            .asked_for_claimed_chunk => {},
        }
    } else unreachable;
    binding.drain();
    // A payload that came whole on its own topic is not delivered again. One delivered
    // here is a duplicate there while its verdict is awaited, and known there for good
    // only once it is accepted (`Gossipsub.reportBody`, seacast-bindings.md 4).
    const now_ms = g.last_now_ms;
    binding.expireBodies(now_ms);
    for (0..binding.bodies.len + 1) |_| {
        const body = binding.freshBody() orelse break;
        if (g.messages.known(body.id, now_ms)) {
            _ = binding.bodyDone(body.token, .duplicate, binding.clock_ns);
            continue;
        }
        if (g.message_sink) |sink| if (sink.deliver) |deliver| {
            const told = offer(g, binding, sink.context, deliver, body, now_ms);
            if (told == .full) break;
            if (told == .ignored) {
                _ = binding.bodyDone(body.token, .ignored, binding.clock_ns);
                continue;
            }
        };
        body.ready = true;
    } else unreachable;
}

/// Offers a decoded body to the application as a message of the whole payload's topic,
/// with the deadline a message validated there has. One it has no room for waits, the
/// body's slot with it, and is offered again each turn until the deadline of its first
/// offer.
fn offer(g: *Gossipsub, binding: *Binding, context: *anyopaque, deliver: *const fn (*anyopaque, *const Gossipsub.DecodedMessage) Gossipsub.Delivered, body: *binding_mod.Body, now_ms: u64) Gossipsub.Delivered {
    const name = g.overlay.topicString(body.topic);
    const canonical = topic_mod.parseCanonical(name) orelse return .ignored;
    const deadline = now_ms +| g.messages.validation.timeout_ms;
    if (body.deadline_ms == 0) body.deadline_ms = deadline;
    const told = deliver(context, &.{ .token = body.token, .id = body.id, .canonical = canonical, .topic = name, .bytes = body.bytes(), .admitted_ms = now_ms, .deadline = deadline });
    switch (told) {
        .admitted => body.deadline_ms = deadline,
        .full => binding.counters.bodies_deferred +|= 1,
        .ignored => {},
    }
    return told;
}
