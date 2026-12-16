const std = @import("std");

/// Builds `rust/lean_xmss` with cargo and copies its archive to the output path. The archive is
/// built once per machine, not per checkout: it is kept in the shared directory under its key,
/// and cargo runs only when that archive is missing.
///
/// Arguments: the shared directory, the archive's key, the crate, the Rust target triple, the
/// output path, then `NAME=VALUE` pairs for cargo's environment.
pub fn main(init: std.process.Init) !void {
    const arena = init.arena.allocator();
    const io = init.io;
    const args = try init.minimal.args.toSlice(arena);
    if (args.len < 6) return error.InvalidArguments;
    const path = std.Io.Dir.path;
    // Absolute, as cargo runs in another directory: the global cache's path may be relative.
    const cwd_path = try std.process.currentPathAlloc(io, arena);
    const shared = try path.resolve(arena, &.{ cwd_path, args[1] });
    const crate = args[3];
    const rust_triple = args[4];
    const archive_name = "liblodestar_lean_xmss.a";
    const archive = try path.join(arena, &.{ shared, args[2], archive_name });
    const cwd: std.Io.Dir = .cwd();

    if (cwd.access(io, archive, .{})) {} else |_| {
        // Cargo writes every build for a target to one path in the shared target directory, so
        // without this lock a second build of other sources could replace the archive before
        // the first is copied out. Cargo's own lock ends with cargo.
        var dir = try cwd.createDirPathOpen(io, shared, .{});
        defer dir.close(io);
        const lock = try dir.createFile(io, "lock", .{ .truncate = false, .lock = .exclusive });
        defer lock.close(io);

        const target_dir = try path.join(arena, &.{ shared, "target" });
        _ = init.environ_map.swapRemove("RUSTUP_TOOLCHAIN");
        _ = init.environ_map.swapRemove("RUSTFLAGS");
        for (args[6..]) |pair| {
            const eq = std.mem.indexOfScalar(u8, pair, '=') orelse return error.InvalidArguments;
            try init.environ_map.put(pair[0..eq], pair[eq + 1 ..]);
        }
        // Cargo reports its progress on stderr, which the build would show as a failure.
        const cargo = try std.process.run(arena, io, .{
            .argv = &.{ "cargo", "build", "--release", "--locked", "--target", rust_triple, "--target-dir", target_dir },
            // rustup reads `rust-toolchain.toml`, which is part of the key, from the working directory.
            .cwd = .{ .path = crate },
            .environ_map = init.environ_map,
        });
        if (!cargo.term.success()) std.process.fatal("cargo failed:\n{s}", .{cargo.stderr});

        // The copy is atomic, so a build that does not take the lock never links half of one.
        const built = try path.join(arena, &.{ target_dir, rust_triple, "release", archive_name });
        try cwd.copyFile(built, cwd, archive, io, .{ .make_path = true });
    }
    try cwd.copyFile(archive, cwd, args[5], io, .{});
}
