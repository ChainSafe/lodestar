const js = @import("zapi:zapi").js;
const xmss = @import("lean_xmss");

pub const SEED_SIZE = @sizeOf(xmss.Seed);
pub const PUBKEY_SIZE = @sizeOf(xmss.PublicKey);
pub const MESSAGE_SIZE = @sizeOf(xmss.Message);
pub const SIGNATURE_SIZE = @sizeOf(xmss.Signature);
pub const MAX_SETS = 128;

const SetInput = struct {
    publicKey: js.Uint8Array,
    message: js.Uint8Array,
    signature: js.Uint8Array,
};

const OwnedSet = struct {
    public_key: [PUBKEY_SIZE]u8,
    message: xmss.Message,
    signature: [SIGNATURE_SIZE]u8,

    fn read(self: *OwnedSet, input: SetInput) !xmss.Verification {
        try copyBytes(&self.public_key, input.publicKey, error.InvalidPublicKeyLength);
        try copyBytes(&self.message, input.message, error.InvalidMessageLength);
        try copyBytes(&self.signature, input.signature, error.InvalidSignatureLength);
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
    const item = try owned.read(.{ .publicKey = public_key, .message = message, .signature = signature });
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
    var items: [MAX_SETS]xmss.Verification = undefined;
    for (owned, 0..) |*set, i| {
        const value = try sets.get(@intCast(i));
        const input = try (try value.asObject(SetInput)).get();
        items[i] = try set.read(input);
    }

    var valid: [MAX_SETS]bool = undefined;
    try xmss.verifyMany(items[0..count], valid[0..count]);
    const results = js.Array.createWithLength(count);
    for (valid[0..count], 0..) |ok, i| {
        try results.set(@intCast(i), js.Boolean.from(ok));
    }
    return results;
}
