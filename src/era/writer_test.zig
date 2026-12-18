//! Tests for `Writer.zig`.

const std = @import("std");
const c = @import("config");
const preset = @import("preset").preset;
const era = @import("era.zig");
const Writer = @import("Writer.zig");

fn readSingleGroupIndex(allocator: std.mem.Allocator, io: std.Io, path: []const u8) !era.GroupIndex {
    const file = try std.Io.Dir.openFile(.cwd(), io, path, .{});
    defer file.close(io);
    const group_indices = try era.readAllGroupIndices(allocator, io, file);
    defer allocator.free(group_indices);
    errdefer for (group_indices) |group_index| group_index.deinit(allocator);
    try std.testing.expectEqual(1, group_indices.len);
    return group_indices[0];
}

test "Writer - genesis era" {
    const allocator = std.testing.allocator;
    const io = std.testing.io;

    var tmp_dir = std.testing.tmpDir(.{});
    defer tmp_dir.cleanup();
    const tmp_dir_path = try tmp_dir.dir.realPathFileAlloc(io, ".", allocator);
    defer allocator.free(tmp_dir_path);
    const out_path = try std.Io.Dir.path.join(allocator, &[_][]const u8{ tmp_dir_path, "out.era" });
    defer allocator.free(out_path);

    var writer = try Writer.open(c.mainnet.config, io, out_path, 0);
    try writer.writeCompressedState(allocator, 0, "00000000".*, "state");
    const era_path = try writer.finish(allocator, io);
    defer allocator.free(era_path);

    const group_index = try readSingleGroupIndex(allocator, io, era_path);
    defer group_index.deinit(allocator);
    try std.testing.expectEqual(0, group_index.state_index.start_slot);
    try std.testing.expectEqual(null, group_index.blocks_index);
}

test "Writer - era 1" {
    const allocator = std.testing.allocator;
    const io = std.testing.io;

    var tmp_dir = std.testing.tmpDir(.{});
    defer tmp_dir.cleanup();
    const tmp_dir_path = try tmp_dir.dir.realPathFileAlloc(io, ".", allocator);
    defer allocator.free(tmp_dir_path);
    const out_path = try std.Io.Dir.path.join(allocator, &[_][]const u8{ tmp_dir_path, "out.era" });
    defer allocator.free(out_path);

    var writer = try Writer.open(c.mainnet.config, io, out_path, 1);
    try writer.writeCompressedBlock(allocator, 0, "block");
    try writer.writeCompressedState(allocator, preset.SLOTS_PER_HISTORICAL_ROOT, "00000000".*, "state");
    const era_path = try writer.finish(allocator, io);
    defer allocator.free(era_path);

    const group_index = try readSingleGroupIndex(allocator, io, era_path);
    defer group_index.deinit(allocator);
    try std.testing.expectEqual(preset.SLOTS_PER_HISTORICAL_ROOT, group_index.state_index.start_slot);
    const blocks_index = group_index.blocks_index orelse return error.MissingBlockIndex;
    try std.testing.expectEqual(0, blocks_index.start_slot);
    const record_start: i64 = @intCast(blocks_index.record_start);
    try std.testing.expect(record_start + blocks_index.offsets[0] > 0);
    try std.testing.expectEqual(0, record_start + blocks_index.offsets[1]);
}
