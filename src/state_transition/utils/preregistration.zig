//! [New in PQ:EIP8205] Preregistrations bind an XMSS key to its withdrawal credentials (and a
//! validator's to its VRF root) before its deposit, so no earlier deposit can take the key.

const std = @import("std");
const Allocator = std.mem.Allocator;
const ct = @import("consensus_types");
const BeaconState = @import("fork_types").BeaconState;
const pq = @import("pq.zig");

pub const Kind = enum {
    validator,
    builder,

    fn field(comptime self: Kind) []const u8 {
        return switch (self) {
            .validator => "validator_preregistrations",
            .builder => "builder_preregistrations",
        };
    }

    pub fn List(comptime self: Kind) type {
        return switch (self) {
            .validator => ct.izar.ValidatorPreregistrations,
            .builder => ct.izar.BuilderPreregistrations,
        };
    }
};

/// `get_validator_preregistration` and `get_builder_preregistration`.
pub fn find(
    comptime kind: Kind,
    allocator: Allocator,
    state: *BeaconState(.izar),
    pubkey: *const pq.XmssPubkey,
) !?kind.List().Element.Type {
    var view = try state.inner.get(kind.field());
    try view.commit();
    const len = try view.length();
    var it = view.iteratorReadonly(0);
    for (0..len) |_| {
        const entry = (try it.nextValue()).?;
        if (std.mem.eql(u8, &entry.pubkey, pubkey)) return entry;
    }
    _ = allocator;
    return null;
}

pub fn count(comptime kind: Kind, state: *BeaconState(.izar)) !usize {
    var view = try state.inner.getReadonly(kind.field());
    return view.length();
}

pub fn append(comptime kind: Kind, state: *BeaconState(.izar), entry: *const kind.List().Element.Type) !void {
    var view = try state.inner.get(kind.field());
    try view.pushValue(entry);
}

/// `remove_validator_preregistration` and `remove_builder_preregistration`, which keep the order
/// of the others.
pub fn remove(
    comptime kind: Kind,
    allocator: Allocator,
    state: *BeaconState(.izar),
    pubkey: *const pq.XmssPubkey,
) !void {
    var view = try state.inner.get(kind.field());
    try view.commit();
    const entries = try view.getAllReadonlyValues(allocator);
    defer allocator.free(entries);

    var kept: kind.List().Type = .empty;
    defer kept.deinit(allocator);
    for (entries) |entry| {
        if (!std.mem.eql(u8, &entry.pubkey, pubkey)) try kept.append(allocator, entry);
    }
    if (kept.items.len == entries.len) return;
    try state.inner.setValue(kind.field(), &kept);
}
