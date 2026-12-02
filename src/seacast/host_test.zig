const std = @import("std");
const testing = std.testing;

const Bitmap = @import("bitmap.zig").Bitmap;
const host = @import("host.zig");
const message = @import("message.zig");
const support = @import("test_support.zig");
const types = @import("types.zig");
const GroupId = types.GroupId;

const D = host.Dispatch(support.TestBuffer, support.Catalog);

const Parts = struct {
    codec: support.Codec = .{},
    domain: support.Domain = .{},
    policy: support.Policy = .{},

    fn catalog(self: *Parts) support.Catalog {
        return .{ .codec = &self.codec, .domain = &self.domain, .policy = &self.policy };
    }
};

test "a method left out answers as the protocol's default" {
    var parts: Parts = .{};
    const catalog = parts.catalog();
    const group = support.group(1);
    const chunk = support.chunkOf(group, 2, 77);
    const join: message.Join = .{};

    const projected = D.project(catalog, &chunk);
    try testing.expectEqual(@as(usize, 1), projected.len);
    try testing.expect(projected.data[0][0].eql(&group));
    try testing.expectEqual(@as(u32, 2), projected.data[0][1]);
    try testing.expect(D.cross(catalog, &group, 2).isEmpty());
    try testing.expectEqual(@as(usize, 77), D.wireSize(catalog, &chunk, true));
    try testing.expect(D.sampleScope(catalog, &group).eql(&group));
    try testing.expectEqual(@as(?types.Shape, null), D.shapeByGroup(catalog, &group));
    try testing.expectEqual(@as(types.FamilyId, 0), D.family(catalog, &group));
    try testing.expect(D.derivedInterest(catalog, &group, null, 1, &@splat(0), &join).eql(&Bitmap.every_index));
    try testing.expect(D.ownInterest(catalog, &group).eql(&Bitmap.every_index));
    try testing.expectEqualSlices(types.FamilyId, &.{0}, D.familiesWithDuty(catalog, 0).constSlice());
    try testing.expectEqualSlices(types.FamilyId, &.{0}, D.families(catalog, 0).constSlice());
    try testing.expect(D.wantsFamily(catalog, 0, 9));
    try testing.expect(D.holdsFamily(catalog, 0, 9, 1, &@splat(0), &join));
    try testing.expect(D.highCustody(catalog, 0, &join));
    try testing.expect(!D.highCustody(catalog, 0, &.{ .interest = .derived }));
    try testing.expect(D.linkFloors(catalog, 0).isEmpty());
    try testing.expectEqual(types.Duty.forward, D.dutyFor(catalog, &group));
    try testing.expect(D.decodeAtK(catalog, &group));
    try testing.expectEqual(@as(?types.Duration, null), D.decodeLater(catalog, &group, 5));
    try testing.expect(D.repairTo(catalog, &group) == null);

    parts.domain.ends_at = 99;
    try testing.expectEqual(@as(?types.Timestamp, 99), D.deadline(catalog, &group, &.{}).end());
    parts.domain.verdict = .pending;
    try testing.expectEqual(types.ValidationResult.ignore, D.authenticate(catalog, &group, &@splat(0), &.{}));
}

test "a type the node has not joined reaches no host method" {
    var parts: Parts = .{};
    const catalog = parts.catalog();
    const other = GroupId.init(9, @splat(1), 0);
    var chunk = support.chunkOf(other, 2, 77);
    chunk.group = other;
    const join: message.Join = .{};

    try testing.expect(!D.joined(catalog, 9));
    try testing.expect(D.params(catalog, 9) == null);
    try testing.expect(D.params(catalog, 0) != null);
    try testing.expect(D.ourJoin(catalog, 9) == null);
    try testing.expect(D.shape(catalog, &chunk) == null);
    try testing.expect(D.check(catalog, &chunk) == .reject);
    try testing.expectEqual(types.ValidationResult.ignore, D.checkProof(catalog, &chunk));
    try testing.expectEqual(@as(usize, 0), parts.codec.proofs_checked);
    try testing.expect(D.project(catalog, &chunk).isEmpty());
    try testing.expectEqual(types.ValidationResult.ignore, D.authenticate(catalog, &other, &@splat(0), &.{}));
    try testing.expect(!D.authenticable(catalog, &other));
    try testing.expect(D.ownInterest(catalog, &other).isEmpty());
    try testing.expect(D.derivedInterest(catalog, &other, null, 1, &@splat(0), &join).isEmpty());
    try testing.expectEqual(types.Duty.none, D.dutyFor(catalog, &other));
    try testing.expect(!D.decodeAtK(catalog, &other));
    try testing.expect(D.familiesWithDuty(catalog, 9).isEmpty());
    try testing.expect(D.families(catalog, 9).isEmpty());
    try testing.expect(!D.wantsFamily(catalog, 9, 0));
    try testing.expect(D.repairTo(catalog, &other).?.isEmpty());
}

const WideCodec = struct {
    pub fn shape(_: *const WideCodec, _: *const message.ChunkMsg([]const u8)) ?types.Shape {
        return null;
    }
    pub fn check(_: *const WideCodec, _: *const message.ChunkMsg([]const u8)) bool {
        return true;
    }
    pub fn checkProof(_: *WideCodec, _: *const message.ChunkMsg([]const u8)) types.ValidationResult {
        return .accept;
    }
    pub fn headerId(_: *const WideCodec, _: *const message.ChunkMsg([]const u8)) types.Bytes32 {
        return @splat(0);
    }
    pub fn context(_: *const WideCodec, chunk: *const message.ChunkMsg([]const u8)) []const u8 {
        return chunk.frame;
    }
    pub fn project(_: *const WideCodec, chunk: *const message.ChunkMsg([]const u8)) host.Projected {
        var out: host.Projected = .{};
        out.push(.{ chunk.group, chunk.index }) catch unreachable;
        out.push(.{ chunk.group, 1 << 20 }) catch unreachable;
        out.push(.{ GroupId.init(9, chunk.group.key, 0), 1 }) catch unreachable;
        return out;
    }
    pub fn wireSize(_: *const WideCodec, chunk: *const message.ChunkMsg([]const u8), first: bool) usize {
        return chunk.frame.len + @as(usize, if (first) 100 else 0);
    }
};

test "a codec's own methods are used, and what it projects is cut to what can be named" {
    const Wide = host.Catalog(WideCodec, support.Domain, support.Policy);
    const Dw = host.Dispatch([]const u8, Wide);
    var codec: WideCodec = .{};
    var domain: support.Domain = .{};
    var policy: support.Policy = .{};
    const catalog: Wide = .{ .codec = &codec, .domain = &domain, .policy = &policy };
    const chunk: message.ChunkMsg([]const u8) = .{
        .group = support.group(4),
        .index = 3,
        .frame = "twelve bytes",
        .cached_id = support.chunkId(support.group(4), 3),
    };
    try testing.expectEqual(@as(usize, 1), Dw.project(catalog, &chunk).len);
    try testing.expectEqual(@as(usize, 112), Dw.wireSize(catalog, &chunk, true));
    try testing.expectEqual(@as(usize, 12), Dw.wireSize(catalog, &chunk, false));
    try testing.expectEqual(@as(usize, 12), host.bufferLen([]const u8, &chunk.frame));
}

test "the parts of the test catalog pass the checks" {
    comptime host.assertCodec(support.Codec);
    comptime host.assertDomain(support.Domain);
    comptime host.assertPolicy(support.Policy);
    comptime host.assertCatalog(support.Catalog);
    comptime host.assertBuffer(support.TestBuffer);
    comptime host.assertBuffer([]const u8);
}
