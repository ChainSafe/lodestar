//! Gossipsub's out stream as the SEACAST node's writer (seacast-lite.md 7): the
//! lane an entry leaves by, beside the stock critical, control and data lanes.
//!
//! An entry is taken from the node only when the stream is free, takes writes
//! and the turn has the output for a buffer of it, and then holds the stream
//! until it is whole on the wire: `Outbox.active` is `.seacast` from the entry's
//! first byte to its last, under the stock deadline of an active frame.
//!
//! The entry has a deadline of its own beside it (`Config.write_timeout_ms`), which
//! is the node's and no fault of the peer's: an entry not whole by it takes the peer
//! out of the node (`Binding.writeAborted`), and no more. The frames already begun
//! still go out whole, as stock frames do, and the stream, the session and the
//! peer's score are as they were. The deadline is judged once the turn has written
//! what the stream takes, so a host that was held up charges nobody for it. A
//! stream that is reset under an entry takes the peer out of the node likewise.

const std = @import("std");
const seacast = @import("seacast");
const Gossipsub = @import("../Gossipsub.zig");
const turn_mod = @import("../turn.zig");
const binding_mod = @import("binding.zig");

const assert = std.debug.assert;
const Binding = binding_mod.Binding;
const Credits = turn_mod.Credits;
const Now = @import("../../types.zig").Now;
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
        if (!row.active or !takesEntry(g, index)) continue;
        if (binding.blocked(index)) binding.setBlocked(index, false);
        if (binding.offersDue(index) and !row.io.tx.seacast_pending) {
            row.io.tx.seacast_pending = true;
            g.settle(index);
        }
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
                tx.active_deadline_ms = now.millis() +| tx.active_send_timeout_ms;
                // Offers that waited for the heartbeat are no entry of the node's.
                tx.seacast_deadline_ms = if (binding.writing(index)) binding.writeDeadline(index) else null;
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
    // The frames of an entry the node gave up: nothing follows them.
    if (!binding.writing(index)) return;
    const segment = binding.writeNext(index, &tx.small_frame) orelse {
        tx.seacast_deadline_ms = null;
        return;
    };
    tx.active = .{ .seacast = .{ .start = segment.start, .end = segment.end } };
    tx.active_deadline_ms = g.last_now_ms +| tx.active_send_timeout_ms;
}

/// The deadline of the entry `index` writes passed. A stream that takes writes is written
/// to first, and judged after (`flushed`): one that takes none cannot finish the entry in
/// this turn.
pub fn due(g: *Gossipsub, binding: *Binding, index: u16, now: Now) void {
    const tx = &g.sessions.rows[index].io.tx;
    assert(tx.seacast_deadline_ms != null and binding.writing(index));
    tx.seacast_deadline_ms = null;
    if (!tx.ready) giveUp(g, binding, index, now);
}

/// After the turn's writes to `index`: an entry past its deadline and still not whole is
/// given up.
pub fn flushed(g: *Gossipsub, binding: *Binding, index: u16, now: Now) void {
    if (!g.sessions.rows[index].active or !binding.writing(index)) return;
    if (now.millis() < binding.writeDeadline(index)) return;
    giveUp(g, binding, index, now);
}

/// The node hears no more of the entry: its peer is taken out of the node and connected
/// again as a new one. The segment being written stays the stream's active frame.
fn giveUp(g: *Gossipsub, binding: *Binding, index: u16, now: Now) void {
    const tx = &g.sessions.rows[index].io.tx;
    assert(tx.active == .seacast);
    tx.seacast_deadline_ms = null;
    binding.writeAborted(index, now.nanos());
    assert(!binding.writing(index));
}

test {
    _ = @import("writer_test.zig");
}
