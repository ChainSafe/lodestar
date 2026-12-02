//! SEACAST control strings: each is one message id of a gossipsub control field
//! (seacast-bindings.md 4, seacast-lite.md 2).
//!
//! | field     | string                                                         |
//! |-----------|----------------------------------------------------------------|
//! | IHAVE     | offer: `"HAVE" 0x01 key(32) bitmap`                            |
//! | IDONTWANT | holding: `"HAVE" 0x04 key(32) flags(1) bitmap`, or version 1   |
//! | IWANT     | `"WANT" 0x04 key(32) index(u32 LE) flags(1) hops(1)`, or `"WANT" 0x01 key index` |
//!
//! Every byte read is a peer's. A reader answers null for an entry that is not
//! the string it reads, and the entry is then ignored without penalty: a string
//! of another implementation's, as pq-silver's `"MODE"`, a later version, or a
//! bitmap longer than the node holds, which is not cut short.

const std = @import("std");
const seacast = @import("seacast");

const assert = std.debug.assert;
const FiniteBitmap = seacast.FiniteBitmap;
const Have = seacast.Have;
const Want = seacast.Want;
const TypeId = seacast.TypeId;
const payload = seacast.eth.payload;

const have_magic = "HAVE";
const want_magic = "WANT";
const version_1: u8 = 1;
const version_4: u8 = 4;

pub const key_bytes: usize = 32;
/// Magic, version and group key: an offer before its bitmap.
pub const offer_fixed: usize = have_magic.len + 1 + key_bytes;
/// A holding before its bitmap: an offer's head and the flags.
pub const holding_fixed: usize = offer_fixed + 1;
pub const want_v1_bytes: usize = offer_fixed + 4;
pub const want_bytes: usize = want_v1_bytes + 1 + 1;
pub const chunk_id_bytes: usize = payload.message_id_bytes;
pub const string_min: usize = offer_fixed;
/// The longest string read or written: a holding with a full bitmap.
pub const string_max: usize = holding_fixed + seacast.max_have_bytes;

const flag_claim_all: u8 = 1;
const flag_complete: u8 = 2;
const flag_standing: u8 = 1;
const flag_probe: u8 = 2;

comptime {
    assert(offer_fixed == 37 and holding_fixed == 38);
    assert(want_v1_bytes == 41 and want_bytes == 43);
    assert(chunk_id_bytes == 56);
    assert(string_min <= want_v1_bytes and want_bytes <= string_max);
    assert(string_min <= chunk_id_bytes and chunk_id_bytes <= string_max);
}

/// The longest control ID taken where SEACAST runs: a holding with the longest bitmap
/// another implementation writes (Prysm `maxHaveBitmapBytes`).
pub const id_max: usize = holding_fixed + 1024;

comptime {
    assert(string_max <= id_max);
}

/// Whether a control ID's length is one taken where SEACAST runs. What the readers do
/// not know of those is ignored.
pub fn lengthAllowed(len: usize) bool {
    return len >= 1 and len <= id_max;
}

/// Whether an IHAVE, IWANT or IDONTWANT entry is SEACAST's by its length or
/// magic. No verdict on the entry: the readers give it.
pub fn isSeacast(entry: []const u8) bool {
    if (entry.len == chunk_id_bytes) return true;
    if (entry.len < offer_fixed) return false;
    return std.mem.eql(u8, entry[0..4], have_magic) or std.mem.eql(u8, entry[0..4], want_magic);
}

fn putHead(out: []u8, magic: *const [4]u8, version: u8, key: *const [key_bytes]u8) void {
    assert(out.len >= offer_fixed);
    out[0..4].* = magic.*;
    out[4] = version;
    out[5..offer_fixed].* = key.*;
}

fn putBitmap(out: *[string_max]u8, fixed: usize, bits: *const FiniteBitmap) []const u8 {
    assert(fixed == offer_fixed or fixed == holding_fixed);
    const len = bits.encodeToSlice(out[fixed..][0..seacast.max_have_bytes]);
    assert(len <= seacast.max_have_bytes);
    return out[0 .. fixed + len];
}

/// An offer's IHAVE string, at version 1.
pub fn writeOffer(have: *const Have, out: *[string_max]u8) []const u8 {
    assert(have.offer);
    putHead(out, have_magic, version_1, &have.group.key);
    return putBitmap(out, offer_fixed, &have.bits);
}

/// A holding's IDONTWANT string, at version 4.
pub fn writeHolding(have: *const Have, out: *[string_max]u8) []const u8 {
    assert(!have.offer);
    putHead(out, have_magic, version_4, &have.group.key);
    out[offer_fixed] = @as(u8, @intFromBool(have.claim_all)) | @as(u8, @intFromBool(have.complete)) << 1;
    return putBitmap(out, holding_fixed, &have.bits);
}

/// The IWANT string of `want` for one index, at version 4.
pub fn writeWant(want: *const Want, index: u32) [want_bytes]u8 {
    assert(index < seacast.max_bitmap_bits);
    var out: [want_bytes]u8 = undefined;
    putHead(&out, want_magic, version_4, &want.group.key);
    std.mem.writeInt(u32, out[offer_fixed..][0..4], index, .little);
    out[want_v1_bytes] = @as(u8, @intFromBool(want.standing)) | @as(u8, @intFromBool(want.probe)) << 1;
    out[want_v1_bytes + 1] = want.hops;
    return out;
}

const Head = struct { version: u8, key: [key_bytes]u8, rest: []const u8 };

fn head(entry: []const u8, magic: *const [4]u8) ?Head {
    if (entry.len < offer_fixed) return null;
    if (!std.mem.eql(u8, entry[0..4], magic)) return null;
    return .{ .version = entry[4], .key = entry[5..offer_fixed].*, .rest = entry[offer_fixed..] };
}

/// An IHAVE entry as an offer: a version 1 `HaveBitmap` whose bitmap the node
/// can hold.
pub fn readOffer(object_type: TypeId, entry: []const u8) ?Have {
    const parts = head(entry, have_magic) orelse return null;
    if (parts.version != version_1) return null;
    const bits = FiniteBitmap.fromWireBytes(parts.rest) orelse return null;
    return .initOffer(payload.topicGroup(object_type, parts.key), bits);
}

/// An IDONTWANT entry as a holding: version 1, which carries no claim, or
/// version 4 with no reserved flag set.
pub fn readHolding(object_type: TypeId, entry: []const u8) ?Have {
    const parts = head(entry, have_magic) orelse return null;
    var flags: u8 = 0;
    var wire_bits = parts.rest;
    switch (parts.version) {
        version_1 => {},
        version_4 => {
            if (parts.rest.len == 0) return null;
            flags = parts.rest[0];
            wire_bits = parts.rest[1..];
        },
        else => return null,
    }
    if (flags & ~(flag_claim_all | flag_complete) != 0) return null;
    const bits = FiniteBitmap.fromWireBytes(wire_bits) orelse return null;
    return .initHolding(payload.topicGroup(object_type, parts.key), bits, flags & flag_claim_all != 0, flags & flag_complete != 0);
}

/// An IWANT entry as a WANT of one index: version 4, or a version 1
/// `WantIndex` with every extra field clear. Null for a wrong length, a
/// reserved flag, hops over `route_hops`, or an index past the node's bitmaps.
pub fn readWant(object_type: TypeId, entry: []const u8, route_hops: u8) ?Want {
    const parts = head(entry, want_magic) orelse return null;
    var flags: u8 = 0;
    var hops: u8 = 0;
    switch (parts.version) {
        version_1 => if (entry.len != want_v1_bytes) return null,
        version_4 => {
            if (entry.len != want_bytes) return null;
            flags = parts.rest[4];
            hops = parts.rest[5];
        },
        else => return null,
    }
    assert(parts.rest.len >= 4);
    const index = std.mem.readInt(u32, parts.rest[0..4], .little);
    if (flags & ~(flag_standing | flag_probe) != 0) return null;
    if (hops > route_hops or index >= seacast.max_bitmap_bits) return null;
    return .{
        .group = payload.topicGroup(object_type, parts.key),
        .bits = .singleton(index),
        .standing = flags & flag_standing != 0,
        .probe = flags & flag_probe != 0,
        .hops = hops,
    };
}

test {
    _ = @import("control_test.zig");
}
