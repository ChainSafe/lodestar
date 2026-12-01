const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const Allocator = std.mem.Allocator;
const types = @import("consensus_types");
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const BlockType = @import("fork_types").BlockType;
const BeaconBlock = @import("fork_types").BeaconBlock;
const BeaconBlockHeader = types.phase0.BeaconBlockHeader.Type;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const ZERO_HASH = @import("constants").ZERO_HASH;
const getBeaconProposer = @import("../cache/get_beacon_proposer.zig").getBeaconProposer;

pub fn processBlockHeader(
    comptime fork: ForkSeq,
    allocator: Allocator,
    epoch_cache: *const EpochCache,
    state: *BeaconState(fork),
    comptime block_type: BlockType,
    block: *const BeaconBlock(block_type, fork),
    diag: ?*Diagnostics,
) !void {
    errdefer |err| Diagnostics.fallback(
        diag,
        err,
        "operation=process_block_header block_slot={d} proposer_index={d}",
        .{ block.slot(), block.proposerIndex() },
    );
    const slot = try state.slot();

    // verify that the slots match
    if (block.slot() != slot) {
        try Diagnostics.fail(diag, error.BlockSlotMismatch, "expected={d} actual={d}", .{ slot, block.slot() });
    }

    // Verify that the block is newer than latest block header
    var latest_header_view = try state.latestBlockHeader();
    const latest_header_slot = try latest_header_view.get("slot");
    if (!(block.slot() > latest_header_slot)) {
        try Diagnostics.fail(
            diag,
            error.BlockNotNewerThanLatestHeader,
            "latest_header_slot={d} block_slot={d}",
            .{ latest_header_slot, block.slot() },
        );
    }

    // verify that proposer index is the correct index
    const proposer_index = try getBeaconProposer(fork, epoch_cache, state, slot, diag);
    if (block.proposerIndex() != proposer_index) {
        try Diagnostics.fail(
            diag,
            error.BlockProposerIndexMismatch,
            "slot={d} expected={d} actual={d}",
            .{ slot, proposer_index, block.proposerIndex() },
        );
    }

    // verify that the parent matches
    const header_parent_root = try latest_header_view.hashTreeRoot();
    if (!std.mem.eql(u8, block.parentRoot(), header_parent_root)) {
        try Diagnostics.fail(
            diag,
            error.BlockParentRootMismatch,
            "expected=0x{x} actual=0x{x}",
            .{ header_parent_root, block.parentRoot() },
        );
    }

    var body_root: [32]u8 = undefined;
    try block.body().hashTreeRoot(allocator, &body_root);
    // cache current block as the new latest block
    const latest_block_header: BeaconBlockHeader = .{
        .slot = slot,
        .proposer_index = proposer_index,
        .parent_root = block.parentRoot().*,
        .state_root = ZERO_HASH,
        .body_root = body_root,
    };
    try state.setLatestBlockHeader(&latest_block_header);

    // verify proposer is not slashed. Only once per block, may use the slower read from tree
    var validators_view = try state.validators();
    var proposer_validator_view = try validators_view.get(proposer_index);
    const proposer_slashed = try proposer_validator_view.get("slashed");
    if (proposer_slashed) {
        try Diagnostics.fail(
            diag,
            error.BlockProposerSlashed,
            "proposer_index={d} slot={d}",
            .{ proposer_index, slot },
        );
    }
}
