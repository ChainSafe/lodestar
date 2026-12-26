const std = @import("std");
const builtin = @import("builtin");
const properties = @import("suite").properties;

pub const panic = std.debug.no_panic;

comptime {
    std.debug.assert(builtin.optimize == .safe and @bitSizeOf(usize) == 32);
    for (properties) |prop| prop.exportWasm();
}
