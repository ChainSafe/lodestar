//! What an Izar epoch transition reads of the attesting sets. From Izar the active validators of
//! an epoch are its attesting set: only its members earn participation flags, rewards and
//! penalties, and only the core counts toward justification.

const std = @import("std");
const Allocator = std.mem.Allocator;
const BeaconState = @import("fork_types").BeaconState;
const attester_status = @import("../utils/attester_status.zig");
const attesting_set = @import("../utils/attesting_set.zig");
const vfc = @import("./validator_flat_cache.zig");

const FLAG_UNSLASHED = attester_status.FLAG_UNSLASHED;
const FLAG_ELIGIBLE_ATTESTER = attester_status.FLAG_ELIGIBLE_ATTESTER;
const FLAG_PREV_TARGET_ATTESTER_UNSLASHED = attester_status.FLAG_PREV_TARGET_ATTESTER_UNSLASHED;
const FLAG_CURR_TARGET_UNSLASHED = attester_status.FLAG_CURR_TARGET_ATTESTER | FLAG_UNSLASHED;
const hasMarkers = attester_status.hasMarkers;

pub const IzarEpochData = struct {
    /// Effective balance increments of the previous epoch's attesting set, at least 1
    prev_attesting_balance: u64,
    /// The previous epoch's attesting set is empty, as it is for the epoch before the fork
    prev_attesting_set_empty: bool,
    /// Effective balance increments of the current epoch's attesting set, at least 1
    curr_attesting_balance: u64,
    /// Effective balance increments of the current epoch's core, at least 1
    curr_core_balance: u64,
    /// Unslashed target voters of the core of the previous and current epochs, at least 1
    prev_core_target: u64,
    curr_core_target: u64,
    /// The previous epoch's orbit, sorted, whose rewards and penalties are scaled
    prev_orbit: []u64,
    prev_orbit_candidate_count: u64,
    /// Members of the next epoch's attesting set
    attesting_next: std.DynamicBitSetUnmanaged,
    /// The next epoch's core, whose stake the churn limits of that epoch are shares of
    core_next: []u64,

    pub fn deinit(self: *IzarEpochData, allocator: Allocator) void {
        allocator.free(self.prev_orbit);
        allocator.free(self.core_next);
        self.attesting_next.deinit(allocator);
    }

    pub fn isInPrevOrbit(self: *const IzarEpochData, index: u64) bool {
        return std.sort.binarySearch(u64, self.prev_orbit, index, struct {
            fn order(context: u64, item: u64) std.math.Order {
                return std.math.order(context, item);
            }
        }.order) != null;
    }

    /// Rewrites `flags` so that participation and eligibility follow the attesting sets, and
    /// the activity of the previous and current epochs is membership of their attesting sets.
    /// `previous_participation` and `current_participation` are the state's flags.
    pub fn init(
        allocator: Allocator,
        state: *BeaconState(.izar),
        fields: std.MultiArrayList(vfc.ValidatorFields).Slice,
        effective_balance_increments: []const u16,
        previous_participation: []const u8,
        current_participation: []const u8,
        prev_epoch: u64,
        current_epoch: u64,
        flags: []u8,
        is_active_prev: []bool,
        is_active_curr: []bool,
    ) !IzarEpochData {
        const validator_count = flags.len;

        // A state whose epoch processing has already fixed the set of the epoch after next no longer
        // holds the previous epoch's set: nothing of the previous epoch is left to process then
        var prev = attesting_set.readAttestingSet(allocator, state, prev_epoch) catch |err| switch (err) {
            error.AttestingSetNotFound => if (prev_epoch != current_epoch) try emptySet(allocator, prev_epoch) else return err,
            else => return err,
        };
        defer prev.deinit(allocator);
        var curr = try attesting_set.readAttestingSet(allocator, state, current_epoch);
        defer curr.deinit(allocator);
        var next = try attesting_set.readAttestingSet(allocator, state, current_epoch + 1);
        defer next.deinit(allocator);

        var in_prev = try membership(allocator, &prev, validator_count);
        defer in_prev.deinit(allocator);
        var in_curr = try membership(allocator, &curr, validator_count);
        defer in_curr.deinit(allocator);
        var attesting_next = try membership(allocator, &next, validator_count);
        errdefer attesting_next.deinit(allocator);

        for (0..validator_count) |i| {
            const validator = fields.get(i);
            var flag: u8 = 0;
            if (!validator.bits.slashed) flag |= FLAG_UNSLASHED;
            const prev_member = in_prev.isSet(i);
            const curr_member = in_curr.isSet(i);
            if (prev_member or (validator.bits.slashed and prev_epoch + 1 < validator.withdrawable_epoch)) {
                flag |= FLAG_ELIGIBLE_ATTESTER;
            }
            flag |= (if (prev_member) previous_participation[i] else 0) |
                (if (curr_member) current_participation[i] << 3 else 0);
            flags[i] = flag;
            is_active_prev[i] = prev_member;
            is_active_curr[i] = curr_member;
        }

        var curr_core_balance: u64 = 0;
        var curr_core_target: u64 = 0;
        for (curr.core) |index| {
            const increment = effective_balance_increments[@intCast(index)];
            curr_core_balance += increment;
            if (hasMarkers(flags[@intCast(index)], FLAG_CURR_TARGET_UNSLASHED)) curr_core_target += increment;
        }
        var prev_core_target: u64 = 0;
        for (prev.core) |index| {
            if (hasMarkers(flags[@intCast(index)], FLAG_PREV_TARGET_ATTESTER_UNSLASHED)) {
                prev_core_target += effective_balance_increments[@intCast(index)];
            }
        }

        const prev_orbit = try allocator.dupe(u64, prev.orbit);
        errdefer allocator.free(prev_orbit);
        const core_next = try allocator.dupe(u64, next.core);
        return .{
            .prev_attesting_balance = @max(1, sumIncrements(effective_balance_increments, &prev)),
            .prev_attesting_set_empty = prev.core.len == 0 and prev.orbit.len == 0,
            .curr_attesting_balance = @max(1, sumIncrements(effective_balance_increments, &curr)),
            .curr_core_balance = @max(1, curr_core_balance),
            .prev_core_target = @max(1, prev_core_target),
            .curr_core_target = @max(1, curr_core_target),
            .prev_orbit = prev_orbit,
            .prev_orbit_candidate_count = prev.orbit_candidate_count,
            .attesting_next = attesting_next,
            .core_next = core_next,
        };
    }
};

fn emptySet(allocator: Allocator, epoch: u64) !attesting_set.AttestingSet {
    return .{ .epoch = epoch, .core = try allocator.alloc(u64, 0), .orbit = try allocator.alloc(u64, 0), .orbit_candidate_count = 0 };
}

fn membership(allocator: Allocator, set: *const attesting_set.AttestingSet, validator_count: usize) !std.DynamicBitSetUnmanaged {
    var bits = try std.DynamicBitSetUnmanaged.initEmpty(allocator, validator_count);
    errdefer bits.deinit(allocator);
    for ([_][]const u64{ set.core, set.orbit }) |indices| {
        for (indices) |index| {
            if (index >= validator_count) return error.InvalidAttestingSetIndex;
            bits.set(@intCast(index));
        }
    }
    return bits;
}

fn sumIncrements(effective_balance_increments: []const u16, set: *const attesting_set.AttestingSet) u64 {
    var total: u64 = 0;
    for ([_][]const u64{ set.core, set.orbit }) |indices| {
        for (indices) |index| total += effective_balance_increments[@intCast(index)];
    }
    return total;
}
