//! Tests for `era.zig`.

const std = @import("std");
const c = @import("config");
const preset = @import("preset").preset;
const era = @import("era.zig");
const e2s = @import("e2s.zig");
const Reader = @import("Reader.zig");
const Writer = @import("Writer.zig");
const EraFileName = era.EraFileName;
const computeEraNumberFromBlockSlot = era.computeEraNumberFromBlockSlot;
const computeStartBlockSlotFromEraNumber = era.computeStartBlockSlotFromEraNumber;
const isValidEraBlockSlot = era.isValidEraBlockSlot;
const isValidEraStateSlot = era.isValidEraStateSlot;

test "EraFileName.parse - valid filename" {
    const result = try EraFileName.parse("mainnet-00001-a1b2c3d4.era");
    try std.testing.expectEqualStrings("mainnet", result.config_name);
    try std.testing.expectEqual(@as(u64, 1), result.era_number);
    try std.testing.expectEqualStrings("a1b2c3d4", &result.short_era_root);
}

test "EraFileName.parse - large era number" {
    const result = try EraFileName.parse("mainnet-99999-deadbeef.era");
    try std.testing.expectEqual(@as(u64, 99999), result.era_number);
    try std.testing.expectEqualStrings("deadbeef", &result.short_era_root);
}

test "EraFileName.parse - different config names" {
    const result = try EraFileName.parse("goerli-00042-12345678.era");
    try std.testing.expectEqualStrings("goerli", result.config_name);
    try std.testing.expectEqual(@as(u64, 42), result.era_number);
}

test "EraFileName.parse - invalid: no .era extension" {
    try std.testing.expectError(error.InvalidEraFileName, EraFileName.parse("mainnet-00001-a1b2c3d4.bin"));
}

test "EraFileName.parse - invalid: wrong root length" {
    try std.testing.expectError(error.InvalidEraFileName, EraFileName.parse("mainnet-00001-abc.era"));
}

test "EraFileName.parse - with directory path" {
    const result = try EraFileName.parse("/data/era/mainnet-00100-aabbccdd.era");
    try std.testing.expectEqualStrings("mainnet", result.config_name);
    try std.testing.expectEqual(@as(u64, 100), result.era_number);
}

test "computeEraNumberFromBlockSlot" {
    // Slot 0 → era 1 (genesis blocks are in era 1)
    try std.testing.expectEqual(@as(u64, 1), computeEraNumberFromBlockSlot(0));
    // Slot 8191 → era 1 (last slot of first era, with SLOTS_PER_HISTORICAL_ROOT=8192)
    try std.testing.expectEqual(@as(u64, 1), computeEraNumberFromBlockSlot(preset.SLOTS_PER_HISTORICAL_ROOT - 1));
    // Slot 8192 → era 2
    try std.testing.expectEqual(@as(u64, 2), computeEraNumberFromBlockSlot(preset.SLOTS_PER_HISTORICAL_ROOT));
}

test "computeStartBlockSlotFromEraNumber" {
    // Era 1 starts at slot 0
    try std.testing.expectEqual(@as(u64, 0), try computeStartBlockSlotFromEraNumber(1));
    // Era 2 starts at SLOTS_PER_HISTORICAL_ROOT
    try std.testing.expectEqual(@as(u64, preset.SLOTS_PER_HISTORICAL_ROOT), try computeStartBlockSlotFromEraNumber(2));
}

test "computeStartBlockSlotFromEraNumber - era 0 underflows" {
    try std.testing.expectError(error.Overflow, computeStartBlockSlotFromEraNumber(0));
}

test "isValidEraBlockSlot" {
    // Slot 0 is valid for era 1
    try std.testing.expect(isValidEraBlockSlot(0, 1));
    // Slot 0 is NOT valid for era 2
    try std.testing.expect(!isValidEraBlockSlot(0, 2));
    // Slot SLOTS_PER_HISTORICAL_ROOT is valid for era 2
    try std.testing.expect(isValidEraBlockSlot(preset.SLOTS_PER_HISTORICAL_ROOT, 2));
}

test "isValidEraStateSlot" {
    // Slot 0 is valid state slot for era 0
    try std.testing.expect(isValidEraStateSlot(0, 0));
    // Slot SLOTS_PER_HISTORICAL_ROOT is valid state slot for era 1
    try std.testing.expect(isValidEraStateSlot(preset.SLOTS_PER_HISTORICAL_ROOT, 1));
    // Non-aligned slot is not valid
    try std.testing.expect(!isValidEraStateSlot(1, 0));
    try std.testing.expect(!isValidEraStateSlot(100, 0));
}

test "era number and block slot roundtrip" {
    // For any era number > 0, the start block slot should map back to that era
    for (1..10) |era_num| {
        const start_slot = try computeStartBlockSlotFromEraNumber(era_num);
        try std.testing.expectEqual(era_num, computeEraNumberFromBlockSlot(start_slot));
    }
}

test "readAllGroupIndices - groups with empty slots are ordered oldest first" {
    const allocator = std.testing.allocator;
    const io = std.testing.io;

    var tmp_dir = std.testing.tmpDir(.{});
    defer tmp_dir.cleanup();
    const tmp_dir_path = try tmp_dir.dir.realPathFileAlloc(io, ".", allocator);
    defer allocator.free(tmp_dir_path);
    const out_path = try std.Io.Dir.path.join(allocator, &[_][]const u8{ tmp_dir_path, "out.era" });
    defer allocator.free(out_path);

    const first_era: u64 = 2;
    const block_offsets = [_]?u64{ 0, null, 1 };
    var writer = try Writer.open(c.mainnet.config, io, out_path, first_era);
    for (block_offsets, first_era..) |block_offset, era_number| {
        try writer.writeVersion(allocator);
        if (block_offset) |offset| {
            const start_slot = try computeStartBlockSlotFromEraNumber(era_number);
            try writer.writeCompressedBlock(allocator, start_slot + offset, "block");
        }
        try writer.writeCompressedState(allocator, era_number * preset.SLOTS_PER_HISTORICAL_ROOT, "00000000".*, "state");
    }
    const era_path = try writer.finish(allocator, io);
    defer allocator.free(era_path);

    {
        const file = try std.Io.Dir.openFile(.cwd(), io, era_path, .{ .mode = .read_write });
        defer file.close(io);
        const last_group = try era.readGroupIndex(allocator, io, file, try file.length(io));
        defer last_group.deinit(allocator);
        const blocks_index = last_group.blocks_index orelse return error.MissingBlockIndex;
        const first_offset_position = blocks_index.record_start + e2s.header_size + @sizeOf(u64);
        try file.writePositionalAll(io, &@as([@sizeOf(i64)]u8, @splat(0)), first_offset_position);
    }

    var reader = try Reader.open(allocator, io, c.mainnet.config, era_path);
    defer reader.close(allocator);

    try std.testing.expectEqual(block_offsets.len, reader.group_indices.len);
    for (reader.group_indices, first_era..) |group_index, era_number| {
        try std.testing.expectEqual(era_number * preset.SLOTS_PER_HISTORICAL_ROOT, group_index.state_index.start_slot);
    }
    for (first_era + 1..first_era + block_offsets.len) |era_number| {
        const start_slot = try computeStartBlockSlotFromEraNumber(era_number);
        const block = try reader.readCompressedBlock(allocator, start_slot);
        defer if (block) |data| allocator.free(data);
        try std.testing.expectEqual(null, block);
    }
}

fn writeSingleGroupEra(allocator: std.mem.Allocator, io: std.Io, dir_path: []const u8, era_number: u64) ![]const u8 {
    const out_path = try std.Io.Dir.path.join(allocator, &[_][]const u8{ dir_path, "out.era" });
    defer allocator.free(out_path);
    var writer = try Writer.open(c.mainnet.config, io, out_path, era_number);
    try writer.writeVersion(allocator);
    try writer.writeCompressedBlock(allocator, try computeStartBlockSlotFromEraNumber(era_number), "block");
    try writer.writeCompressedState(allocator, era_number * preset.SLOTS_PER_HISTORICAL_ROOT, "00000000".*, "state");
    return writer.finish(allocator, io);
}

fn writeU64At(io: std.Io, file: std.Io.File, value: u64, position: u64) !void {
    var buf: [8]u8 = undefined;
    std.mem.writeInt(u64, &buf, value, .little);
    try file.writePositionalAll(io, &buf, position);
}

test "Reader.readCompressedState - state offset before the file start is rejected" {
    const allocator = std.testing.allocator;
    const io = std.testing.io;

    var tmp_dir = std.testing.tmpDir(.{});
    defer tmp_dir.cleanup();
    const tmp_dir_path = try tmp_dir.dir.realPathFileAlloc(io, ".", allocator);
    defer allocator.free(tmp_dir_path);
    const era_number: u64 = 2;
    const era_path = try writeSingleGroupEra(allocator, io, tmp_dir_path, era_number);
    defer allocator.free(era_path);

    {
        const file = try std.Io.Dir.openFile(.cwd(), io, era_path, .{ .mode = .read_write });
        defer file.close(io);
        const group = try era.readGroupIndex(allocator, io, file, try file.length(io));
        defer group.deinit(allocator);
        const record_start = group.state_index.record_start;
        const before_file_start: i64 = -@as(i64, @intCast(record_start)) - 1;
        try writeU64At(io, file, @bitCast(before_file_start), record_start + e2s.header_size + @sizeOf(u64));
    }

    var reader = try Reader.open(allocator, io, c.mainnet.config, era_path);
    defer reader.close(allocator);
    try std.testing.expectError(error.InvalidStateIndex, reader.readCompressedState(allocator, null));
}

test "Reader.readCompressedBlock - slot outside the block index is rejected" {
    const allocator = std.testing.allocator;
    const io = std.testing.io;

    var tmp_dir = std.testing.tmpDir(.{});
    defer tmp_dir.cleanup();
    const tmp_dir_path = try tmp_dir.dir.realPathFileAlloc(io, ".", allocator);
    defer allocator.free(tmp_dir_path);
    const era_number: u64 = 2;
    const era_path = try writeSingleGroupEra(allocator, io, tmp_dir_path, era_number);
    defer allocator.free(era_path);

    const state_start_slot = era_number * preset.SLOTS_PER_HISTORICAL_ROOT - 1;
    {
        const file = try std.Io.Dir.openFile(.cwd(), io, era_path, .{ .mode = .read_write });
        defer file.close(io);
        const group = try era.readGroupIndex(allocator, io, file, try file.length(io));
        defer group.deinit(allocator);
        const blocks_index = group.blocks_index orelse return error.MissingBlockIndex;
        try writeU64At(io, file, state_start_slot, group.state_index.record_start + e2s.header_size);
        try writeU64At(io, file, state_start_slot - preset.SLOTS_PER_HISTORICAL_ROOT, blocks_index.record_start + e2s.header_size);
    }

    var reader = try Reader.open(allocator, io, c.mainnet.config, era_path);
    defer reader.close(allocator);
    const last_block_slot = try computeStartBlockSlotFromEraNumber(era_number + 1) - 1;
    try std.testing.expectError(error.InvalidBlockIndex, reader.readCompressedBlock(allocator, last_block_slot));
}

test "Reader.readState - state shorter than the slot field is rejected" {
    const allocator = std.testing.allocator;
    const io = std.testing.io;

    var tmp_dir = std.testing.tmpDir(.{});
    defer tmp_dir.cleanup();
    const tmp_dir_path = try tmp_dir.dir.realPathFileAlloc(io, ".", allocator);
    defer allocator.free(tmp_dir_path);
    const out_path = try std.Io.Dir.path.join(allocator, &[_][]const u8{ tmp_dir_path, "out.era" });
    defer allocator.free(out_path);
    const era_number: u64 = 0;
    var writer = try Writer.open(c.mainnet.config, io, out_path, era_number);
    try writer.writeSerializedState(allocator, era_number, "00000000".*, "state");
    const era_path = try writer.finish(allocator, io);
    defer allocator.free(era_path);

    var reader = try Reader.open(allocator, io, c.mainnet.config, era_path);
    defer reader.close(allocator);
    try std.testing.expectError(error.InvalidStateBytes, reader.readState(allocator, null));
}

test "readAllGroupIndices - block index ending before a full count field is rejected" {
    const allocator = std.testing.allocator;
    const io = std.testing.io;

    var tmp_dir = std.testing.tmpDir(.{});
    defer tmp_dir.cleanup();
    const tmp_dir_path = try tmp_dir.dir.realPathFileAlloc(io, ".", allocator);
    defer allocator.free(tmp_dir_path);
    const path = try std.Io.Dir.path.join(allocator, &[_][]const u8{ tmp_dir_path, "index-only.era" });
    defer allocator.free(path);

    var offsets = [_]i64{0};
    const state_index = e2s.SlotIndex{ .start_slot = preset.SLOTS_PER_HISTORICAL_ROOT, .offsets = &offsets, .record_start = 0 };
    const payload = try state_index.serialize(allocator);
    defer allocator.free(payload);

    const file = try std.Io.Dir.createFile(.cwd(), io, path, .{ .read = true });
    defer file.close(io);
    try e2s.writeEntry(io, file, 0, .SlotIndex, payload);

    try std.testing.expectError(error.Overflow, era.readAllGroupIndices(allocator, io, file));
}

test "getShortEraRoot - the era that ends at the Capella fork uses its historical root" {
    const ct = @import("consensus_types");
    const fork_types = @import("fork_types");
    const Node = @import("persistent_merkle_tree").Node;
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 500_000 });
    defer pool.deinit();
    var state = try fork_types.AnyBeaconState.fromValue(allocator, &pool, .capella, &ct.capella.BeaconState.default_value);
    defer state.deinit();

    var roots = try state.historicalRoots();
    try roots.pushValue(&@as([32]u8, @splat(0x11)));
    try roots.pushValue(&@as([32]u8, @splat(0x22)));
    try state.setSlot(2 * preset.SLOTS_PER_HISTORICAL_ROOT);
    try std.testing.expectEqualStrings("22222222", &try era.getShortEraRoot(allocator, state));

    try state.setSlot(3 * preset.SLOTS_PER_HISTORICAL_ROOT);
    try std.testing.expectError(error.MissingHistoricalSummary, era.getShortEraRoot(allocator, state));

    const summary: ct.capella.HistoricalSummary.Type = .{
        .block_summary_root = @splat(0x33),
        .state_summary_root = @splat(0x44),
    };
    var summaries = try state.historicalSummaries();
    try summaries.pushValue(&summary);
    var summary_root: [32]u8 = undefined;
    try ct.capella.HistoricalSummary.value.hashTreeRoot(&summary, &summary_root);
    var expected: [8]u8 = undefined;
    _ = try std.mem.print(&expected, "{x}", .{summary_root[0..4]});
    try std.testing.expectEqualStrings(&expected, &try era.getShortEraRoot(allocator, state));
}
