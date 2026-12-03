//! The payload's domain on this binding. `committed`: `payload.Domain` decides.
//! `devnet_first_seen`, the stand-in for devnets whose bids commit no segment descriptor: the first
//! `groups_per_slot` groups seen for a live slot are taken as authentic, as pq-silver and Prysm's
//! interim authority take them.
//!
//! A group is admitted before its first chunk's proof is checked. So that one peer does not spend a
//! slot's admissions on groups that carry nothing, a node has one group of a slot admitted with no
//! chunk proven at a time (`ChainMirror.admit`). A peer whose groups do pass their proofs, or as
//! many identities as a slot has places, can still take them all.

const std = @import("std");
const seacast = @import("seacast");
const ChainMirror = @import("chain_mirror.zig").ChainMirror;

const Bytes32 = seacast.Bytes32;
const GroupId = seacast.GroupId;
const ValidationResult = seacast.ValidationResult;
const payload = seacast.eth.payload;

pub const Domain = struct {
    chain: *ChainMirror,

    pub fn authenticate(self: *Domain, group: *const GroupId, header_id: *const Bytes32, group_context: []const u8) ValidationResult {
        if (self.chain.config.mode == .committed) {
            var committed: payload.Domain(ChainMirror) = .{ .chain = self.chain };
            return committed.authenticate(group, header_id, group_context);
        }
        if (group.type_id != payload.payload_type or group.index != 0) return .reject;
        const named = payload.Context.fromBytes(group_context) orelse return .reject;
        // A peer that has not the block cannot tell, and passes the chunk on in good faith.
        if (self.chain.blockSlot(&named.beacon_block_root)) |slot| {
            if (slot != named.slot) return .ignore;
        }
        if (self.chain.admitted(&group.key)) return .accept;
        if (self.chain.deadline(named.slot) == null) return .ignore;
        return switch (self.chain.admit(group.key, named.slot, self.chain.sender)) {
            .admitted, .known => .accept,
            .full => .ignore,
        };
    }

    pub fn authenticable(self: *const Domain, group: *const GroupId) bool {
        if (group.type_id != payload.payload_type or group.index != 0) return false;
        return self.chain.commits(&group.key);
    }

    pub fn deadline(self: *const Domain, group: *const GroupId, group_context: []const u8) seacast.host.Deadline {
        _ = group;
        const named = payload.Context.fromBytes(group_context) orelse return .outside;
        const end = self.chain.deadline(named.slot) orelse return .outside;
        return .{ .at = end };
    }
};

test {
    _ = @import("devnet_domain_test.zig");
}
