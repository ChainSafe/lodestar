const std = @import("std");
const preset = @import("preset").preset;
const fork_types = @import("fork_types");
const e2s = @import("e2s.zig");

/// Parsed components of an .era file name.
/// Format: <config-name>-<era-number>-<short-era-root>.era
pub const EraFileName = struct {
    config_name: []const u8,
    era_number: u64,
    short_era_root: [8]u8,

    pub fn parse(path: []const u8) (error{InvalidEraFileName} || std.fmt.ParseIntError)!EraFileName {
        if (!std.mem.endsWith(u8, path, ".era")) {
            return error.InvalidEraFileName;
        }
        var it = std.mem.splitScalar(u8, std.Io.Dir.path.stem(path), '-');
        const config_name = it.next() orelse return error.InvalidEraFileName;
        const era_number = try std.fmt.parseUnsigned(u64, it.next() orelse return error.InvalidEraFileName, 10);
        var short_era_root: [8]u8 = undefined;
        const maybe_short_era_root = it.next() orelse return error.InvalidEraFileName;
        if (maybe_short_era_root.len != 8) {
            return error.InvalidEraFileName;
        }
        @memcpy(&short_era_root, maybe_short_era_root);
        return .{
            .config_name = config_name,
            .era_number = era_number,
            .short_era_root = short_era_root,
        };
    }
};

pub const GroupIndex = struct {
    state_index: e2s.SlotIndex,
    blocks_index: ?e2s.SlotIndex,

    /// Return the position of the group's Version entry.
    pub fn startOffset(self: GroupIndex) error{InvalidGroupStartIndex}!u64 {
        std.debug.assert(self.state_index.offsets.len == 1);
        var record_start = self.state_index.record_start;
        var offset = self.state_index.offsets[0];
        if (self.blocks_index) |blocks_index| {
            for (blocks_index.offsets) |block_offset| {
                if (blocks_index.isEmptyBlockOffset(block_offset)) continue;
                record_start = blocks_index.record_start;
                offset = block_offset;
                break;
            }
        }

        const signed_start = std.math.cast(i64, record_start) orelse return error.InvalidGroupStartIndex;
        const entry_position = std.math.add(i64, signed_start, offset) catch return error.InvalidGroupStartIndex;
        if (entry_position < e2s.header_size) return error.InvalidGroupStartIndex;
        return @intCast(entry_position - e2s.header_size);
    }

    pub fn deinit(self: GroupIndex, allocator: std.mem.Allocator) void {
        self.state_index.deinit(allocator);
        if (self.blocks_index) |bi| {
            bi.deinit(allocator);
        }
    }
};

/// Read state and block SlotIndex entries from an era file and validate alignment.
///
/// Ownership of the returned GroupIndex is transferred to the caller.
pub fn readGroupIndex(allocator: std.mem.Allocator, io: std.Io, file: std.Io.File, end: u64) !GroupIndex {
    const state_index = try e2s.readSlotIndex(allocator, io, file, end);
    errdefer state_index.deinit(allocator);

    if (state_index.offsets.len != 1) {
        return error.InvalidE2SHeader;
    }

    // Read block index if not genesis era (era 0)
    var blocks_index: ?e2s.SlotIndex = null;
    if (state_index.start_slot != 0) {
        blocks_index = try e2s.readSlotIndex(allocator, io, file, state_index.record_start);
        errdefer blocks_index.?.deinit(allocator);

        if (blocks_index.?.offsets.len != preset.SLOTS_PER_HISTORICAL_ROOT) {
            return error.InvalidE2SHeader;
        }

        // Validate block and state indices are properly aligned
        const expected_block_start = try std.math.sub(u64, state_index.start_slot, preset.SLOTS_PER_HISTORICAL_ROOT);
        if (blocks_index.?.start_slot != expected_block_start) {
            return error.InvalidE2SHeader;
        }
    }

    return .{
        .state_index = state_index,
        .blocks_index = blocks_index,
    };
}

/// Read all indices from an era file, ordered oldest group first.
///
/// Ownership of the returned GroupIndex slice is transferred to the caller
pub fn readAllGroupIndices(allocator: std.mem.Allocator, io: std.Io, file: std.Io.File) ![]GroupIndex {
    var end = try file.length(io);

    var group_indices = try std.ArrayList(GroupIndex).initCapacity(allocator, 1);
    errdefer {
        for (group_indices.items) |gi| {
            gi.deinit(allocator);
        }
        group_indices.deinit(allocator);
    }

    while (end > e2s.header_size) {
        const index = try readGroupIndex(allocator, io, file, end);
        errdefer index.deinit(allocator);

        const start = try index.startOffset();
        if (start >= end) return error.InvalidGroupStartIndex;
        try group_indices.append(allocator, index);
        end = start;
    }

    std.mem.reverse(GroupIndex, group_indices.items);
    return group_indices.toOwnedSlice(allocator);
}

pub fn isValidEraBlockSlot(slot: u64, era_number: u64) bool {
    return computeEraNumberFromBlockSlot(slot) == era_number;
}

pub fn isValidEraStateSlot(slot: u64, era_number: u64) bool {
    return slot % preset.SLOTS_PER_HISTORICAL_ROOT == 0 and slot / preset.SLOTS_PER_HISTORICAL_ROOT == era_number;
}

pub fn computeEraNumberFromBlockSlot(slot: u64) u64 {
    return slot / preset.SLOTS_PER_HISTORICAL_ROOT + 1;
}

pub fn computeStartBlockSlotFromEraNumber(era_number: u64) !u64 {
    return (try std.math.sub(u64, era_number, 1)) * preset.SLOTS_PER_HISTORICAL_ROOT;
}

/// Names an era by `historical_roots[era - 1]` while that list covers it, which includes the era
/// that ends at the Capella fork, and by the root of its historical summary afterwards.
pub fn getShortEraRoot(allocator: std.mem.Allocator, state: fork_types.AnyBeaconState) ![8]u8 {
    var short_era_root: [8]u8 = undefined;
    var s = state;
    var era_root: [32]u8 = undefined;
    const slot = try s.slot();
    if (slot == 0) {
        era_root = (try s.genesisValidatorsRoot()).*;
    } else {
        if (slot % preset.SLOTS_PER_HISTORICAL_ROOT != 0) return error.InvalidEraStateSlot;
        const era_number = slot / preset.SLOTS_PER_HISTORICAL_ROOT;
        var roots = try s.historicalRoots();
        const roots_count = try roots.length();
        if (era_number <= roots_count) {
            var root = try roots.get(era_number - 1);
            try root.toValue(allocator, &era_root);
        } else {
            var summaries = try s.historicalSummaries();
            const index = era_number - 1 - roots_count;
            if (index >= try summaries.length()) return error.MissingHistoricalSummary;
            var summary = try summaries.get(index);
            era_root = (try summary.hashTreeRoot()).*;
        }
    }

    _ = try std.mem.print(&short_era_root, "{x}", .{era_root[0..4]});
    return short_era_root;
}

// ── Unit tests ──────────────────────────────────────────────────────────

test {
    _ = @import("era_test.zig");
}
