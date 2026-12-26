const js = @import("zapi:zapi").js;
const xmss = @import("lean_xmss");
const pubkeys = @import("./pubkeys.zig");

pub const SEED_SIZE = @sizeOf(xmss.Seed);
pub const PUBKEY_SIZE = @sizeOf(xmss.PublicKey);
pub const MESSAGE_SIZE = @sizeOf(xmss.Message);
pub const SIGNATURE_SIZE = @sizeOf(xmss.Signature);
pub const MAX_SETS = 128;

const SetInput = struct {
    publicKey: js.Value,
    index: js.Value,
    message: js.Uint8Array,
    signature: js.Uint8Array,
};

const OwnedSet = struct {
    public_key: [PUBKEY_SIZE]u8,
    message: xmss.Message,
    signature: [SIGNATURE_SIZE]u8,

    fn verification(self: *const OwnedSet) xmss.Verification {
        return .{
            .public_key = xmss.PublicKey.fromBytes(&self.public_key),
            .message = &self.message,
            .signature = xmss.Signature.fromBytes(&self.signature),
        };
    }
};

fn copyBytes(out: []u8, input: js.Uint8Array, comptime length_error: anyerror) !void {
    const bytes = try input.toSlice();
    if (bytes.len != out.len) return length_error;
    @memcpy(out, bytes);
}

pub fn verify(public_key: js.Uint8Array, message: js.Uint8Array, signature: js.Uint8Array) !js.Boolean {
    var owned: OwnedSet = undefined;
    try copyBytes(&owned.public_key, public_key, error.InvalidPublicKeyLength);
    try copyBytes(&owned.message, message, error.InvalidMessageLength);
    try copyBytes(&owned.signature, signature, error.InvalidSignatureLength);
    const item = owned.verification();
    return js.Boolean.from(xmss.verify(item.public_key, item.message, item.signature));
}

pub fn verifyMany(sets: js.Array) !js.Array {
    const count = try sets.length();
    if (count > MAX_SETS) return error.TooManySets;
    if (count == 0) return js.Array.create();

    // A getter on a later set can detach the buffers of earlier sets.
    const allocator = js.allocator();
    const owned = try allocator.alloc(OwnedSet, count);
    defer allocator.free(owned);
    var indices: [MAX_SETS]u64 = undefined;
    var positions: [MAX_SETS]usize = undefined;
    var indexed: usize = 0;
    for (owned, 0..) |*set, i| {
        const value = try sets.get(@intCast(i));
        const input = try (try value.asObject(SetInput)).get();
        if (input.index.isUndefined() == input.publicKey.isUndefined()) return error.InvalidKeySource;
        if (input.index.isUndefined()) {
            try copyBytes(&set.public_key, try input.publicKey.asUint8Array(), error.InvalidPublicKeyLength);
        } else {
            indices[indexed] = try (try input.index.asNumber()).toU32Exact();
            positions[indexed] = i;
            indexed += 1;
        }
        try copyBytes(&set.message, input.message, error.InvalidMessageLength);
        try copyBytes(&set.signature, input.signature, error.InvalidSignatureLength);
    }

    // Resolve all indexed keys under one shared lock after the last JS getter.
    if (indexed != 0) {
        if (!pubkeys.state.initialized) return error.PubkeyIndexNotInitialized;
        var keys: [MAX_SETS][PUBKEY_SIZE]u8 = undefined;
        pubkeys.state.xmss_cache.getPubkeys(js.io(), indices[0..indexed], keys[0..indexed]) catch |err| switch (err) {
            error.InvalidIndex => return error.PubkeyIndexNotFound,
            else => return err,
        };
        for (positions[0..indexed], keys[0..indexed]) |i, key| owned[i].public_key = key;
    }

    var items: [MAX_SETS]xmss.Verification = undefined;
    for (owned, 0..) |*set, i| items[i] = set.verification();
    var valid: [MAX_SETS]bool = undefined;
    try xmss.verifyMany(items[0..count], valid[0..count]);
    const results = js.Array.createWithLength(count);
    for (valid[0..count], 0..) |ok, i| {
        try results.set(@intCast(i), js.Boolean.from(ok));
    }
    return results;
}
