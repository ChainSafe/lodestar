const std = @import("std");
const builtin = @import("builtin");

/// OSS-Fuzz builds the harnesses through Zig's C backend and groups crashes by
/// the top frames of the sanitizer report. The default handler puts the same
/// abort frames on top of every panic, so those builds trap at the failed check
/// instead, leaving the failing function right below the check name.
pub const panic = if (builtin.object_format == .c)
    std.debug.no_panic
else
    std.debug.FullPanic(std.debug.defaultPanic);
