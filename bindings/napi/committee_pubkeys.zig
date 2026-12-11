//! JS API for the chain's committee pubkey aggregates (`BeaconChain.committee_pubkeys`).
const std = @import("std");
const zapi = @import("zapi:zapi");
const js = zapi.js;
const napi = zapi.napi;
const CommitteePubkeys = @import("state_transition").CommitteePubkeys;
const BeaconChain = @import("beacon_node").chain.BeaconChain;
const committee_pubkeys_cache = @import("beacon_node").chain.committee_pubkeys_cache;

const beacon_chain = @import("./beacon_chain.zig");

const allocator = std.heap.c_allocator;

pub const MAX_ENTRIES = committee_pubkeys_cache.MAX_ENTRIES;

// `chain` stays valid: the chain lives until last-env cleanup, which runs after tasks finish.
const ComputeTask = struct {
    io: std.Io,
    chain: *BeaconChain,
    shuffling: ?[]u32,
    slots_per_epoch: u32,
    committees_per_slot: u32,
    entryIndex: usize,
    reserved: bool = true,

    pub fn compute(self: *ComputeTask) !void {
        const cache = &self.chain.committee_pubkeys;
        cache.setEntry(self.entryIndex, try CommitteePubkeys.init(
            allocator,
            self.io,
            &self.chain.pubkey_cache,
            self.shuffling.?,
            self.slots_per_epoch,
            self.committees_per_slot,
            cache.entryStorage(self.entryIndex)[0..],
        ));
        self.shuffling = null;
    }

    pub fn resolve(self: *ComputeTask, _: napi.Env) !js.Number {
        const id = try self.chain.committee_pubkeys.publish(self.io, self.entryIndex);
        self.reserved = false;
        return js.Number.from(id);
    }

    pub fn deinit(self: *ComputeTask) void {
        if (self.reserved) self.chain.committee_pubkeys.unreserve(self.io, self.entryIndex);
        if (self.shuffling) |shuffling| allocator.free(shuffling);
    }
};

/// Aggregate the pubkeys of every committee of a shuffling on a libuv worker
/// thread. `shuffling` is copied before this returns. Throws when the cache and
/// the computations in flight already hold `MAX_ENTRIES`.
///
/// JS: committeePubkeys.compute(shuffling, slotsPerEpoch, committeesPerSlot) → Promise<number>
pub fn compute(shuffling: js.Uint32Array, slots_per_epoch: js.Number, committees_per_slot: js.Number) !js.Value {
    const chain = try beacon_chain.state.get();
    const io = js.io();
    const slots = try slots_per_epoch.toU32Exact();
    const count = try committees_per_slot.toU32Exact();

    const entryIndex = try chain.committee_pubkeys.reserve(io);
    errdefer chain.committee_pubkeys.unreserve(io, entryIndex);
    const owned = try allocator.dupe(u32, try shuffling.toSlice());
    errdefer allocator.free(owned);

    return js.spawn(ComputeTask, .{
        .io = io,
        .chain = chain,
        .shuffling = owned,
        .slots_per_epoch = slots,
        .committees_per_slot = count,
        .entryIndex = entryIndex,
    }, "committeePubkeys.compute");
}

/// JS: committeePubkeys.release(id) → boolean, false if `id` is unknown
pub fn release(id: js.Number) !js.Boolean {
    const chain = try beacon_chain.state.get();
    return js.Boolean.from(try chain.committee_pubkeys.remove(js.io(), try id.toU32Exact()));
}

/// JS: committeePubkeys.size() → number
pub fn size() !js.Number {
    const chain = try beacon_chain.state.get();
    return js.Number.from(chain.committee_pubkeys.readyCount(js.io()));
}
