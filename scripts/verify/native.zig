const std = @import("std");
const options = @import("build_options");
const p = @import("proof");
const properties = @import("suite").properties;

pub fn main(init: std.process.Init) !void {
    const args = try init.minimal.args.toSlice(init.arena.allocator());
    if (args.len == 1) {
        std.debug.print("{f}\n", .{std.json.fmt(.{
            .preset = options.preset,
            .zero_hash_max_depth = options.zero_hash_max_depth,
            .expensive_safety_checks = options.expensive_safety_checks,
        }, .{ .emit_null_optional_fields = false })});
    }
    inline for (properties) |prop| {
        if (args.len == 1) {
            std.debug.print("{f}\n", .{std.json.fmt(prop.info, .{})});
        } else if (std.mem.eql(u8, args[1], prop.info.name)) {
            p.inputs = args[2..];
            const result = prop.run();
            if (p.inputs.len > 0) return error.UnusedInputs;
            std.debug.print("reached:{s}\n", .{if (@TypeOf(result) == void) "done" else @tagName(result)});
            return;
        }
    }
    if (args.len > 1) return error.UnknownProperty;
}

pub const panic = std.debug.FullPanic(trap);

fn trap(message: []const u8, _: ?usize) noreturn {
    if (p.inputs.len != 0) std.process.exit(2);
    std.debug.print("trap:{s}\n", .{message});
    std.process.exit(3);
}
