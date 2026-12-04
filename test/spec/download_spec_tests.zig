const std = @import("std");
const spec_test_options = @import("spec_test_options");
const fixture_archive = @import("fixture_archive.zig");

const out_dir = spec_test_options.spec_test_out_dir;
const consensus_version = spec_test_options.version.consensus;
const consensus_releases = spec_test_options.url.consensus ++ "/releases/download/";

/// Written by the nightly downloader to point the TypeScript spec tests at an unreleased
/// consensus-specs run. Downloading the pinned release puts them back on the pin. It lives in
/// the checkout, not in `out_dir`, so checkouts sharing `out_dir` choose independently.
const nightly_marker = "test/spec/nightly.txt";

pub fn main(init: std.process.Init) !void {
    const allocator = std.heap.smp_allocator;
    const io = init.io;

    const args = try init.minimal.args.toSlice(init.arena.allocator());
    if (args.len > 1) {
        if (args.len != 2 or !std.mem.eql(u8, args[1], "comptests")) return error.UnknownSpecTestArchive;
        return @import("download_comptests.zig").main(init);
    }

    const out_dir_lock = try fixture_archive.lock(io, out_dir);
    defer out_dir_lock.close(io);

    inline for (.{ "general", "minimal", "mainnet" }) |name| {
        try fixture_archive.fetch(
            allocator,
            io,
            consensus_releases ++ consensus_version ++ "/" ++ name ++ ".tar.gz",
            @field(spec_test_options.sha256, name),
            out_dir ++ "/" ++ consensus_version ++ "/" ++ name,
        );
    }
    // Current releases no longer ship the YAML ssz_generic cases.
    try fixture_archive.fetch(
        allocator,
        io,
        consensus_releases ++ spec_test_options.version.ssz_generic ++ "/general.tar.gz",
        spec_test_options.sha256.ssz_generic,
        out_dir ++ "/" ++ spec_test_options.version.ssz_generic ++ "/general",
    );
    try fixture_archive.fetch(
        allocator,
        io,
        spec_test_options.url.bls ++ "/releases/download/" ++ spec_test_options.version.bls ++ "/bls_tests_yaml.tar.gz",
        spec_test_options.sha256.bls,
        out_dir ++ "/bls/" ++ spec_test_options.version.bls,
    );
    try fixture_archive.fetch(
        allocator,
        io,
        spec_test_options.url.interchange ++ "/archive/refs/tags/" ++ spec_test_options.version.interchange ++ ".tar.gz",
        spec_test_options.sha256.interchange,
        out_dir ++ "/interchange/" ++ spec_test_options.version.interchange,
    );
    try @import("download_ssz_spec_tests.zig").download(allocator, io);

    std.Io.Dir.cwd().deleteFile(io, nightly_marker) catch |err| switch (err) {
        error.FileNotFound => {},
        else => return err,
    };
}
