const std = @import("std");
const gloas = @import("gloas.zig");
const preset = @import("preset").preset;
const ssz = @import("ssz");

const UnlimitedFixed = ssz.FixedProgressiveListType(gloas.BuilderExitRequest, .{});
const UnlimitedVariable = ssz.VariableProgressiveListType(gloas.Attestation, .{});
const UnlimitedTransactions = ssz.VariableProgressiveListType(gloas.Transaction, .{});
const UnlimitedBits = ssz.ProgressiveBitListType(.{});
const UnlimitedTransaction = ssz.ProgressiveByteListType(.{});

fn assertLimit(comptime ST: type, comptime expected: usize) void {
    if (ST.limit != expected) {
        @compileError("expected " ++ @typeName(ST) ++ " to carry limit " ++
            std.fmt.comptimePrint("{d}", .{expected}) ++ ", found " ++
            std.fmt.comptimePrint("{d}", .{ST.limit}));
    }
}

test "gloas bounded aliases should carry the preset limits" {
    // Fixed operation and request lists.
    assertLimit(gloas.ProposerSlashings, preset.MAX_PROPOSER_SLASHINGS);
    assertLimit(gloas.VoluntaryExits, preset.MAX_VOLUNTARY_EXITS);
    assertLimit(gloas.Deposits, 0);
    assertLimit(gloas.Withdrawals, preset.MAX_WITHDRAWALS_PER_PAYLOAD);
    assertLimit(gloas.SignedBLSToExecutionChanges, preset.MAX_BLS_TO_EXECUTION_CHANGES);
    assertLimit(gloas.BlobKzgCommitments, preset.MAX_BLOB_COMMITMENTS_PER_BLOCK);
    assertLimit(gloas.KZGProofs, preset.MAX_BLOB_COMMITMENTS_PER_BLOCK);
    assertLimit(gloas.DataColumn, preset.MAX_BLOB_COMMITMENTS_PER_BLOCK);
    assertLimit(gloas.WithdrawalRequests, preset.MAX_WITHDRAWAL_REQUESTS_PER_PAYLOAD);
    assertLimit(gloas.ConsolidationRequests, preset.MAX_CONSOLIDATION_REQUESTS_PER_PAYLOAD);
    assertLimit(gloas.BuilderDepositRequests, preset.MAX_BUILDER_DEPOSIT_REQUESTS_PER_PAYLOAD);
    assertLimit(gloas.BuilderExitRequests, preset.MAX_BUILDER_EXIT_REQUESTS_PER_PAYLOAD);
    assertLimit(gloas.PayloadAttestations, preset.MAX_PAYLOAD_ATTESTATIONS);
    // Attestation-backed bounds.
    assertLimit(gloas.AggregationBits, preset.MAX_VALIDATORS_PER_COMMITTEE * preset.MAX_COMMITTEES_PER_SLOT);
    assertLimit(gloas.AttestingIndices, preset.MAX_VALIDATORS_PER_COMMITTEE * preset.MAX_COMMITTEES_PER_SLOT);
    assertLimit(gloas.Attestations, preset.MAX_ATTESTATIONS_ELECTRA);
    assertLimit(gloas.AttesterSlashings, preset.MAX_ATTESTER_SLASHINGS_ELECTRA);
    // Execution payload bounds.
    assertLimit(gloas.Transaction, preset.MAX_BYTES_PER_TRANSACTION);
    assertLimit(gloas.Transactions, preset.MAX_TRANSACTIONS_PER_PAYLOAD);

    // Aliases that must stay unbounded. `limit` is capped by what a node-backed tree can address,
    // so the declaration intent lives in `opts.limit`.
    try std.testing.expectEqual(@as(usize, std.math.maxInt(usize)), gloas.DepositRequests.opts.limit);
    try std.testing.expectEqual(@as(usize, std.math.maxInt(usize)), gloas.Builders.opts.limit);
    try std.testing.expectEqual(@as(usize, std.math.maxInt(usize)), gloas.BuilderPendingWithdrawals.opts.limit);
    try std.testing.expectEqual(@as(usize, std.math.maxInt(usize)), gloas.BlockAccessList.opts.limit);

    // Metadata: limit0 is empty-only; state-list chunked_leaf options stay untouched.
    try std.testing.expectEqual(@as(usize, 0), gloas.Deposits.max_size);
    try std.testing.expectEqual(@as(usize, preset.MAX_BUILDER_EXIT_REQUESTS_PER_PAYLOAD * gloas.BuilderExitRequest.fixed_size), gloas.BuilderExitRequests.max_size);
    try std.testing.expectEqual(@as(usize, (preset.MAX_VALIDATORS_PER_COMMITTEE * preset.MAX_COMMITTEES_PER_SLOT) / 8 + 1), gloas.AggregationBits.max_size);
    try std.testing.expect(gloas.Balances.opts.chunked_leaf);
    try std.testing.expect(gloas.EpochParticipation.opts.chunked_leaf);
    try std.testing.expect(gloas.InactivityScores.opts.chunked_leaf);
}

/// Asserts `count` zero elements of a fixed-element list reject with `LengthOverLimit` before any
/// allocation: the zero bytes are valid SSZ, so only the limit check can reject them.
fn expectFixedOverLimitRejects(comptime ST: type, count: usize, failing: *std.testing.FailingAllocator) !void {
    const bytes = try std.testing.allocator.alloc(u8, count * ST.Element.fixed_size);
    defer std.testing.allocator.free(bytes);
    @memset(bytes, 0);

    var out = ST.default_value;
    defer ST.deinit(failing.allocator(), &out);
    try std.testing.expectError(error.LengthOverLimit, ST.deserializeFromBytes(failing.allocator(), bytes, &out));
    try std.testing.expect(!failing.has_induced_failure);
}

/// Builds a serialized all-empty transactions payload: `count` little-endian u32 offsets, each
/// pointing at the end of the 4*count-byte offset table, so the first offset yields the count.
fn emptyTransactionsBytes(allocator: std.mem.Allocator, count: usize) ![]u8 {
    const buf = try allocator.alloc(u8, count * 4);
    errdefer allocator.free(buf);
    var i: usize = 0;
    while (i < count) : (i += 1) {
        std.mem.writeInt(u32, buf[i * 4 ..][0..4], @intCast(buf.len), .little);
    }
    return buf;
}

test "fixed operation and request lists should reject over-limit bytes before allocating" {
    var failing = std.testing.FailingAllocator.init(std.testing.allocator, .{ .fail_index = 0 });
    try expectFixedOverLimitRejects(gloas.BuilderExitRequests, preset.MAX_BUILDER_EXIT_REQUESTS_PER_PAYLOAD + 1, &failing);
    try expectFixedOverLimitRejects(gloas.BuilderDepositRequests, preset.MAX_BUILDER_DEPOSIT_REQUESTS_PER_PAYLOAD + 1, &failing);
    try expectFixedOverLimitRejects(gloas.WithdrawalRequests, preset.MAX_WITHDRAWAL_REQUESTS_PER_PAYLOAD + 1, &failing);
    try expectFixedOverLimitRejects(gloas.ConsolidationRequests, preset.MAX_CONSOLIDATION_REQUESTS_PER_PAYLOAD + 1, &failing);
    try expectFixedOverLimitRejects(gloas.ProposerSlashings, preset.MAX_PROPOSER_SLASHINGS + 1, &failing);
    try expectFixedOverLimitRejects(gloas.VoluntaryExits, preset.MAX_VOLUNTARY_EXITS + 1, &failing);
    try expectFixedOverLimitRejects(gloas.Withdrawals, preset.MAX_WITHDRAWALS_PER_PAYLOAD + 1, &failing);
    try expectFixedOverLimitRejects(gloas.SignedBLSToExecutionChanges, preset.MAX_BLS_TO_EXECUTION_CHANGES + 1, &failing);
    try expectFixedOverLimitRejects(gloas.BlobKzgCommitments, preset.MAX_BLOB_COMMITMENTS_PER_BLOCK + 1, &failing);
    try expectFixedOverLimitRejects(gloas.KZGProofs, preset.MAX_BLOB_COMMITMENTS_PER_BLOCK + 1, &failing);
    try expectFixedOverLimitRejects(gloas.PayloadAttestations, preset.MAX_PAYLOAD_ATTESTATIONS + 1, &failing);
    try expectFixedOverLimitRejects(gloas.Deposits, 1, &failing);

    // At the limit the same zero bytes decode.
    var out = gloas.BuilderExitRequests.default_value;
    defer gloas.BuilderExitRequests.deinit(std.testing.allocator, &out);
    const at_limit = [_]u8{0} ** (preset.MAX_BUILDER_EXIT_REQUESTS_PER_PAYLOAD * gloas.BuilderExitRequest.fixed_size);
    try gloas.BuilderExitRequests.deserializeFromBytes(std.testing.allocator, &at_limit, &out);
    try std.testing.expectEqual(preset.MAX_BUILDER_EXIT_REQUESTS_PER_PAYLOAD, out.items.len);
}

test "huge-cap aliases should reject over-limit lengths without materializing full sizes" {
    const allocator = std.testing.allocator;

    // KZGProofs shares DataColumn's limit constant; 4097 zero proofs are valid SSZ bytes (~192 KiB)
    // and reject on the count check alone.
    var failing = std.testing.FailingAllocator.init(allocator, .{ .fail_index = 0 });
    const proofs = try allocator.alloc(u8, (preset.MAX_BLOB_COMMITMENTS_PER_BLOCK + 1) * gloas.KZGProofs.Element.fixed_size);
    defer allocator.free(proofs);
    @memset(proofs, 0);
    var proofs_out = gloas.KZGProofs.default_value;
    defer gloas.KZGProofs.deinit(failing.allocator(), &proofs_out);
    try std.testing.expectError(error.LengthOverLimit, gloas.KZGProofs.deserializeFromBytes(failing.allocator(), proofs, &proofs_out));
    try std.testing.expect(!failing.has_induced_failure);

    // Transactions at its actual 2**20 cap: all-empty transactions serialize to one 4-byte offset
    // each, so a 4*N-byte offset table decodes to N empty elements and the first offset alone
    // carries the count.
    const over = try emptyTransactionsBytes(allocator, preset.MAX_TRANSACTIONS_PER_PAYLOAD + 1);
    defer allocator.free(over);
    var transactions_out = gloas.Transactions.default_value;
    defer gloas.Transactions.deinit(failing.allocator(), &transactions_out);
    try std.testing.expectError(error.invalidOffsetCount, gloas.Transactions.deserializeFromBytes(failing.allocator(), over, &transactions_out));
    try std.testing.expect(!failing.has_induced_failure);

    var at_limit_out = gloas.Transactions.default_value;
    defer gloas.Transactions.deinit(allocator, &at_limit_out);
    const at_limit = try emptyTransactionsBytes(allocator, preset.MAX_TRANSACTIONS_PER_PAYLOAD);
    defer allocator.free(at_limit);
    try gloas.Transactions.deserializeFromBytes(allocator, at_limit, &at_limit_out);
    try std.testing.expectEqual(preset.MAX_TRANSACTIONS_PER_PAYLOAD, at_limit_out.items.len);
    for (at_limit_out.items) |*transaction| try std.testing.expectEqual(@as(usize, 0), transaction.items.len);
}

test "variable operation lists should reject over-count before allocating" {
    const allocator = std.testing.allocator;
    var failing = std.testing.FailingAllocator.init(allocator, .{ .fail_index = 0 });

    // Real aliases at their actual limits: one over the limit must reject on the offset count
    // alone, before the failing allocator sees a single request.
    inline for (.{ gloas.Attestations, gloas.AttesterSlashings }) |ST| {
        var value: ST.Type = .empty;
        defer ST.deinit(allocator, &value);
        var i: usize = 0;
        while (i <= ST.limit) : (i += 1) try value.append(allocator, ST.Element.default_value);
        const bytes = try allocator.alloc(u8, ST.serializedSize(&value));
        defer allocator.free(bytes);
        _ = ST.serializeIntoBytes(&value, bytes);

        var out = ST.default_value;
        defer ST.deinit(failing.allocator(), &out);
        try std.testing.expectError(error.invalidOffsetCount, ST.deserializeFromBytes(failing.allocator(), bytes, &out));
        try std.testing.expect(!failing.has_induced_failure);
    }

    // At the limit the same default elements decode.
    inline for (.{ gloas.Attestations, gloas.AttesterSlashings }) |ST| {
        var value: ST.Type = .empty;
        defer ST.deinit(allocator, &value);
        var i: usize = 0;
        while (i < ST.limit) : (i += 1) try value.append(allocator, ST.Element.default_value);
        const bytes = try allocator.alloc(u8, ST.serializedSize(&value));
        defer allocator.free(bytes);
        _ = ST.serializeIntoBytes(&value, bytes);
        var out = ST.default_value;
        defer ST.deinit(allocator, &out);
        try ST.deserializeFromBytes(allocator, bytes, &out);
        try std.testing.expectEqual(@as(usize, ST.limit), out.items.len);
    }

    // Generic variable-element list at an actual small limit.
    const Generic = ssz.VariableProgressiveListType(ssz.ProgressiveByteListType(.{}), .{ .limit = 1 });
    var generic_out = Generic.default_value;
    defer Generic.deinit(failing.allocator(), &generic_out);
    try std.testing.expectError(error.invalidOffsetCount, Generic.deserializeFromBytes(failing.allocator(), &.{ 8, 0, 0, 0, 8, 0, 0, 0 }, &generic_out));
    try std.testing.expect(!failing.has_induced_failure);
}

test "legacy Deposits should accept only empty values" {
    const allocator = std.testing.allocator;
    var empty = gloas.Deposits.default_value;
    defer gloas.Deposits.deinit(allocator, &empty);
    try gloas.Deposits.deserializeFromBytes(allocator, "", &empty);
    try std.testing.expectEqual(@as(usize, 0), empty.items.len);

    var empty_json = gloas.Deposits.default_value;
    defer gloas.Deposits.deinit(allocator, &empty_json);
    var scanner = std.json.Scanner.initCompleteInput(allocator, "[]");
    defer scanner.deinit();
    try gloas.Deposits.deserializeFromJson(allocator, &scanner, &empty_json);
    try std.testing.expectEqual(@as(usize, 0), empty_json.items.len);

    var failing = std.testing.FailingAllocator.init(allocator, .{ .fail_index = 0 });
    const one = [_]u8{0} ** gloas.Deposit.fixed_size;
    var one_out = gloas.Deposits.default_value;
    defer gloas.Deposits.deinit(failing.allocator(), &one_out);
    try std.testing.expectError(error.LengthOverLimit, gloas.Deposits.deserializeFromBytes(failing.allocator(), &one, &one_out));
    try std.testing.expect(!failing.has_induced_failure);
}

test "limited aliases should keep bytes and roots identical to unbounded equivalents" {
    const allocator = std.testing.allocator;

    // Fixed-element list: one borrowed value hashed through both types.
    var fixed_value: gloas.BuilderExitRequests.Type = .empty;
    defer fixed_value.deinit(allocator);
    try fixed_value.appendSlice(allocator, &.{ gloas.BuilderExitRequest.default_value, gloas.BuilderExitRequest.default_value });
    var fixed_limited_root: [32]u8 = undefined;
    var fixed_unbounded_root: [32]u8 = undefined;
    try gloas.BuilderExitRequests.hashTreeRoot(allocator, &fixed_value, &fixed_limited_root);
    try UnlimitedFixed.hashTreeRoot(allocator, &fixed_value, &fixed_unbounded_root);
    try std.testing.expectEqualSlices(u8, &fixed_unbounded_root, &fixed_limited_root);
    const fixed_bytes = try allocator.alloc(u8, gloas.BuilderExitRequests.serializedSize(&fixed_value));
    defer allocator.free(fixed_bytes);
    try std.testing.expectEqual(UnlimitedFixed.serializedSize(&fixed_value), gloas.BuilderExitRequests.serializedSize(&fixed_value));
    _ = gloas.BuilderExitRequests.serializeIntoBytes(&fixed_value, fixed_bytes);
    const fixed_unbounded_bytes = try allocator.alloc(u8, UnlimitedFixed.serializedSize(&fixed_value));
    defer allocator.free(fixed_unbounded_bytes);
    _ = UnlimitedFixed.serializeIntoBytes(&fixed_value, fixed_unbounded_bytes);
    try std.testing.expectEqualSlices(u8, fixed_unbounded_bytes, fixed_bytes);
    var fixed_decoded = gloas.BuilderExitRequests.default_value;
    defer gloas.BuilderExitRequests.deinit(allocator, &fixed_decoded);
    try gloas.BuilderExitRequests.deserializeFromBytes(allocator, fixed_bytes, &fixed_decoded);
    try std.testing.expect(gloas.BuilderExitRequests.equals(&fixed_value, &fixed_decoded));
    var fixed_decoded_root: [32]u8 = undefined;
    try gloas.BuilderExitRequests.hashTreeRoot(allocator, &fixed_decoded, &fixed_decoded_root);
    try std.testing.expectEqualSlices(u8, &fixed_unbounded_root, &fixed_decoded_root);

    // Variable-element list.
    var variable_value: gloas.Attestations.Type = .empty;
    defer gloas.Attestations.deinit(allocator, &variable_value);
    try variable_value.appendSlice(allocator, &.{ gloas.Attestation.default_value, gloas.Attestation.default_value });
    var variable_limited_root: [32]u8 = undefined;
    var variable_unbounded_root: [32]u8 = undefined;
    try gloas.Attestations.hashTreeRoot(allocator, &variable_value, &variable_limited_root);
    try UnlimitedVariable.hashTreeRoot(allocator, &variable_value, &variable_unbounded_root);
    try std.testing.expectEqualSlices(u8, &variable_unbounded_root, &variable_limited_root);
    const variable_bytes = try allocator.alloc(u8, gloas.Attestations.serializedSize(&variable_value));
    defer allocator.free(variable_bytes);
    try std.testing.expectEqual(UnlimitedVariable.serializedSize(&variable_value), gloas.Attestations.serializedSize(&variable_value));
    _ = gloas.Attestations.serializeIntoBytes(&variable_value, variable_bytes);
    const variable_unbounded_bytes = try allocator.alloc(u8, UnlimitedVariable.serializedSize(&variable_value));
    defer allocator.free(variable_unbounded_bytes);
    _ = UnlimitedVariable.serializeIntoBytes(&variable_value, variable_unbounded_bytes);
    try std.testing.expectEqualSlices(u8, variable_unbounded_bytes, variable_bytes);
    var variable_decoded = gloas.Attestations.default_value;
    defer gloas.Attestations.deinit(allocator, &variable_decoded);
    try gloas.Attestations.deserializeFromBytes(allocator, variable_bytes, &variable_decoded);
    try std.testing.expect(gloas.Attestations.equals(&variable_value, &variable_decoded));
    var variable_decoded_root: [32]u8 = undefined;
    try gloas.Attestations.hashTreeRoot(allocator, &variable_decoded, &variable_decoded_root);
    try std.testing.expectEqualSlices(u8, &variable_unbounded_root, &variable_decoded_root);

    // Byte list: serialized bytes round-trip and roots match.
    var transaction: gloas.Transaction.Type = .empty;
    defer transaction.deinit(allocator);
    try transaction.appendSlice(allocator, &.{ 1, 2, 3 });
    var transaction_limited_root: [32]u8 = undefined;
    var transaction_unbounded_root: [32]u8 = undefined;
    try gloas.Transaction.hashTreeRoot(allocator, &transaction, &transaction_limited_root);
    try UnlimitedTransaction.hashTreeRoot(allocator, &transaction, &transaction_unbounded_root);
    try std.testing.expectEqualSlices(u8, &transaction_unbounded_root, &transaction_limited_root);
    var transaction_bytes: [3]u8 = undefined;
    try std.testing.expectEqual(@as(usize, 3), gloas.Transaction.serializeIntoBytes(&transaction, &transaction_bytes));
    var transaction_decoded = gloas.Transaction.default_value;
    defer gloas.Transaction.deinit(allocator, &transaction_decoded);
    try gloas.Transaction.deserializeFromBytes(allocator, &transaction_bytes, &transaction_decoded);
    try std.testing.expect(gloas.Transaction.equals(&transaction, &transaction_decoded));

    // List of byte lists: Transactions shares its unbounded twin's value type. The list element
    // owns its bytes independently of `transaction`, which keeps its own defer.
    var transactions: gloas.Transactions.Type = .empty;
    defer gloas.Transactions.deinit(allocator, &transactions);
    try transactions.append(allocator, .empty);
    try transactions.items[0].appendSlice(allocator, transaction.items);
    var transactions_limited_root: [32]u8 = undefined;
    var transactions_unbounded_root: [32]u8 = undefined;
    try gloas.Transactions.hashTreeRoot(allocator, &transactions, &transactions_limited_root);
    try UnlimitedTransactions.hashTreeRoot(allocator, &transactions, &transactions_unbounded_root);
    try std.testing.expectEqualSlices(u8, &transactions_unbounded_root, &transactions_limited_root);

    // Bit list: the same serialized bits decode to equal roots.
    var bits = gloas.AggregationBits.default_value;
    defer gloas.AggregationBits.deinit(allocator, &bits);
    try gloas.AggregationBits.deserializeFromBytes(allocator, &.{ 0xff, 3 }, &bits);
    var unbounded_bits = UnlimitedBits.default_value;
    defer UnlimitedBits.deinit(allocator, &unbounded_bits);
    try UnlimitedBits.deserializeFromBytes(allocator, &.{ 0xff, 3 }, &unbounded_bits);
    var bits_limited_root: [32]u8 = undefined;
    var bits_unbounded_root: [32]u8 = undefined;
    try gloas.AggregationBits.hashTreeRoot(allocator, &bits, &bits_limited_root);
    try UnlimitedBits.hashTreeRoot(allocator, &unbounded_bits, &bits_unbounded_root);
    try std.testing.expectEqualSlices(u8, &bits_unbounded_root, &bits_limited_root);
}
