//! Whether a queued gossip message can be validated now or waits for the block or payload it
//! names, decided against the fork choice store by the thread that owns it. Unknown blocks and
//! payloads are reported for the host to search, which it may decline.

const std = @import("std");
const constants = @import("constants");
const fork_choice = @import("fork_choice");

const Store = fork_choice.Store;
const Root = [32]u8;

/// What a message needs from the block it names.
pub const Need = enum {
    /// A block: ready, searching the parent payload its bid builds on when fork choice lacks it.
    block,
    /// An execution payload bid: its parent block, and the parent payload as for a block.
    bid,
    /// An attestation or aggregate: its block, and the payload too when it votes for it.
    vote,
    /// A data column, or a payload attestation voting for the payload: its block. A payload it
    /// names but fork choice lacks is searched without waiting for it.
    payload_search,
    /// Its block.
    other,
};

pub const Check = struct {
    need: Need,
    root: Root,
    /// The parent block hash of a block's or bid's payload, null before Gloas.
    parent_block_hash: ?Root = null,
    payload_present: bool = false,
};

pub const Outcome = struct {
    decision: enum { ready, await_block, await_payload },
    search_block: bool = false,
    search_payload: bool = false,
};

pub fn decide(store: *const Store, check: Check) Outcome {
    const block = store.blockIndex(check.root);
    const search_block = block == null;
    switch (check.need) {
        .block, .bid => {
            const ready = check.need == .block or block != null;
            if (block) |index| if (check.parent_block_hash) |*hash| {
                if (!extends(store, index, hash) and finalizedDescendant(store, index)) {
                    if (defaultPayloadHash(store, index)) |default_hash| {
                        if (!std.mem.eql(u8, &default_hash, hash)) return .{
                            .decision = if (check.need == .block) .ready else .await_payload,
                            .search_payload = true,
                        };
                    }
                }
            };
            return .{ .decision = if (ready) .ready else .await_block, .search_block = search_block };
        },
        .vote => if (check.payload_present and !hasPayload(store, block)) return .{
            .decision = .await_payload,
            .search_block = search_block,
            .search_payload = true,
        },
        .payload_search => if (check.payload_present and !hasPayload(store, block)) return .{
            .decision = if (block != null) .ready else .await_block,
            .search_block = search_block,
            .search_payload = true,
        },
        .other => {},
    }
    return .{ .decision = if (block != null) .ready else .await_block, .search_block = search_block };
}

fn finalizedDescendant(store: *const Store, block: fork_choice.BlockIndex) bool {
    const checkpoint = store.getCheckpointBlock(block, store.finalized_checkpoint.epoch) orelse return false;
    return std.mem.eql(u8, &store.blockRoot(checkpoint), &store.finalized_checkpoint.root);
}

fn isGloas(store: *const Store, block: fork_choice.BlockIndex) bool {
    return store.blocks.items(.fork)[block].gte(.gloas);
}

/// Whether fork choice holds the payload of `block`: before Gloas the block carries it.
fn hasPayload(store: *const Store, block: ?fork_choice.BlockIndex) bool {
    const index = block orelse return false;
    return !isGloas(store, index) or store.blocks.items(.own_payload)[index] != fork_choice.store.NO_PAYLOAD;
}

/// Whether a variant of `block` ends in the payload `hash`: before Gloas the block's own one,
/// from Gloas on its delivered payload (FULL) or the parent payload its bid builds on (EMPTY).
fn extends(store: *const Store, block: fork_choice.BlockIndex, hash: *const Root) bool {
    const own = store.blocks.items(.own_payload)[block];
    if (!isGloas(store, block)) {
        return own < fork_choice.store.PRE_MERGE_PAYLOAD and std.mem.eql(u8, &store.payloadHash(own), hash);
    }
    if (own != fork_choice.store.NO_PAYLOAD and std.mem.eql(u8, &store.payloadHash(own), hash)) return true;
    return std.mem.eql(u8, &store.blocks.items(.bid_parent_block_hash)[block], hash);
}

/// The payload hash of `block`'s default variant: its own payload before Gloas, none before the
/// merge, and from Gloas on the parent payload its bid builds on, unknown for the anchor's
/// ancestors and a genesis anchor.
fn defaultPayloadHash(store: *const Store, block: fork_choice.BlockIndex) ?Root {
    if (isGloas(store, block)) {
        const hash = store.blocks.items(.bid_parent_block_hash)[block];
        return if (std.mem.eql(u8, &hash, &constants.ZERO_HASH)) null else hash;
    }
    const own = store.blocks.items(.own_payload)[block];
    return if (own < fork_choice.store.PRE_MERGE_PAYLOAD) store.payloadHash(own) else null;
}

test {
    _ = @import("dependency_test.zig");
}
