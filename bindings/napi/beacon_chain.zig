//! The process's native beacon chain. Every native reader (pubkeys, state views, fork choice,
//! BLS verifier, committee pubkeys) gets the pubkey cache, committee pubkeys and config from it.
//! It is created at addon load and configured once from JS.

const std = @import("std");
const napi = @import("zapi:zapi").napi;
const js = @import("zapi:zapi").js;
const active_preset = @import("preset").active_preset;
const c = @import("config");
const ChainConfig = c.ChainConfig;
const Preset = @import("preset").Preset;
const BeaconChain = @import("beacon_node").chain.BeaconChain;

/// Pubkey cache storage; `pkix.load` must use the same allocator (`chain.allocator`).
const cache_allocator = std.heap.page_allocator;

const State = struct {
    chain: ?*BeaconChain = null,
    control_env: napi.c.napi_env = null,

    pub fn init(self: *State, env: napi.Env) !void {
        if (self.chain != null) return;
        self.chain = try BeaconChain.create(cache_allocator, js.io(), .{});
        self.control_env = env.env;
    }

    /// Last-environment cleanup runs after JS calls stop. Remaining view
    /// finalizers do not dereference their borrowed pointers.
    pub fn deinit(self: *State) void {
        if (self.chain) |chain| chain.destroy();
        self.* = .{};
    }

    pub fn get(self: *const State) !*BeaconChain {
        return self.chain orelse error.BeaconChainNotInitialized;
    }

    pub fn requireControlEnvironment(self: *const State, env: napi.Env) !void {
        if (self.control_env == null or self.control_env != env.env) {
            return error.BeaconChainControlEnvironmentOnly;
        }
    }
};

pub var state: State = .{};

/// Holds the parsed ChainConfig's slices until `BeaconChain.configure` copies them.
const ChainConfigScratch = struct {
    // N-API reserves one byte for the NUL terminator.
    config_name: [BeaconChain.max_config_name_len + 1]u8 = undefined,
    blob_schedule: [BeaconChain.max_blob_schedule_entries]ChainConfig.BlobScheduleEntry = undefined,
};

/// Identical repeat calls are no-ops; a different config throws `BeaconChainConfigMismatch`.
///
/// JS: beaconChain.configure(chainConfig, genesisValidatorsRoot)
pub fn configure(chain_config: js.Value, genesis_validators_root: js.Uint8Array) !void {
    try state.requireControlEnvironment(js.env());
    const chain = try state.get();

    const root_slice = try genesis_validators_root.toSlice();
    if (root_slice.len != 32) return error.InvalidGenesisValidatorsRootLength;
    // Configuration getters may detach the input buffer.
    const root = root_slice[0..32].*;

    var scratch: ChainConfigScratch = .{};
    const parsed = try parseChainConfig(&scratch, chain_config);
    try chain.configure(parsed, root);
}

/// Tests only: clears the config so the next `configure` can set a different one.
///
/// JS: beaconChain.resetConfig()
pub fn resetConfig() !void {
    try state.requireControlEnvironment(js.env());
    (try state.get()).resetConfig();
}

fn parseChainConfig(scratch: *ChainConfigScratch, object: js.Value) !ChainConfig {
    const object_value = try object.toValue().coerceToObject();
    var chain_config = try chainConfigFromObject(scratch, js.env(), object_value);
    if (chain_config.PRESET_BASE != active_preset) return error.PresetMismatch;
    if (try (try object_value.getNamedProperty("SLOT_DURATION_MS")).typeof() == .undefined) {
        chain_config.SLOT_DURATION_MS = std.math.mul(u64, chain_config.SECONDS_PER_SLOT, 1000) catch {
            return error.InvalidSlotDuration;
        };
    }
    if (chain_config.SLOT_DURATION_MS == 0 or chain_config.SLOT_DURATION_MS % 1000 != 0) return error.InvalidSlotDuration;
    chain_config.SECONDS_PER_SLOT = @divExact(chain_config.SLOT_DURATION_MS, 1000);
    return chain_config;
}

fn defaultChainConfig() ChainConfig {
    return switch (active_preset) {
        .mainnet => c.mainnet.config.chain,
        .minimal => c.minimal.config.chain,
        .gnosis => c.chiado.config.chain,
    };
}

fn chainConfigU64(value: napi.Value) !u64 {
    const number: js.Number = .{ .val = value };
    // Lodestar uses Infinity for disabled fork epochs.
    if (std.math.isPositiveInf(try number.toF64())) return std.math.maxInt(u64);
    return number.toSafeInteger() catch |err| switch (err) {
        error.InvalidUnsignedInteger => error.InvalidChainConfigFieldValue,
        else => err,
    };
}

fn chainConfigFromObject(scratch: *ChainConfigScratch, env: napi.Env, obj: napi.Value) !ChainConfig {
    var chain_config = defaultChainConfig();

    inline for (@typeInfo(ChainConfig).@"struct".field_names, @typeInfo(ChainConfig).@"struct".field_types) |name, Field| {
        const field_value: napi.Value = obj.getNamedProperty(name) catch |err| {
            try env.throwError(@errorName(err), "Missing field " ++ name);
            return error.PendingException;
        };

        if (try field_value.typeof() == .undefined) {
            std.log.debug("missing field value for: {s}, skipping\n", .{name});
        } else {
            switch (Field) {
                Preset => {
                    var str_buf: [16]u8 = undefined;
                    const preset_str = try field_value.getValueStringUtf8(&str_buf);
                    @field(chain_config, name) =
                        if (std.mem.eql(u8, preset_str, "mainnet"))
                            .mainnet
                        else if (std.mem.eql(u8, preset_str, "minimal"))
                            .minimal
                        else if (std.mem.eql(u8, preset_str, "gnosis"))
                            .gnosis
                        else
                            return error.InvalidPreset;
                },
                u64 => @field(chain_config, name) = try chainConfigU64(field_value),
                u256 => {
                    var str_buf: [128]u8 = undefined;
                    const str = try (try field_value.coerceToString()).getValueStringUtf8(&str_buf);
                    @field(chain_config, name) = std.fmt.parseInt(u256, str, 10) catch {
                        return error.InvalidChainConfigFieldValue;
                    };
                },
                [4]u8 => {
                    const typedarray_info = try field_value.getTypedarrayInfo();
                    if (typedarray_info.data.len != 4) {
                        return error.InvalidVersionLength;
                    }
                    var version: [4]u8 = undefined;
                    @memcpy(&version, typedarray_info.data);
                    @field(chain_config, name) = version;
                },
                [20]u8 => {
                    const typedarray_info = try field_value.getTypedarrayInfo();
                    if (typedarray_info.data.len != 20) {
                        return error.InvalidAddressLength;
                    }
                    var address: [20]u8 = undefined;
                    @memcpy(&address, typedarray_info.data);
                    @field(chain_config, name) = address;
                },
                [32]u8 => {
                    const typedarray_info = try field_value.getTypedarrayInfo();
                    if (typedarray_info.data.len != 32) {
                        return error.InvalidRootLength;
                    }
                    var root: [32]u8 = undefined;
                    @memcpy(&root, typedarray_info.data);
                    @field(chain_config, name) = root;
                },
                []const u8 => {
                    var name_len: usize = undefined;
                    try napi.status.check(napi.c.napi_get_value_string_utf8(env.env, field_value.value, null, 0, &name_len));
                    if (name_len > BeaconChain.max_config_name_len) return error.ConfigNameTooLong;
                    const config_name = try field_value.getValueStringUtf8(&scratch.config_name);
                    if (comptime std.mem.eql(u8, name, "CONFIG_NAME")) {
                        @field(chain_config, name) = config_name;
                    } else {
                        @compileError("unsupported field: " ++ name);
                    }
                },
                []const ChainConfig.BlobScheduleEntry => {
                    const array_length: usize = @intCast(try field_value.getArrayLength());
                    if (array_length > BeaconChain.max_blob_schedule_entries) {
                        return error.BlobScheduleTooLong;
                    }

                    for (0..array_length) |i| {
                        const entry_value = try field_value.getElement(@intCast(i));
                        const epoch_value = try entry_value.getNamedProperty("EPOCH");
                        const max_blobs_value = try entry_value.getNamedProperty("MAX_BLOBS_PER_BLOCK");

                        const blob_schedule_entry = ChainConfig.BlobScheduleEntry{
                            .EPOCH = try chainConfigU64(epoch_value),
                            .MAX_BLOBS_PER_BLOCK = try chainConfigU64(max_blobs_value),
                        };
                        scratch.blob_schedule[i] = blob_schedule_entry;
                    }
                    @field(chain_config, name) = scratch.blob_schedule[0..array_length];
                },
                else => return error.UnsupportedChainConfigFieldType,
            }
        }
    }
    return chain_config;
}
