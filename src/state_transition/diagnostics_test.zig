const std = @import("std");
const Diagnostics = @import("diagnostics.zig").Diagnostics;
const withdrawalsRootMismatch = @import("diagnostics.zig").withdrawalsRootMismatch;
const withdrawalsLengthMismatch = @import("diagnostics.zig").withdrawalsLengthMismatch;

test "diagnostics should preserve the error and own its details" {
    var expected = @as([32]u8, @splat(0xab));
    var actual = @as([32]u8, @splat(0xcd));
    var diagnostics: Diagnostics = .{};
    try std.testing.expectError(
        error.WithdrawalsRootMismatch,
        withdrawalsRootMismatch(&diagnostics, &expected, &actual),
    );
    try std.testing.expectError(
        error.WithdrawalsRootMismatch,
        withdrawalsRootMismatch(null, &expected, &actual),
    );
    @memset(&expected, 0);
    @memset(&actual, 0);

    var output: [192]u8 = undefined;
    try std.testing.expectEqualStrings(
        "WithdrawalsRootMismatch expected=0x" ++
            ("abababababababababababababababababababababababababababababababab") ++
            " actual=0x" ++
            ("cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd"),
        try std.mem.print(&output, "{f}", .{&diagnostics.detail.?}),
    );
}

test "diagnostics should record withdrawal length mismatch" {
    var diagnostics: Diagnostics = .{};
    try std.testing.expectError(
        error.WithdrawalsLengthMismatch,
        withdrawalsLengthMismatch(&diagnostics, 2, 1),
    );

    const mismatch = &diagnostics.detail.?.withdrawals_length_mismatch;
    try std.testing.expectEqual(@as(usize, 2), mismatch.expected);
    try std.testing.expectEqual(@as(usize, 1), mismatch.actual);

    var output: [64]u8 = undefined;
    try std.testing.expectEqualStrings(
        "WithdrawalsLengthMismatch expected=2 actual=1",
        try std.mem.print(&output, "{f}", .{&diagnostics.detail.?}),
    );
    try std.testing.expectError(
        error.WithdrawalsLengthMismatch,
        withdrawalsLengthMismatch(null, 2, 1),
    );
}

test "fallback keeps the innermost operation and never needs an allocator" {
    var diag: Diagnostics = .{};
    Diagnostics.fallback(&diag, "operation=shuffling epoch={d}", .{9});
    Diagnostics.fallback(&diag, "operation=processSlots", .{});
    var buf: [Diagnostics.max_message_len]u8 = undefined;
    var writer = std.Io.Writer.fixed(&buf);
    try diag.write(error.OutOfMemory, &writer);
    try std.testing.expectEqualStrings("OutOfMemory operation=shuffling epoch=9", writer.buffered());

    try std.testing.expectError(error.BadIndex, Diagnostics.fail(null, error.BadIndex, "index={d}", .{5}));
    try std.testing.expectError(error.BadIndex, Diagnostics.fail(&diag, error.BadIndex, "index={d}", .{5}));
    try std.testing.expectEqualStrings("BadIndex index=5", try std.fmt.bufPrint(&buf, "{f}", .{&diag.detail.?}));
}

test "oversized diagnostics preserve the error and a bounded prefix" {
    var diag: Diagnostics = .{};
    const long: [2 * Diagnostics.max_message_len]u8 = @splat('x');
    try std.testing.expectError(error.InvalidData, Diagnostics.fail(&diag, error.InvalidData, "input={s}", .{&long}));
    var buf: [Diagnostics.max_message_len]u8 = undefined;
    const text = try std.fmt.bufPrint(&buf, "{f}", .{&diag.detail.?});
    try std.testing.expect(std.mem.startsWith(u8, text, "InvalidData input="));
    try std.testing.expect(std.mem.endsWith(u8, text, "..."));
}
