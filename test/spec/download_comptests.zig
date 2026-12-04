const std = @import("std");
const spec_test_options = @import("spec_test_options");
const fixture_archive = @import("fixture_archive.zig");

pub fn main(init: std.process.Init) !void {
    const out_dir_lock = try fixture_archive.lock(init.io, spec_test_options.spec_test_out_dir);
    defer out_dir_lock.close(init.io);

    try fixture_archive.fetch(
        std.heap.smp_allocator,
        init.io,
        spec_test_options.url.consensus ++ "/releases/download/" ++ spec_test_options.version.consensus ++ "/comptests.tar.gz",
        spec_test_options.sha256.comptests,
        spec_test_options.spec_test_out_dir ++ "/" ++ spec_test_options.version.consensus ++ "/comptests",
    );
}
