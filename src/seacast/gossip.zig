//! The heartbeat and its gossip (seacast.md 4.8, seacast-lite.md 6.4).

const GroupBitmap = @import("state.zig").GroupBitmap;
const types = @import("types.zig");
const PeerId = types.PeerId;
const Timestamp = types.Timestamp;

/// The node's part of the heartbeat. `Self` is a `Node`.
pub fn Methods(comptime Self: type) type {
    return struct {
        const Catalog = Self.Catalog;

        /// Heartbeat maintenance (seacast.md 4.8 `on_heartbeat`). The next
        /// heartbeat is armed already. Every walk here runs within a budget
        /// and goes on at the next `advance` (rule R9).
        pub fn onHeartbeat(self: *Self, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, now, catalog };
        }

        /// Sends one peer's paced gossip (seacast-lite.md 6.4
        /// `on_pace_tick`). The tick's timer has fired and `pace_timer` is
        /// null.
        pub fn onPaceTick(self: *Self, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, now, catalog };
        }

        /// Offers `group_bits` to `peer` (`send_gossip(q, ids)`).
        pub fn sendGossip(
            self: *Self,
            peer: PeerId,
            group_bits: []const GroupBitmap,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            // stage: unimplemented
            _ = .{ self, peer, group_bits, now, catalog };
        }

        /// Counts down what lives in heartbeats and drops what ran out,
        /// within `budget`. Returns whether every table was seen.
        pub fn expireHeartbeatTtls(self: *Self, now: Timestamp, budget: *u32) bool {
            // stage: unimplemented
            _ = .{ self, now, budget };
            return true;
        }
    };
}
