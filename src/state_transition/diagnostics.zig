const std = @import("std");

/// Caller-owned for one operation. Details remain valid after failed state and cache objects are released.
pub const Diagnostics = struct {
    detail: ?ErrorDetails = null,

    /// Record values while the failing operation still owns them. Formatting only runs on failure.
    pub fn fail(diag: ?*Diagnostics, comptime err: anytype, comptime fmt: []const u8, args: anytype) @TypeOf(err)!noreturn {
        if (diag) |d| d.record(err, fmt, args);
        return err;
    }

    /// A propagated dependency error gets the innermost operation that can describe it.
    pub fn fallback(diag: ?*Diagnostics, err: anyerror, comptime fmt: []const u8, args: anytype) void {
        if (diag) |d| {
            if (d.detail == null) d.record(err, fmt, args);
        }
    }

    pub const max_message_len = 512;

    fn record(self: *Diagnostics, err: anyerror, comptime fmt: []const u8, args: anytype) void {
        self.detail = .{ .message = undefined };
        const message = &self.detail.?.message;
        var writer = std.Io.Writer.fixed(&message.buffer);
        writer.print("{s} " ++ fmt, .{@errorName(err)} ++ args) catch {
            const prefix_len: usize = @min(writer.end, message.buffer.len - 3);
            @memcpy(message.buffer[prefix_len..][0..3], "...");
            message.len = prefix_len + 3;
            return;
        };
        message.len = writer.end;
    }
};

pub const ErrorDetails = union(enum) {
    message: struct { buffer: [Diagnostics.max_message_len]u8, len: usize },
    withdrawals_root_mismatch: struct {
        expected: [32]u8,
        actual: [32]u8,
    },
    withdrawals_length_mismatch: struct {
        expected: usize,
        actual: usize,
    },

    pub fn format(self: *const ErrorDetails, writer: *std.Io.Writer) std.Io.Writer.Error!void {
        switch (self.*) {
            .message => |*m| try writer.writeAll(m.buffer[0..m.len]),
            .withdrawals_root_mismatch => |*mismatch| try writer.print(
                "WithdrawalsRootMismatch expected=0x{x} actual=0x{x}",
                .{ &mismatch.expected, &mismatch.actual },
            ),
            .withdrawals_length_mismatch => |*mismatch| try writer.print(
                "WithdrawalsLengthMismatch expected={d} actual={d}",
                .{ mismatch.expected, mismatch.actual },
            ),
        }
    }
};

pub fn withdrawalsRootMismatch(
    diagnostics: ?*Diagnostics,
    expected: *const [32]u8,
    actual: *const [32]u8,
) error{WithdrawalsRootMismatch}!noreturn {
    if (diagnostics) |diag| {
        diag.detail = .{ .withdrawals_root_mismatch = .{
            .expected = expected.*,
            .actual = actual.*,
        } };
    }
    return error.WithdrawalsRootMismatch;
}

pub fn withdrawalsLengthMismatch(
    diagnostics: ?*Diagnostics,
    expected: usize,
    actual: usize,
) error{WithdrawalsLengthMismatch}!noreturn {
    if (diagnostics) |diag| {
        diag.detail = .{ .withdrawals_length_mismatch = .{
            .expected = expected,
            .actual = actual,
        } };
    }
    return error.WithdrawalsLengthMismatch;
}

test {
    _ = @import("diagnostics_test.zig");
}
