const js = @import("zapi:zapi").js;
const Cache = @import("state_transition").XmssPubkeyCache;
const state = &@import("./pubkeys.zig").state;

// Bound a single JS request to 160 MiB of staged keys. Larger registries can
// be synchronized incrementally without revisiting the cached prefix.
const max_growth = 1 << 22;
threadlocal var reading_validators = false;

fn cache() !*Cache {
    if (!state.initialized) return error.PubkeyIndexNotInitialized;
    return &state.xmss_cache;
}

fn readKey(bytes: js.Uint8Array) !Cache.Key {
    return bytes.toArray(@sizeOf(Cache.Key)) catch |err| switch (err) {
        error.LengthMismatch => error.InvalidPubkeyLength,
        else => err,
    };
}

pub fn get(index: js.Number) !?js.Uint8Array {
    const key = (try cache()).getPubkey(js.io(), try index.toU32Exact()) orelse return null;
    return js.Uint8Array.from(&key);
}

pub fn getIndex(pubkey: js.Uint8Array) !js.Value {
    const index = (try cache()).get(js.io(), try readKey(pubkey));
    const env = js.env();
    return .{ .val = if (index) |i| try env.createUint32(@intCast(i)) else try env.getNull() };
}

pub fn append(index: js.Number, pubkey: js.Uint8Array) !void {
    try (try cache()).append(js.io(), try readKey(pubkey), try index.toU32Exact());
}

pub fn syncPubkeys(validators: js.Array) !void {
    const registry = try cache();
    const io = js.io();
    const start = registry.count(io);
    const total = try validators.length();
    if (total <= start) return;
    if (total - start > max_growth) return error.CapacityOverflow;

    // Getters can re-enter the addon. Do not hold a lock or borrow JS views
    // across calls. The native cache checks concurrent appends before merging.
    if (reading_validators) return error.PubkeyCacheBusy;
    reading_validators = true;
    defer reading_validators = false;
    const allocator = js.allocator();
    const keys = try allocator.alloc(Cache.Key, total - start);
    defer allocator.free(keys);
    var offset: usize = 0;
    while (offset < keys.len) {
        const scope = try js.env().openHandleScope();
        defer scope.close() catch {};
        const end = @min(offset + 1024, keys.len);
        for (keys[offset..end], start + offset..) |*key, i| {
            const value = try validators.get(@intCast(i));
            const validator = try (try value.asObject(struct { pubkey: js.Uint8Array })).get();
            key.* = try readKey(validator.pubkey);
        }
        offset = end;
    }
    try registry.syncSuffix(io, start, keys);
}

pub fn size() !js.Number {
    return js.Number.from((try cache()).count(js.io()));
}

pub fn capacity() !js.Number {
    return js.Number.from(@as(u32, @intCast((try cache()).capacity(js.io()))));
}

pub fn ensureCapacity(new_size: js.Number) !void {
    const registry = try cache();
    const requested = try new_size.toU32Exact();
    if (requested -| registry.count(js.io()) > max_growth) return error.CapacityOverflow;
    try registry.ensureTotalCapacity(js.io(), requested);
}

pub fn reset() !void {
    const registry = try cache();
    try state.requireControlEnvironment(js.env());
    if (reading_validators) return error.PubkeyCacheBusy;
    try registry.clear(js.io());
}
