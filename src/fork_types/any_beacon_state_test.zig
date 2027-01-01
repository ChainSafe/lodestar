//! Tests for `any_beacon_state.zig`.

const std = @import("std");
const expect = std.testing.expect;
const Node = @import("persistent_merkle_tree").Node;
const ChunkedLeaf = @import("persistent_merkle_tree").ChunkedLeaf;
const ct = @import("consensus_types");
const AnyBeaconState = @import("any_beacon_state.zig").AnyBeaconState;

test "Heze state wrappers reject removed legacy fields" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 500_000 });
    defer pool.deinit();
    var state = try AnyBeaconState.fromValue(allocator, &pool, .heze, &ct.heze.BeaconState.default_value);
    defer state.deinit();
    try std.testing.expectError(error.InvalidAtFork, state.eth1Data());
    try std.testing.expectError(error.InvalidAtFork, state.eth1DepositIndex());
    try std.testing.expectError(error.InvalidAtFork, state.setEth1DepositIndex(0));
    const typed = state.castToFork(.heze);
    try std.testing.expectError(error.InvalidAtFork, typed.eth1Data());
    try std.testing.expectError(error.InvalidAtFork, typed.eth1DataVotes());
    try std.testing.expectError(error.InvalidAtFork, typed.eth1DepositIndex());
    try std.testing.expectError(error.InvalidAtFork, typed.depositRequestsStartIndex());
    try std.testing.expectError(error.InvalidAtFork, typed.resetEth1DataVotes());
    try std.testing.expectError(error.InvalidAtFork, typed.setDepositRequestsStartIndex(0));
}

fn expectListRoot(comptime List: type, value: *const List.Type, actual: *const [32]u8) !void {
    var expected: [32]u8 = undefined;
    try List.value.hashTreeRoot(value, &expected);
    try std.testing.expectEqualSlices(u8, &expected, actual);
}

test "electra - sanity" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 500_000 });
    defer pool.deinit();

    var beacon_state = try AnyBeaconState.fromValue(allocator, &pool, .electra, &ct.electra.BeaconState.default_value);
    defer beacon_state.deinit();

    try beacon_state.setSlot(12345);

    try std.testing.expect((try beacon_state.genesisTime()) == 0);
    try std.testing.expectEqualSlices(u8, &@as([32]u8, @splat(0)), (try beacon_state.genesisValidatorsRoot())[0..]);
    try std.testing.expect((try beacon_state.slot()) == 12345);
    try beacon_state.setSlot(2025);
    try std.testing.expect((try beacon_state.slot()) == 2025);

    const out: *const [32]u8 = try beacon_state.hashTreeRoot();
    try expect(!std.mem.eql(u8, (&@as([32]u8, @splat(0)))[0..], out.*[0..]));

    // TODO: more tests
}

test "hashTreeRootParallel should match hashTreeRoot on a state with lazy balances leaves" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 500_000 });
    defer pool.deinit();

    const balances_per_leaf = ChunkedLeaf.K * 4;
    // One more full leaf than a hashing task takes, plus a partial leaf.
    const balance_count = (Node.Id.lazy_leaf_roots_per_task + 1) * balances_per_leaf + 3;
    var balances: ct.electra.Balances.Type = .empty;
    defer balances.deinit(allocator);
    try balances.resize(allocator, balance_count);
    for (balances.items, 0..) |*balance, i| balance.* = i * 7919 + 1;

    var roots: [2][32]u8 = undefined;
    for (&roots, 0..) |*root, i| {
        var beacon_state = try AnyBeaconState.fromValue(allocator, &pool, .electra, &ct.electra.BeaconState.default_value);
        defer beacon_state.deinit();
        try beacon_state.castToFork(.electra).setBalances(&balances);
        root.* = if (i == 0)
            (try beacon_state.hashTreeRoot()).*
        else
            (try beacon_state.hashTreeRootParallel(std.testing.io)).*;
    }
    try std.testing.expectEqualSlices(u8, &roots[0], &roots[1]);
}

test "clone - sanity" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 500_000 });
    defer pool.deinit();

    var beacon_state = try AnyBeaconState.fromValue(allocator, &pool, .electra, &ct.electra.BeaconState.default_value);
    defer beacon_state.deinit();

    try beacon_state.setSlot(12345);
    try beacon_state.commit();

    // test the clone() and deinit() works fine without memory leak
    var cloned_state = try beacon_state.clone(.{});
    defer cloned_state.deinit();

    try expect((try cloned_state.slot()) == 12345);
}

test "clone - cases" {
    const allocator = std.testing.allocator;

    const TestCase = struct {
        name: []const u8,
        slot_set: u64,
        commit_before_clone: bool,
        expected_slot: u64,
    };

    const test_Case = [_]TestCase{
        .{ .name = "commit before clone", .slot_set = 12345, .commit_before_clone = true, .expected_slot = 12345 },
        .{ .name = "no commit before clone", .slot_set = 12345, .commit_before_clone = false, .expected_slot = 0 },
    };

    inline for (test_Case) |tc| {
        var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 500_000 });
        defer pool.deinit();

        var beacon_state = try AnyBeaconState.fromValue(allocator, &pool, .electra, &ct.electra.BeaconState.default_value);
        defer beacon_state.deinit();

        try beacon_state.setSlot(tc.slot_set);
        try expect((try beacon_state.slot()) == tc.slot_set);

        if (tc.commit_before_clone) {
            try beacon_state.commit();
        }

        var cloned_state = try beacon_state.clone(.{});
        defer cloned_state.deinit();

        const got = try cloned_state.slot();
        if (got != tc.expected_slot) {
            std.debug.print("clone case '{s}' failed: got slot {}, expected {}\n", .{ tc.name, got, tc.expected_slot });
            return error.TestExpectedEqual;
        }
    }
}

test "single proof: validators[0].withdrawal_credentials" {
    const allocator = std.testing.allocator;
    const ssz = @import("ssz");
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 500_000 });
    defer pool.deinit();

    var beacon_state = try AnyBeaconState.fromValue(
        allocator,
        &pool,
        .electra,
        &ct.electra.BeaconState.default_value,
    );
    defer beacon_state.deinit();

    // Bootstrap one validator so `validators[0]` exists.
    var validators_view = try beacon_state.validators();
    const validator_value = ct.electra.Validator.Type{
        .pubkey = @as([48]u8, @splat(1)),
        .withdrawal_credentials = @as([32]u8, @splat(0xab)),
        .effective_balance = 32_000_000_000,
        .slashed = false,
        .activation_eligibility_epoch = 0,
        .activation_epoch = 0,
        .exit_epoch = std.math.maxInt(u64),
        .withdrawable_epoch = std.math.maxInt(u64),
    };
    try validators_view.pushValue(&validator_value);
    try beacon_state.commit();

    const gindex = ssz.getPathGindex(ct.electra.BeaconState, "validators.0.withdrawal_credentials");
    var proof = try beacon_state.getSingleProof(allocator, @backingInt(gindex));
    defer proof.deinit(allocator);

    // The proof should be non-empty and the leaf should match the value
    // we set above. (We do not yet verify witness chain correctness — just
    // that proof generation does not error out with InvalidNode.)
    try std.testing.expect(proof.witnesses.len > 0);
    try std.testing.expectEqualSlices(u8, &@as([32]u8, @splat(0xab)), &proof.leaf);
}

test "single proof: balances[0]" {
    const allocator = std.testing.allocator;
    const ssz = @import("ssz");
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 500_000 });
    defer pool.deinit();

    var beacon_state = try AnyBeaconState.fromValue(
        allocator,
        &pool,
        .electra,
        &ct.electra.BeaconState.default_value,
    );
    defer beacon_state.deinit();

    var balances_view = try beacon_state.balances();
    try balances_view.push(31_000_000_000);
    try beacon_state.commit();

    const gindex = ssz.getPathGindex(ct.electra.BeaconState, "balances.0");
    var proof = try beacon_state.getSingleProof(allocator, @backingInt(gindex));
    defer proof.deinit(allocator);

    try std.testing.expect(proof.witnesses.len > 0);
    // balances[0] is a packed u64; only the low 8 bytes of the leaf carry
    // the value (LE-encoded), the rest of the chunk is zero-padded.
    var expected_leaf: [32]u8 = @as([32]u8, @splat(0));
    std.mem.writeInt(u64, expected_leaf[0..8], 31_000_000_000, .little);
    try std.testing.expectEqualSlices(u8, &expected_leaf, &proof.leaf);
}

test "state lists preserve borrowed mutations and concrete roots across forks" {
    const ForkSeq = @import("config").ForkSeq;
    const ForkTypes = @import("fork_types.zig").ForkTypes;
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 500_000 });
    defer pool.deinit();
    const baseline = pool.getNodesInUse();

    inline for (comptime std.meta.tags(ForkSeq)) |fork| {
        const State = ForkTypes(fork).BeaconState;
        {
            var state = try AnyBeaconState.fromValue(allocator, &pool, fork, &State.default_value);
            defer state.deinit();
            const validators = try state.validators();
            const balances = try state.balances();
            const Validator = State.getFieldType("validators").Element;
            if (comptime Validator == ct.phase0.Validator) {
                try validators.pushValue(&Validator.default_value);
            } else {
                try std.testing.expectError(error.InvalidAtFork, validators.pushValue(&ct.phase0.Validator.default_value));
                var fork_validators = try state.castToFork(fork).validators();
                try fork_validators.pushValue(&Validator.default_value);
            }
            try balances.push(123);
            try std.testing.expectEqual(@as(usize, 1), try state.validatorsCount());
            try std.testing.expectEqual(@as(u64, 123), try (try state.balances()).get(0));

            var expected_validators = State.getFieldType("validators").default_value;
            defer expected_validators.deinit(allocator);
            try expected_validators.append(allocator, Validator.default_value);
            try expectListRoot(State.getFieldType("validators"), &expected_validators, try state.castToFork(fork).inner.getFieldRoot("validators"));
            var iterator = validators.iteratorReadonly(0);
            if (comptime Validator == ct.phase0.Validator) {
                try std.testing.expectEqualDeep(Validator.default_value, (try iterator.nextValuePtr()).?.*);
            } else {
                try std.testing.expectError(error.InvalidAtFork, iterator.nextValuePtr());
            }

            var expected_balances = State.getFieldType("balances").default_value;
            defer expected_balances.deinit(allocator);
            try expected_balances.append(allocator, 123);
            try expectListRoot(State.getFieldType("balances"), &expected_balances, try state.castToFork(fork).inner.getFieldRoot("balances"));

            if (comptime fork.gte(.altair)) {
                const previous = try state.previousEpochParticipation();
                const current = try state.currentEpochParticipation();
                const scores = try state.inactivityScores();
                try previous.push(1);
                try current.push(2);
                try scores.push(3);
                try std.testing.expectEqual(@as(u8, 1), try (try state.previousEpochParticipation()).get(0));
                try std.testing.expectEqual(@as(u8, 2), try (try state.currentEpochParticipation()).get(0));
                try std.testing.expectEqual(@as(u64, 3), try (try state.inactivityScores()).get(0));
            } else {
                try std.testing.expectError(error.InvalidAtFork, state.previousEpochParticipation());
                try std.testing.expectError(error.InvalidAtFork, state.currentEpochParticipation());
                try std.testing.expectError(error.InvalidAtFork, state.inactivityScores());
            }

            if (comptime fork.gte(.electra)) {
                try (try state.pendingDeposits()).pushValue(&ct.electra.PendingDeposit.default_value);
                try (try state.pendingPartialWithdrawals()).pushValue(&ct.electra.PendingPartialWithdrawal.default_value);
                try (try state.pendingConsolidations()).pushValue(&ct.electra.PendingConsolidation.default_value);
                try std.testing.expectEqual(@as(usize, 1), try (try state.pendingDeposits()).length());
                try std.testing.expectEqual(@as(usize, 1), try (try state.pendingPartialWithdrawals()).length());
                try std.testing.expectEqual(@as(usize, 1), try (try state.pendingConsolidations()).length());
            } else {
                try std.testing.expectError(error.InvalidAtFork, state.pendingDeposits());
                try std.testing.expectError(error.InvalidAtFork, state.pendingPartialWithdrawals());
                try std.testing.expectError(error.InvalidAtFork, state.pendingConsolidations());
            }

            if (comptime fork.gte(.heze)) {
                try (try state.validatorPqRegistrations()).pushValue(&ct.heze.ValidatorPQRegistration.default_value);
                try (try state.builderPqRegistrations()).pushValue(&ct.heze.BuilderPQRegistration.default_value);
                try std.testing.expectEqual(@as(usize, 1), try (try state.validatorPqRegistrations()).length());
                try std.testing.expectEqual(@as(usize, 1), try (try state.builderPqRegistrations()).length());
            } else {
                try std.testing.expectError(error.InvalidAtFork, state.validatorPqRegistrations());
                try std.testing.expectError(error.InvalidAtFork, state.builderPqRegistrations());
            }
            try state.commit();
        }
        try std.testing.expectEqual(baseline, pool.getNodesInUse());
    }
}
