//! Holdings, claims, probes, repair and sampling (seacast.md 4.6, 4.10).

const std = @import("std");
const assert = std.debug.assert;

const Bitmap = @import("bitmap.zig").Bitmap;
const message = @import("message.zig");
const Have = message.Have;
const Want = message.Want;
const ProbeOutcome = @import("state.zig").ProbeOutcome;
const Token = @import("timers.zig").Token;
const types = @import("types.zig");
const GenerationPeerId = types.GenerationPeerId;
const GroupId = types.GroupId;
const PeerId = types.PeerId;
const RepairVerdict = types.RepairVerdict;
const Timestamp = types.Timestamp;

/// The node's part of repair. `Self` is a `Node`.
pub fn Methods(comptime Self: type) type {
    return struct {
        const Catalog = Self.Catalog;

        /// The probe's verdict, once, or none. Settled, the probe's ask is
        /// gated again (seacast.md 4.6 `settle_probe`).
        pub fn settleProbe(self: *Self, group: GroupId, verdict: ProbeOutcome) void {
            const record = self.groups.getMut(&group) orelse return;
            record.probe_ok = verdict;
            if (record.probe) |index| _ = self.probe_asks.remove(.init(group, index));
        }

        /// Whether `want`'s ask of `index` to `peer` is our probe of it,
        /// not yet answered or judged: written even if another peer's copy
        /// came first (`probe_waits`).
        pub fn probeWaits(self: *const Self, peer: PeerId, want: *const Want, index: u32) bool {
            if (!want.probe) return false;
            const record = self.groups.get(&want.group) orelse return false;
            if (record.deferred != true or record.probe_ok != null) return false;
            const probed = self.slots.resolve(record.probed orelse return false) orelse return false;
            return probed == peer and record.probe != null and record.probe.? == index;
        }

        /// A peer's holding, of a type the node has joined (seacast.md 4.6
        /// `on_holding`).
        pub fn onHolding(self: *Self, peer: PeerId, have: Have, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, peer, have, now, catalog };
        }

        /// The claimant's own copy of the probed index passes the probe
        /// (seacast.md 4.6 `probe_answer`).
        pub fn probeAnswer(self: *Self, group: GroupId, index: u32, sender: PeerId) void {
            // stage: unimplemented
            _ = .{ self, group, index, sender };
        }

        /// Our holdings with those of our relation peers that have not
        /// claimed the group whole (`known_in_scope(g)`).
        pub fn knownInScope(self: *const Self, group: *const GroupId, catalog: Catalog) Bitmap {
            // stage: unimplemented
            _ = .{ self, group, catalog };
            return .empty;
        }

        pub fn knownAcross(self: *const Self, group: *const GroupId, catalog: Catalog) Bitmap {
            // stage: unimplemented
            _ = .{ self, group, catalog };
            return .empty;
        }

        pub fn owedMissing(self: *const Self, group: *const GroupId, catalog: Catalog) bool {
            // stage: unimplemented
            _ = .{ self, group, catalog };
            return false;
        }

        /// Whether `group` needs this node's repair (seacast.md 4.6
        /// `repair_verdict`). Only verified evidence says it does not (rule
        /// R12).
        pub fn repairVerdict(self: *Self, group: GroupId, now: Timestamp, catalog: Catalog) RepairVerdict {
            // stage: unimplemented
            _ = .{ self, group, now, catalog };
            return .not_repaired;
        }

        pub fn askCustodian(self: *Self, group: GroupId, index: u32, now: Timestamp, catalog: Catalog) bool {
            // stage: unimplemented
            _ = .{ self, group, index, now, catalog };
            return false;
        }

        /// The delayed decode duty of `group` is due (`reconsider(g, at)`).
        /// Its timer has fired and is no longer armed.
        pub fn reconsider(self: *Self, group: GroupId, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, group, now, catalog };
        }

        /// `peer` claims `group` whole (seacast.md 4.6 `note_claim`).
        pub fn noteClaim(self: *Self, peer: PeerId, group: GroupId, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, peer, group, now, catalog };
        }

        pub fn deferOnClaim(self: *Self, group: GroupId, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, group, now, catalog };
        }

        /// Pushes or offers the chunks of `group` rebuilt at
        /// `new_indices` (seacast.md 4.6 `push_rebuilt`).
        pub fn pushRebuilt(
            self: *Self,
            group: GroupId,
            new_indices: []const u32,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            // stage: unimplemented
            _ = .{ self, group, new_indices, now, catalog };
        }

        /// Asks for `bits` of `group` as a sampler (seacast.md 4.10
        /// `sample`).
        pub fn sample(self: *Self, group: GroupId, bits: Bitmap, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, group, bits, now, catalog };
        }

        /// A sampler's wait on `peer` ran out (`resample(g, i, q, first)`).
        /// `timer` is the one that fired: stale unless it is the one the
        /// sample has on record.
        pub fn resample(
            self: *Self,
            group: GroupId,
            index: u32,
            peer: ?GenerationPeerId,
            first: bool,
            timer: Token,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            // stage: unimplemented
            _ = .{ self, group, index, peer, first, timer, now, catalog };
        }
    };
}
