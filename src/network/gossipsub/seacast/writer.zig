//! Gossipsub's out stream as the SEACAST node's writer (seacast-lite.md 7): the
//! lane an entry leaves by, beside the stock critical, control and data lanes.
//!
//! An entry is taken from the node only when the stream is free, takes writes
//! and the turn has the output for a buffer of it, and then holds the stream
//! until it is whole on the wire: `Outbox.active` is `.seacast` from the entry's
//! first byte to its last, with the entry's own deadline as the active frame's.
//! A stream that is reset under it, by that deadline or otherwise, takes the
//! peer out of the node (`Binding.writeAborted`).

const std = @import("std");
const seacast = @import("seacast");
const Gossipsub = @import("../Gossipsub.zig");
const turn_mod = @import("../turn.zig");
const binding_mod = @import("binding.zig");

const assert = std.debug.assert;
const Binding = binding_mod.Binding;
const Credits = turn_mod.Credits;
const Turn = turn_mod.Turn;
const payload = seacast.eth.payload;

/// Entries taken in one call that wrote nothing, before the session waits a turn.
const silent_max: usize = 4;

fn takesEntry(g: *const Gossipsub, index: u16) bool {
    const row = &g.sessions.rows[index];
    return row.active and row.outStream() != null and row.io.tx.ready;
}

/// Brings what the node takes of each session's writer in line with its out stream, and
/// marks the sessions the node has entries for. Every session is looked at once.
pub fn wake(g: *Gossipsub, binding: *Binding) void {
    for (g.sessions.rows, 0..) |*row, position| {
        const index: u16 = @intCast(position);
        if (!row.active or !binding.blocked(index)) continue;
        if (takesEntry(g, index)) binding.setBlocked(index, false);
    }
    // The node names its ready peers in turn: the first to come round again ends the walk.
    var first: ?u16 = null;
    for (0..g.sessions.rows.len + 1) |_| {
        const index = binding.nextWritable() orelse break;
        if (!takesEntry(g, index)) {
            binding.setBlocked(index, true);
            continue;
        }
        if (first == index) break;
        first = first orelse index;
        g.sessions.rows[index].io.tx.seacast_pending = true;
        g.settle(index);
    }
}

/// Before a segment is borrowed for `index`: with the stream free and the node's turn
/// among the lanes, the next entry is encoded and becomes the active frame.
pub fn prepare(g: *Gossipsub, binding: *Binding, index: u16, turn: *Turn, peer: *Credits) void {
    const row = &g.sessions.rows[index];
    const tx = &row.io.tx;
    if (tx.active != .none or !tx.seacast_pending) return;
    if (tx.critical.count > 0 or tx.subscription_dirty.count() > 0) return;
    if (tx.seacast_last and (tx.control.count > 0 or tx.data.count > 0)) return;
    const output = @min(binding_mod.write_bytes, g.options.output_per_peer, g.options.output_per_pump);
    if (peer.output < output or turn.budget.output < output) return;
    if (peer.work == 0 or turn.budget.work == 0) return;
    const now = turn.now;
    const holdings = row.outbound.live.version == .v1_2;
    for (0..silent_max) |_| {
        const chunks = binding.counters.chunks_sent;
        const begun = binding.writeBegin(index, &tx.small_frame, holdings, now.nanos(), now.millis() +| binding.config.write_timeout_ms);
        if (binding.counters.chunks_sent != chunks) {
            const work = 2 * payload.max_frame_bytes;
            turn.budget.work -|= work;
            peer.work -|= work;
        }
        switch (begun) {
            .segment => |segment| {
                tx.active = .{ .seacast = .{ .start = segment.start, .end = segment.end } };
                tx.active_deadline_ms = binding.writeDeadline(index);
                return;
            },
            .silent, .again => {},
            .idle => {
                tx.seacast_pending = false;
                return;
            },
        }
    }
}

/// The active segment of `index` was written whole: the entry's next, if it has one,
/// takes its place at once.
pub fn written(g: *Gossipsub, binding: *Binding, index: u16) void {
    const tx = &g.sessions.rows[index].io.tx;
    assert(tx.active == .none);
    const segment = binding.writeNext(index, &tx.small_frame) orelse return;
    tx.active = .{ .seacast = .{ .start = segment.start, .end = segment.end } };
    tx.active_deadline_ms = binding.writeDeadline(index);
}

test {
    _ = @import("writer_test.zig");
}
