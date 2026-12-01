//! Pull: offers, asks, promises and parks (seacast.md 4.3 to 4.5, 4.10;
//! seacast-lite.md 6).

const std = @import("std");
const assert = std.debug.assert;

const bitmap = @import("bitmap.zig");
const Bitmap = bitmap.Bitmap;
const collections = @import("collections.zig");
const InlineVec = collections.InlineVec;
const message = @import("message.zig");
const Have = message.Have;
const Want = message.Want;
const types = @import("types.zig");
const Ask = types.Ask;
const GroupId = types.GroupId;
const GroupIndex = types.GroupIndex;
const PeerId = types.PeerId;
const Timestamp = types.Timestamp;

pub const Asks = InlineVec(Ask, bitmap.max_bitmap_bits);
pub const Answers = InlineVec(GroupIndex, bitmap.max_bitmap_bits);

/// The node's part of pull. `Self` is a `Node`.
pub fn Methods(comptime Self: type) type {
    return struct {
        const Catalog = Self.Catalog;

        /// The host tells that the link to `peer` is slow, or no longer is.
        /// Kept until the connection closes; read only under
        /// `link_adaptive`.
        pub fn setLinkSlow(self: *Self, peer: PeerId, slow: bool) void {
            const slot = self.slots.getMut(peer) orelse return;
            slot.slow = slow;
        }

        pub fn linkSlow(self: *const Self, peer: PeerId) bool {
            if (!self.config.link_adaptive) return false;
            const slot = self.slots.get(peer) orelse return false;
            return slot.slow;
        }

        /// Whether an ask for `ask` to `peer` is promised or queued
        /// (`outstanding(q, a)`).
        pub fn outstanding(self: *const Self, peer: PeerId, ask: Ask) bool {
            return self.promises.contains(ask, peer) or self.sends.askWaiting(peer, ask);
        }

        /// Whether `peer`'s node is parked for `group` (`parked(p, a)`).
        pub fn parked(self: *const Self, peer: PeerId, group: *const GroupId, now: Timestamp) bool {
            const slot = self.slots.get(peer) orelse return false;
            const until = self.kept_parks.get(.{ slot.node_id, group.* }) orelse return false;
            return now < until.*;
        }

        /// A peer's offer, on a link that has joined its type (seacast.md
        /// 4.3 `on_offer`). Returns the asks to send it.
        pub fn onOffer(self: *Self, peer: PeerId, have: *const Have, now: Timestamp, catalog: Catalog) Asks {
            // stage: unimplemented
            _ = .{ self, peer, have, now, catalog };
            return .{};
        }

        /// A frame's WANTs, on a link that has joined their types
        /// (seacast.md 4.5 `on_want`). Returns the chunks to answer with.
        pub fn onWant(self: *Self, peer: PeerId, wants: []const Want, now: Timestamp, catalog: Catalog) Answers {
            // stage: unimplemented
            _ = .{ self, peer, wants, now, catalog };
            return .{};
        }

        /// Answers the standing requests for a chunk now held (seacast.md
        /// 4.5 `serve_standing`).
        pub fn serveStanding(self: *Self, group: GroupId, index: u32, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, group, index, now, catalog };
        }

        /// As a claimant: answers the probes that waited for a chunk now
        /// stored (seacast.md 4.6 `serve_waiting_probe`).
        pub fn serveWaitingProbe(self: *Self, group: GroupId, index: u32, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, group, index, now, catalog };
        }

        /// Whether `peer` may ask this node for `(group, index)`
        /// (`may_be_asked`).
        pub fn mayBeAsked(self: *const Self, peer: PeerId, group: *const GroupId, index: u32, catalog: Catalog) bool {
            // stage: unimplemented
            _ = .{ self, peer, group, index, catalog };
            return false;
        }

        /// Whether an ask for `ask` may be sent to `peer` now, which
        /// records it (seacast-lite.md 6.1 `may_ask(a, p)`).
        pub fn mayAsk(self: *Self, ask: Ask, peer: PeerId, now: Timestamp, catalog: Catalog) bool {
            // stage: unimplemented
            _ = .{ self, ask, peer, now, catalog };
            return false;
        }

        /// Retries an ask after `IWANT_WINDOW` closes (seacast-lite.md 6.1
        /// `retry_offer(a)`). Its timer has fired and is no longer armed.
        pub fn retryOffer(self: *Self, ask: Ask, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, ask, now, catalog };
        }

        /// Records `peer`'s offer of `ask` (seacast-lite.md 6.1
        /// `add_offer(a, p)`).
        pub fn addOffer(self: *Self, ask: Ask, peer: PeerId, now: Timestamp) void {
            // stage: unimplemented
            _ = .{ self, ask, peer, now };
        }

        pub fn dropOffer(self: *Self, group: GroupId, index: u32, peer: PeerId) void {
            // stage: unimplemented
            _ = .{ self, group, index, peer };
        }

        pub fn dropOffers(self: *Self, group: GroupId, bits: *const Bitmap, peer: PeerId) void {
            // stage: unimplemented
            _ = .{ self, group, bits, peer };
        }

        /// The asks of `group` with an offer on record (`ledger`).
        pub fn ledger(self: *const Self, group: *const GroupId) Asks {
            // stage: unimplemented
            _ = .{ self, group };
            return .{};
        }

        /// The promise of `ask` by `peer` ran out unanswered: its timer has
        /// fired and is the one on record, which this removes
        /// (`promise_due(a, p, at)`).
        pub fn promiseDue(self: *Self, ask: Ask, peer: PeerId, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, ask, peer, now, catalog };
        }

        /// Arms a doubling backoff retry when every announcer of `ask` is
        /// parked (`last_resort(a)`).
        pub fn lastResort(self: *Self, ask: Ask, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, ask, now, catalog };
        }

        /// Asks a parked announcer once more (`ask_parked(a)`). Its timer
        /// has fired and is no longer armed.
        pub fn askParked(self: *Self, ask: Ask, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, ask, now, catalog };
        }

        /// `group`'s count `n` is known now: the holdings, offers, asks,
        /// tries and promises of an index it has not go (seacast-lite.md
        /// 4.2 `drop_beyond`).
        pub fn dropBeyond(self: *Self, group: GroupId, n: u32) void {
            // stage: unimplemented
            _ = .{ self, group, n };
        }

        /// Strips the standing requests, route marks and `want_p` bits at
        /// or past `group`'s count `n` (seacast.md 4.5
        /// `drop_wants_beyond`).
        pub fn dropWantsBeyond(self: *Self, group: GroupId, n: u32) void {
            // stage: unimplemented
            _ = .{ self, group, n };
        }

        /// Closes the promises of `(group, index)`: every peer's, or all
        /// but `of_peer`'s own (`close_promises`).
        pub fn closePromises(self: *Self, group: GroupId, index: u32, of_peer: ?PeerId) void {
            // stage: unimplemented
            _ = .{ self, group, index, of_peer };
        }
    };
}
