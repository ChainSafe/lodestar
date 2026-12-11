const std = @import("std");
const Allocator = std.mem.Allocator;
const Node = @import("persistent_merkle_tree").Node;
const ct = @import("consensus_types");
const c = @import("constants");
const preset = @import("preset").preset;
const config_module = @import("config");
const BeaconConfig = config_module.BeaconConfig;
const AnyBeaconState = @import("fork_types").AnyBeaconState;
const BeaconState = @import("fork_types").BeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const PubkeyCache = @import("../cache/pubkey_cache.zig").PubkeyCache;
const bls = @import("bls");

pub const ValidatorSpec = struct {
    prefix: u8 = c.COMPOUNDING_WITHDRAWAL_PREFIX,
    threshold_increments: u16 = 0,
    address: [20]u8 = @splat(0x11),
    effective_balance: u64 = preset.MIN_ACTIVATION_BALANCE,
    balance: u64 = preset.MIN_ACTIVATION_BALANCE,
    exit_epoch: u64 = c.FAR_FUTURE_EPOCH,
};

pub fn withdrawalCredentials(spec: ValidatorSpec) [32]u8 {
    var creds: [32]u8 = @splat(0);
    creds[0] = spec.prefix;
    std.mem.writeInt(u16, creds[1..3], spec.threshold_increments, .little);
    @memcpy(creds[12..32], &spec.address);
    return creds;
}

pub fn interopPubkey(index: u64) ![48]u8 {
    var seed: [32]u8 = @splat(0);
    std.mem.writeInt(u64, seed[0..8], index + 1, .little);
    const sk = try bls.SecretKey.keyGen(&seed, &.{});
    return sk.toPublicKey().compress();
}

/// A Heze state with the given validators, its config, pubkey cache and epoch cache.
/// Initialized in place because the epoch cache points at `config` and `pubkeys`.
pub const HezeTestState = struct {
    any_state: AnyBeaconState,
    config: BeaconConfig,
    pubkeys: PubkeyCache,
    epoch_cache: *EpochCache,

    pub fn init(self: *HezeTestState, allocator: Allocator, pool: *Node.Pool, slot: u64, specs: []const ValidatorSpec) !void {
        self.any_state = try AnyBeaconState.fromValue(allocator, pool, .heze, &ct.heze.BeaconState.default_value);
        errdefer self.any_state.deinit();
        const heze_state = self.any_state.castToFork(.heze);
        try heze_state.setSlot(slot);

        const active_config = if (@import("preset").active_preset == .mainnet) config_module.mainnet.chain_config else config_module.minimal.chain_config;
        var chain_config = active_config;
        chain_config.HEZE_FORK_EPOCH = 0;
        self.config = BeaconConfig.init(chain_config, c.ZERO_HASH);

        self.pubkeys = PubkeyCache.init(allocator, std.testing.io);
        errdefer self.pubkeys.deinit();

        var validators = try heze_state.validators();
        var balances = try heze_state.balances();
        var previous_participation = try heze_state.previousEpochParticipation();
        var current_participation = try heze_state.currentEpochParticipation();
        var inactivity_scores = try heze_state.inactivityScores();
        for (specs, 0..) |spec, i| {
            var validator = ct.phase0.Validator.default_value;
            validator.pubkey = try interopPubkey(i);
            validator.withdrawal_credentials = withdrawalCredentials(spec);
            validator.effective_balance = spec.effective_balance;
            validator.exit_epoch = spec.exit_epoch;
            validator.withdrawable_epoch = c.FAR_FUTURE_EPOCH;
            try validators.pushValue(&validator);
            try balances.push(spec.balance);
            try previous_participation.push(0);
            try current_participation.push(0);
            try inactivity_scores.push(0);
            try self.pubkeys.append(std.testing.io, validator.pubkey, i);
        }
        try heze_state.commit();

        self.epoch_cache = try EpochCache.createFromState(
            allocator,
            std.testing.io,
            &self.any_state,
            .{ .config = &self.config, .pubkey_cache = &self.pubkeys },
            .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = true },
        );
    }

    pub fn deinit(self: *HezeTestState) void {
        self.epoch_cache.deinit();
        self.pubkeys.deinit();
        self.any_state.deinit();
    }

    pub fn state(self: *HezeTestState) *BeaconState(.heze) {
        return self.any_state.castToFork(.heze);
    }

    pub fn credentials(self: *HezeTestState, index: usize) ![32]u8 {
        var validators = try self.state().validators();
        var validator = try validators.get(index);
        return (try validator.getFieldRoot("withdrawal_credentials")).*;
    }
};
