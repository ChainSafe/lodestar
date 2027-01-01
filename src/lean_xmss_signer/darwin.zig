const std = @import("std");

/// A plain fsync can leave the reservation in the drive's volatile cache.
pub fn fullSync(io: std.Io, file: std.Io.File) !void {
    const max_attempts = 8;
    for (0..max_attempts) |_| {
        const rc = std.c.fcntl(file.handle, std.c.F.FULLFSYNC, @as(c_int, 0));
        switch (try fullSyncResult(std.c.errno(rc))) {
            .done => return,
            .retry => try io.checkCancel(),
        }
    }
    return error.FullSyncFailed;
}

fn fullSyncResult(err: std.c.E) !enum { done, retry } {
    return switch (err) {
        .SUCCESS => .done,
        .INTR => .retry,
        .OPNOTSUPP, .NOTTY, .INVAL => error.FullSyncUnsupported,
        .IO => error.InputOutput,
        .NOSPC => error.NoSpaceLeft,
        .DQUOT => error.DiskQuota,
        .ROFS => error.ReadOnlyFileSystem,
        .ACCES => error.AccessDenied,
        .PERM => error.PermissionDenied,
        else => error.FullSyncFailed,
    };
}

test "F_FULLFSYNC retries interruptions and reports unsupported filesystems separately from I/O errors" {
    const testing = std.testing;
    try testing.expectEqual(.done, try fullSyncResult(.SUCCESS));
    try testing.expectEqual(.retry, try fullSyncResult(.INTR));
    for ([_]std.c.E{ .OPNOTSUPP, .NOTTY, .INVAL }) |err| {
        errdefer std.debug.print("errno {s}\n", .{@tagName(err)});
        try testing.expectError(error.FullSyncUnsupported, fullSyncResult(err));
    }
    try testing.expectError(error.InputOutput, fullSyncResult(.IO));
    try testing.expectError(error.NoSpaceLeft, fullSyncResult(.NOSPC));
    try testing.expectError(error.DiskQuota, fullSyncResult(.DQUOT));
    try testing.expectError(error.FullSyncFailed, fullSyncResult(.BADF));
}
