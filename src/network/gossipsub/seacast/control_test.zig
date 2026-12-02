const std = @import("std");
const seacast = @import("seacast");
const control = @import("control.zig");

const testing = std.testing;
const FiniteBitmap = seacast.FiniteBitmap;
const Have = seacast.Have;
const Want = seacast.Want;
const payload = seacast.eth.payload;

const object_type = payload.payload_type;
const key: [32]u8 = @splat(7);

fn group() seacast.GroupId {
    return payload.topicGroup(object_type, key);
}

fn expectHave(expected: Have, actual: ?Have) !void {
    const have = actual orelse return error.TestExpectedHave;
    try testing.expect(expected.group.eql(&have.group));
    try testing.expect(expected.bits.eql(&have.bits));
    try testing.expectEqual(expected.offer, have.offer);
    try testing.expectEqual(expected.claim_all, have.claim_all);
    try testing.expectEqual(expected.complete, have.complete);
}

fn expectWant(expected: Want, actual: ?Want) !void {
    const want = actual orelse return error.TestExpectedWant;
    try testing.expect(expected.group.eql(&want.group));
    try testing.expect(expected.bits.eql(&want.bits));
    try testing.expectEqual(expected.standing, want.standing);
    try testing.expectEqual(expected.probe, want.probe);
    try testing.expectEqual(expected.hops, want.hops);
    try testing.expect(!want.track_promise and !want.sample);
}

test "want strings match the reference bytes and refuse every malformed variant" {
    var want: Want = .initStanding(group(), .empty);
    want.hops = 2;
    want.probe = true;
    const string = control.writeWant(&want, 0x0102);
    try testing.expectEqual(@as(usize, 43), string.len);
    try testing.expectEqualSlices(u8, "WANT\x04", string[0..5]);
    try testing.expectEqualSlices(u8, &key, string[5..37]);
    try testing.expectEqualSlices(u8, &.{ 0x02, 0x01, 0, 0, 0b11, 2 }, string[37..]);
    var read = want;
    read.bits = .singleton(0x0102);
    try expectWant(read, control.readWant(object_type, &string, 2));

    try testing.expect(control.readWant(object_type, &string, 1) == null);
    var reserved = string;
    reserved[41] |= 4;
    try testing.expect(control.readWant(object_type, &reserved, 2) == null);
    try testing.expect(control.readWant(object_type, string[0..42], 2) == null);
    var long: [44]u8 = @splat(0);
    long[0..43].* = string;
    try testing.expect(control.readWant(object_type, &long, 2) == null);
    var far = string;
    std.mem.writeInt(u32, far[37..41], seacast.max_bitmap_bits, .little);
    try testing.expect(control.readWant(object_type, &far, 2) == null);
    var last = string;
    std.mem.writeInt(u32, last[37..41], seacast.max_bitmap_bits - 1, .little);
    try testing.expect(control.readWant(object_type, &last, 2) != null);

    var v1: [42]u8 = @splat(0);
    v1[0..41].* = string[0..41].*;
    v1[4] = 1;
    try expectWant(.initDirect(group(), .singleton(0x0102)), control.readWant(object_type, v1[0..41], 0));
    try testing.expect(control.readWant(object_type, &v1, 0) == null);
    var other = string;
    other[4] = 2;
    try testing.expect(control.readWant(object_type, &other, 2) == null);
    other = string;
    other[0] = 'H';
    try testing.expect(control.readWant(object_type, &other, 2) == null);

    const direct: Want = .initDirect(group(), .fromIndices(&.{ 1, 9 }));
    var indices = direct.bits.iterator();
    var written: [2]u32 = undefined;
    for (&written) |*index| {
        const one = control.writeWant(&direct, indices.next().?);
        index.* = std.mem.readInt(u32, one[37..41], .little);
    }
    try testing.expect(indices.next() == null);
    try testing.expectEqualSlices(u32, &.{ 1, 9 }, &written);
}

test "have strings match the reference bytes and refuse every malformed variant" {
    const bits: FiniteBitmap = .fromIndices(&.{ 0, 9 });
    var out: [control.string_max]u8 = undefined;

    const offer: Have = .initOffer(group(), bits);
    const offer_string = control.writeOffer(&offer, &out);
    try testing.expectEqualSlices(u8, "HAVE\x01", offer_string[0..5]);
    try testing.expectEqualSlices(u8, &key, offer_string[5..37]);
    try testing.expectEqualSlices(u8, &.{ 0b1, 0b10 }, offer_string[37..]);
    try expectHave(offer, control.readOffer(object_type, offer_string));
    try expectHave(.initHolding(group(), bits, false, false), control.readHolding(object_type, offer_string));

    const holding: Have = .initHolding(group(), bits, true, true);
    var held: [control.string_max]u8 = undefined;
    const holding_string = control.writeHolding(&holding, &held);
    try testing.expectEqualSlices(u8, "HAVE\x04", holding_string[0..5]);
    try testing.expectEqualSlices(u8, &.{ 0b11, 0b1, 0b10 }, holding_string[37..]);
    try expectHave(holding, control.readHolding(object_type, holding_string));
    try testing.expect(control.readOffer(object_type, holding_string) == null);

    var reserved = held;
    reserved[37] |= 4;
    try testing.expect(control.readHolding(object_type, reserved[0..holding_string.len]) == null);
    try testing.expect(control.readHolding(object_type, held[0..37]) == null);
    try testing.expect(control.readHolding(object_type, held[0..36]) == null);
    var other = held;
    other[4] = 2;
    try testing.expect(control.readHolding(object_type, other[0..holding_string.len]) == null);
    const stock: [20]u8 = @splat(0);
    try testing.expect(control.readHolding(object_type, &stock) == null);
    const chunk_id: [56]u8 = @splat(0);
    try testing.expect(control.readOffer(object_type, &chunk_id) == null);

    const empty: Have = .initHolding(group(), .empty, false, true);
    const empty_string = control.writeHolding(&empty, &out);
    try testing.expectEqual(control.holding_fixed, empty_string.len);
    try expectHave(empty, control.readHolding(object_type, empty_string));
    var long: [control.string_max + 1]u8 = @splat(0xff);
    long[0..control.holding_fixed].* = out[0..control.holding_fixed].*;
    try testing.expect(control.readHolding(object_type, &long) == null);
    try testing.expect(control.readHolding(object_type, long[0..control.string_max]) != null);
    long[4] = 1;
    try testing.expect(control.readOffer(object_type, long[0 .. control.offer_fixed + seacast.max_have_bytes + 1]) == null);
    try testing.expect(control.readOffer(object_type, long[0 .. control.offer_fixed + seacast.max_have_bytes]) != null);
}

test "bitmaps are least significant bit first with trailing zero bytes dropped" {
    var out: [control.string_max]u8 = undefined;
    const top: u32 = seacast.max_bitmap_bits - 1;
    const full: Have = .initHolding(group(), .fromIndices(&.{ 0, 8, top }), false, false);
    const full_string = control.writeHolding(&full, &out);
    try testing.expectEqual(control.string_max, full_string.len);
    try testing.expectEqual(@as(u8, 1), full_string[control.holding_fixed]);
    try testing.expectEqual(@as(u8, 1), full_string[control.holding_fixed + 1]);
    try testing.expectEqual(@as(u8, 0x80), full_string[control.string_max - 1]);
    try expectHave(full, control.readHolding(object_type, full_string));

    const low: Have = .initOffer(group(), .singleton(17));
    const low_string = control.writeOffer(&low, &out);
    try testing.expectEqualSlices(u8, &.{ 0, 0, 0b10 }, low_string[control.offer_fixed..]);

    var padded: [control.offer_fixed + 5]u8 = @splat(0);
    @memcpy(padded[0..low_string.len], low_string);
    try expectHave(low, control.readOffer(object_type, &padded));
}

test "entries are told apart by length and magic" {
    var out: [control.string_max]u8 = undefined;
    const empty_offer: Have = .initOffer(group(), .empty);
    const offer = control.writeOffer(&empty_offer, &out);
    try testing.expect(control.isSeacast(offer));
    const empty_want: Want = .initDirect(group(), .empty);
    try testing.expect(control.isSeacast(&control.writeWant(&empty_want, 0)));
    const chunk_id: [56]u8 = @splat(0);
    try testing.expect(control.isSeacast(&chunk_id));
    const stock: [20]u8 = @splat(0);
    try testing.expect(!control.isSeacast(&stock));
    try testing.expect(!control.isSeacast(offer[0 .. offer.len - 1]));
    try testing.expect(!control.isSeacast("HAVE"));
    try testing.expect(!control.isSeacast(&.{}));
    try testing.expect(!control.lengthAllowed(0));
    for ([_]usize{ 1, 6, 20, control.string_min, control.string_max, control.string_max + 1, control.id_max }) |len| try testing.expect(control.lengthAllowed(len));
    try testing.expect(!control.lengthAllowed(control.id_max + 1));
    // A holding whose bitmap is longer than the node holds is not read as one cut short.
    var long: [control.id_max]u8 = @splat(0);
    long[0..5].* = "HAVE\x04".*;
    long[control.holding_fixed] = 1;
    try testing.expect(control.readHolding(object_type, long[0..control.string_max]) != null);
    try testing.expect(control.readHolding(object_type, long[0 .. control.string_max + 1]) == null);
    try testing.expect(control.readHolding(object_type, &long) == null);
    long[4] = 1;
    try testing.expect(control.readOffer(object_type, long[0 .. control.string_max + 1]) == null);
    try testing.expect(control.readOffer(object_type, "MODE\x01\x01") == null);
}

fn readAll(entry: []const u8, hops: u8) void {
    if (control.readOffer(object_type, entry)) |have| {
        std.debug.assert(have.offer and !have.claim_all and !have.complete);
        var out: [control.string_max]u8 = undefined;
        const again = control.readOffer(object_type, control.writeOffer(&have, &out)).?;
        std.debug.assert(again.bits.eql(&have.bits) and again.group.eql(&have.group));
    }
    if (control.readHolding(object_type, entry)) |have| {
        std.debug.assert(!have.offer);
        var out: [control.string_max]u8 = undefined;
        const again = control.readHolding(object_type, control.writeHolding(&have, &out)).?;
        std.debug.assert(again.bits.eql(&have.bits) and again.claim_all == have.claim_all and again.complete == have.complete);
    }
    if (control.readWant(object_type, entry, hops)) |want| {
        std.debug.assert(want.bits.popcount() == 1 and want.hops <= hops);
        const index = want.bits.firstIndex().?;
        const again = control.readWant(object_type, &control.writeWant(&want, index), hops).?;
        std.debug.assert(again.bits.eql(&want.bits) and again.standing == want.standing and again.probe == want.probe);
    }
    _ = control.isSeacast(entry);
}

test "random and mutated entries never crash a reader" {
    var prng = std.Random.DefaultPrng.init(0x5eaca57);
    const random = prng.random();
    var buffer: [control.string_max + 64]u8 = undefined;
    for (0..20_000) |_| {
        const len = random.uintLessThan(usize, buffer.len + 1);
        random.bytes(buffer[0..len]);
        readAll(buffer[0..len], random.int(u8));
    }
    const magics = [_]*const [4]u8{ "HAVE", "WANT" };
    const versions = [_]u8{ 0, 1, 2, 4, 5, 0xff };
    for (0..20_000) |_| {
        const len = random.uintLessThan(usize, buffer.len + 1);
        random.bytes(buffer[0..len]);
        if (len >= 4) buffer[0..4].* = magics[random.uintLessThan(usize, magics.len)].*;
        if (len >= 5) buffer[4] = versions[random.uintLessThan(usize, versions.len)];
        if (len > 42 and random.boolean()) buffer[41] &= 3;
        if (len > 40 and random.boolean()) std.mem.writeInt(u32, buffer[37..41], random.uintLessThan(u32, 2 * seacast.max_bitmap_bits), .little);
        readAll(buffer[0..len], random.int(u8));
    }
    for (0..control.string_max + 2) |len| {
        for (magics) |magic| for (versions) |version| {
            @memset(buffer[0..len], 0xff);
            if (len >= 4) buffer[0..4].* = magic.*;
            if (len >= 5) buffer[4] = version;
            readAll(buffer[0..len], 0xff);
            if (len > 41) buffer[41] = 0;
            readAll(buffer[0..len], 0);
        };
    }
}
