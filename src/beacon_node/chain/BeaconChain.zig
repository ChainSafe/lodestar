//! Chain-scoped native state. Owned by the NAPI binding today and by the full Zig node later.
const std = @import("std");
const Allocator = std.mem.Allocator;
const config_mod = @import("config");
const NativeBeaconConfig = config_mod.BeaconConfig;
const ChainConfig = config_mod.ChainConfig;
const PubkeyCache = @import("state_transition").PubkeyCache;
const CommitteePubkeysCache = @import("committee_pubkeys_cache.zig").CommitteePubkeysCache;

const BeaconChain = @This();

pub const max_blob_schedule_entries = 16;
pub const max_config_name_len = 64;

pub const Opts = struct { initial_pubkey_capacity: u32 = 0 };

/// Backs the pubkey cache storage. `pkix.load` must use the same allocator: `pkix.install`
/// swaps the loaded storage, with its allocator, into the live cache.
allocator: Allocator,
pubkey_cache: PubkeyCache,
committee_pubkeys: CommitteePubkeysCache,
config: ?NativeBeaconConfig,
// The config's ChainConfig slices (CONFIG_NAME, BLOB_SCHEDULE) point into this storage.
config_name: [max_config_name_len]u8,
blob_schedule: [max_blob_schedule_entries]ChainConfig.BlobScheduleEntry,

/// Heap-allocated so `&pubkey_cache`, `&committee_pubkeys` and `&config.?` stay valid for its life.
pub fn create(allocator: Allocator, io: std.Io, opts: Opts) !*BeaconChain {
    const self = try allocator.create(BeaconChain);
    errdefer allocator.destroy(self);
    // Fields are set one by one: a struct literal would build the multi-MiB
    // committee pubkeys storage as a stack temporary.
    self.allocator = allocator;
    self.pubkey_cache = try PubkeyCache.initCapacity(allocator, io, opts.initial_pubkey_capacity);
    self.committee_pubkeys.init();
    self.config = null;
    return self;
}

/// Precondition: no reader and no committee compute task is running.
pub fn destroy(self: *BeaconChain) void {
    const allocator = self.allocator;
    self.committee_pubkeys.deinit();
    self.pubkey_cache.deinit();
    allocator.destroy(self);
}

/// Sets the config on the first call. A later call with an identical config is a no-op;
/// a different one fails with `BeaconChainConfigMismatch`.
pub fn configure(self: *BeaconChain, chain_config: ChainConfig, genesis_validators_root: [32]u8) !void {
    if (self.config) |*existing| {
        if (!chainConfigEql(existing.chain, chain_config) or
            !std.mem.eql(u8, &existing.genesis_validator_root, &genesis_validators_root))
        {
            return error.BeaconChainConfigMismatch;
        }
        return;
    }
    var owned = chain_config;
    if (owned.CONFIG_NAME.len > max_config_name_len) return error.ConfigNameTooLong;
    if (owned.BLOB_SCHEDULE.len > max_blob_schedule_entries) return error.BlobScheduleTooLong;
    @memcpy(self.config_name[0..owned.CONFIG_NAME.len], owned.CONFIG_NAME);
    owned.CONFIG_NAME = self.config_name[0..owned.CONFIG_NAME.len];
    @memcpy(self.blob_schedule[0..owned.BLOB_SCHEDULE.len], owned.BLOB_SCHEDULE);
    owned.BLOB_SCHEDULE = self.blob_schedule[0..owned.BLOB_SCHEDULE.len];
    self.config = NativeBeaconConfig.init(owned, genesis_validators_root);
}

pub fn getConfig(self: *const BeaconChain) !*const NativeBeaconConfig {
    return if (self.config) |*cfg| cfg else error.BeaconChainNotConfigured;
}

/// Tests only. Precondition: no state view or fork choice built on the current config is used afterwards.
pub fn resetConfig(self: *BeaconChain) void {
    self.config = null;
}

/// Slice fields compare by content; every other field by value.
fn chainConfigEql(a: ChainConfig, b: ChainConfig) bool {
    inline for (@typeInfo(ChainConfig).@"struct".field_names) |name| {
        const x = @field(a, name);
        const y = @field(b, name);
        const equal = switch (@typeInfo(@TypeOf(x))) {
            .pointer => |info| blk: {
                comptime std.debug.assert(info.size == .slice);
                if (x.len != y.len) break :blk false;
                for (x, y) |xe, ye| {
                    if (!std.meta.eql(xe, ye)) break :blk false;
                }
                break :blk true;
            },
            else => std.meta.eql(x, y),
        };
        if (!equal) return false;
    }
    return true;
}

test {
    _ = @import("BeaconChain_test.zig");
}
