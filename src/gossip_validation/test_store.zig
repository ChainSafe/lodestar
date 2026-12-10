//! A fork choice store fixture for tests: blocks by tag, with deterministic roots and payload hashes.

const std = @import("std");
const config = @import("config");
const fork_choice = @import("fork_choice");

const Checkpoint = fork_choice.Checkpoint;

pub fn root(n: u8) [32]u8 {
    return @splat(n);
}

pub const Provider = struct {
    const validator_count = 8;

    fn justifiedBalances(_: *anyopaque, allocator: std.mem.Allocator, _: Checkpoint) anyerror!fork_choice.JustifiedBalances {
        const increments = try allocator.alloc(u16, validator_count);
        errdefer allocator.free(increments);
        @memset(increments, 32);
        var active = try std.bit_set.Dynamic.initFull(allocator, validator_count);
        errdefer active.deinit(allocator);
        return .{ .effective_balance_increments = increments, .active_unslashed = active };
    }

    fn slotCommitteeMembers(_: *anyopaque, _: std.mem.Allocator, _: [32]u8, _: u64, _: *std.ArrayList(u64)) anyerror!void {}

    const vtable: fork_choice.StateProvider.VTable = .{
        .justifiedBalances = justifiedBalances,
        .slotCommitteeMembers = slotCommitteeMembers,
    };

    var instance: u8 = 0;

    pub fn stateProvider() fork_choice.StateProvider {
        return .{ .ctx = &instance, .vtable = &vtable };
    }
};

pub const Summary = struct {
    tag: u8,
    parent: u8 = 0,
    slot: u64,
    fork: config.ForkSeq = .electra,
    /// Tag of the block whose payload a Gloas bid extends.
    bid_parent: u8 = 0,
    pre_merge: bool = false,
};

pub fn hash(tag: u8) [32]u8 {
    return if (tag == 0) root(0) else root(tag + 100);
}

pub fn summary(block: Summary) fork_choice.store.BlockSummary {
    const genesis: Checkpoint = .{ .epoch = 0, .root = root(1) };
    return .{
        .root = root(block.tag),
        .parent_root = root(block.parent),
        .slot = block.slot,
        .proposer_index = 0,
        .state_root = root(0),
        .fork = block.fork,
        .justified_checkpoint = genesis,
        .finalized_checkpoint = genesis,
        .unrealized_justified_checkpoint = genesis,
        .unrealized_finalized_checkpoint = genesis,
        .payload_block_hash = if (block.pre_merge) root(0) else hash(block.tag),
        .bid_parent_block_hash = hash(block.bid_parent),
        .execution_status = if (block.pre_merge) .pre_merge else .syncing,
    };
}

/// Mainnet with every fork through Fulu at genesis and Gloas at epoch 1.
pub fn gloasConfig() config.BeaconConfig {
    const chain_config = config.mainnet.chain_config.merge(.{
        .ALTAIR_FORK_EPOCH = 0,
        .BELLATRIX_FORK_EPOCH = 0,
        .CAPELLA_FORK_EPOCH = 0,
        .DENEB_FORK_EPOCH = 0,
        .ELECTRA_FORK_EPOCH = 0,
        .FULU_FORK_EPOCH = 0,
        .GLOAS_FORK_EPOCH = 1,
    });
    return config.BeaconConfig.init(chain_config, config.mainnet.genesis_validators_root);
}
