const std = @import("std");
const Allocator = std.mem.Allocator;
const ct = @import("consensus_types");
const BeaconState = @import("fork_types").BeaconState;
const computeEpochAtSlot = @import("../utils/epoch.zig").computeEpochAtSlot;

/// [New in PQ:EIP8205] Removes the validator and builder preregistrations that have expired.
/// Expiry uses the epoch of the latest payload bid, since that payload's execution requests are
/// applied only in the next block.
pub fn processPreregistrationExpiry(allocator: Allocator, state: *BeaconState(.izar)) !void {
    var bid = try state.inner.getReadonly("latest_execution_payload_bid");
    const latest_payload_epoch = computeEpochAtSlot(try bid.get("slot"));
    try removeExpired(ct.izar.ValidatorPreregistrations, allocator, state, "validator_preregistrations", latest_payload_epoch);
    try removeExpired(ct.izar.BuilderPreregistrations, allocator, state, "builder_preregistrations", latest_payload_epoch);
}

fn removeExpired(
    comptime List: type,
    allocator: Allocator,
    state: *BeaconState(.izar),
    comptime field: []const u8,
    latest_payload_epoch: u64,
) !void {
    var view = try state.inner.get(field);
    try view.commit();
    const entries = try view.getAllReadonlyValues(allocator);
    defer allocator.free(entries);

    var kept: List.Type = .empty;
    defer kept.deinit(allocator);
    for (entries) |entry| {
        if (latest_payload_epoch < entry.expiry_epoch) try kept.append(allocator, entry);
    }
    if (kept.items.len == entries.len) return;
    try state.inner.setValue(field, &kept);
}
