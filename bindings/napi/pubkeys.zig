const std = @import("std");
const zapi = @import("zapi:zapi");
const js = zapi.js;
const napi = zapi.napi;
const blst_bindings = @import("./blst.zig");
const beacon_chain = @import("./beacon_chain.zig");
const state_transition = @import("state_transition");
const pkix = state_transition.pkix;
const Validator = @import("consensus_types").phase0.Validator.Type;

const allocator = std.heap.c_allocator;

const max_stack_aggregate_pubkeys = 512;

/// JS: pubkeys.save(filePath)
pub fn save(file_path: js.String) !void {
    const chain = try beacon_chain.state.get();
    try beacon_chain.state.requireControlEnvironment(js.env());

    const path = try file_path.toOwnedSlice(allocator);
    defer allocator.free(path);
    const io = js.io();

    // `createFileAtomic` creates a sibling temporary file so replacement cannot
    // cross filesystems. `deinit` removes the temporary file on every failure.
    var atomic_file = try std.Io.Dir.createFileAtomic(.cwd(), io, path, .{ .replace = true });
    defer atomic_file.deinit(io);

    var write_buf: [4096]u8 = undefined;
    var file_writer = atomic_file.file.writer(io, &write_buf);
    try pkix.save(&chain.pubkey_cache, io, &file_writer.interface);

    try file_writer.end();
    try atomic_file.file.sync(io);
    try atomic_file.replace(io);
}

/// JS: pubkeys.load(filePath, maxCapacity)
pub fn load(file_path: js.String, max_capacity: js.Number) !void {
    const chain = try beacon_chain.state.get();
    try beacon_chain.state.requireControlEnvironment(js.env());

    const path = try file_path.toOwnedSlice(allocator);
    defer allocator.free(path);
    const capacity_limit = try max_capacity.toU32Exact();
    const io = js.io();

    const file = try std.Io.Dir.openFile(.cwd(), io, path, .{});
    defer file.close(io);

    const file_size = try file.length(io);
    var read_buf: [4096]u8 = undefined;
    var file_reader = file.reader(io, &read_buf);

    var loaded_cache = try pkix.load(
        chain.allocator,
        io,
        &file_reader.interface,
        file_size,
        capacity_limit,
    );
    defer loaded_cache.deinit();

    try pkix.install(&chain.pubkey_cache, io, &loaded_cache);
}

/// Also drops the committee pubkeys, which were aggregated from the cleared keys.
///
/// JS: pubkeys.reset()
pub fn reset() !void {
    const chain = try beacon_chain.state.get();
    try beacon_chain.state.requireControlEnvironment(js.env());
    try chain.pubkey_cache.clear(js.io());
    chain.committee_pubkeys.clear(js.io());
}

/// JS: pubkeys.getIndex(pubkeyBytes) → number | null
pub fn getIndex(pubkey: js.Uint8Array) !js.Value {
    const chain = try beacon_chain.state.get();

    const pubkey_slice = try pubkey.toSlice();
    if (pubkey_slice.len != 48) return error.InvalidPubkeyLength;
    const pubkey_bytes = pubkey_slice[0..48].*;

    const io = js.io();
    const index = chain.pubkey_cache.get(io, pubkey_bytes);

    const e = js.env();
    if (index) |validator_index| {
        return .{ .val = try e.createUint32(@intCast(validator_index)) };
    }
    return .{ .val = try e.getNull() };
}

/// JS: pubkeys.get(index) → PublicKey | undefined
pub fn get(index: js.Number) !?blst_bindings.PublicKey {
    const chain = try beacon_chain.state.get();

    const idx = try index.toU32Exact();
    const io = js.io();
    const public_key = chain.pubkey_cache.getPubkey(io, idx) orelse return null;
    return .{ .raw = public_key };
}

/// JS: pubkeys.getPubkeyBytes(index) → Uint8Array | undefined
pub fn getPubkeyBytes(index: js.Number) !?js.Uint8Array {
    const chain = try beacon_chain.state.get();

    const idx = try index.toU32Exact();
    const io = js.io();
    const pubkey_bytes = chain.pubkey_cache.getPubkeyBytes(io, idx) orelse return null;
    return js.Uint8Array.from(pubkey_bytes[0..]);
}

/// Aggregate multiple `PublicKey`s by the given
/// validator `indices` into one.
///
/// Validation is not required here since it is done upon
/// processing validator deposits.
///
/// JS: pubkeys.aggregate(indices) → PublicKey
pub fn aggregate(indices: js.Array) !blst_bindings.PublicKey {
    const chain = try beacon_chain.state.get();

    const len = try indices.length();
    if (len == 0) return error.EmptyPublicKeyArray;

    var indices_stack: [max_stack_aggregate_pubkeys]u64 = undefined;
    const exact_indices = if (len <= indices_stack.len)
        indices_stack[0..len]
    else blk: {
        const buf = try allocator.alloc(u64, len);
        break :blk buf;
    };
    defer if (len > indices_stack.len) allocator.free(exact_indices);

    for (0..len) |i| {
        exact_indices[i] = try (try indices.getNumber(@intCast(i))).toU32Exact();
    }

    const io = js.io();
    const aggregate_pubkey = if (exact_indices.len == 1)
        chain.pubkey_cache.getPubkey(io, exact_indices[0]) orelse return error.PubkeyIndexNotFound
    else
        chain.pubkey_cache.aggregate(io, exact_indices) catch |err| switch (err) {
            error.InvalidIndex => return error.PubkeyIndexNotFound,
            else => return error.AggregationFailed,
        };

    return .{ .raw = aggregate_pubkey };
}

/// JS: pubkeys.append(index, pubkeyBytes)
pub fn append(index: js.Number, pubkey: js.Uint8Array) !void {
    const chain = try beacon_chain.state.get();

    const idx = try index.toU32Exact();
    const io = js.io();

    const pubkey_slice = try pubkey.toSlice();
    if (pubkey_slice.len != 48) return error.InvalidPubkeyLength;
    const pubkey_bytes = pubkey_slice[0..48].*;

    try chain.pubkey_cache.append(io, pubkey_bytes, idx);
}

/// JS: pubkeys.syncPubkeys(validators)
pub fn syncPubkeys(validators: js.Array) !void {
    const chain = try beacon_chain.state.get();

    const validator_count = try validators.length();
    const io = js.io();
    const num_cached = chain.pubkey_cache.count(io);
    if (validator_count <= num_cached) return;

    const num_new_validators = validator_count - num_cached;

    // SAFETY: the first `num_cached` validator ptrs are intentionally left undefined,
    // because syncPubkeys only has to append the last `num_new_validators` pubkeys.
    const validator_ptrs = try allocator.alloc(*const Validator, validator_count);
    defer allocator.free(validator_ptrs);

    const new_validators = try allocator.alloc(Validator, num_new_validators);
    defer allocator.free(new_validators);

    // `new_index` is the index of the soon-to-be added pubkey of a new validator.
    // `i` is the local-only index of the temporary backing memory `new_validators`.
    for (num_cached..validator_count, 0..) |new_index, i| {
        const value = try validators.get(@intCast(new_index));
        const partial_validator = try (try value.asObject(struct { pubkey: js.Uint8Array })).get();

        new_validators[i] = undefined;
        new_validators[i].pubkey = try partial_validator.pubkey.toArray(blst_bindings.PublicKey.COMPRESS_SIZE);
        validator_ptrs[new_index] = &new_validators[i];
    }

    try chain.pubkey_cache.syncPubkeys(allocator, io, validator_ptrs);
}

/// JS: pubkeys.size() → number
/// Note: zapi DSL does not yet support namespace-level getters, so this is a function.
pub fn size() !js.Number {
    const chain = try beacon_chain.state.get();
    const io = js.io();
    return js.Number.from(chain.pubkey_cache.count(io));
}

/// JS: pubkeys.ensureCapacity(newSize)
pub fn ensureCapacity(new_size: js.Number) !void {
    const chain = try beacon_chain.state.get();

    const requested = try new_size.toU32Exact();
    const io = js.io();
    try chain.pubkey_cache.ensureTotalCapacity(io, requested);
}

/// JS: pubkeys.capacity() → number
/// Note: zapi DSL does not yet support namespace-level getters, so this is a function.
pub fn capacity() !js.Number {
    const chain = try beacon_chain.state.get();
    const io = js.io();
    const current_capacity: u32 = @intCast(chain.pubkey_cache.capacity(io));
    return js.Number.from(current_capacity);
}
