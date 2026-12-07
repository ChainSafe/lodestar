const std = @import("std");
const spec_test_options = @import("spec_test_options");
const fixture_archive = @import("fixture_archive.zig");

const out_dir = spec_test_options.spec_test_out_dir;
const consensus_version = spec_test_options.spec_test_version;
const consensus_releases = spec_test_options.spec_test_url ++ "/releases/download/";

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
            @field(spec_test_options, "spec_test_" ++ name ++ "_sha256"),
            out_dir ++ "/" ++ consensus_version ++ "/" ++ name,
        );
    }
    // Current releases no longer ship the YAML ssz_generic cases.
    try fixture_archive.fetch(
        allocator,
        io,
        consensus_releases ++ spec_test_options.ssz_generic_spec_test_version ++ "/general.tar.gz",
        spec_test_options.ssz_generic_spec_test_sha256,
        out_dir ++ "/" ++ spec_test_options.ssz_generic_spec_test_version ++ "/general",
    );
    try fixture_archive.fetch(
        allocator,
        io,
        spec_test_options.bls_spec_test_url ++ "/releases/download/" ++ spec_test_options.bls_spec_test_version ++ "/bls_tests_yaml.tar.gz",
        spec_test_options.bls_spec_test_sha256,
        out_dir ++ "/bls/" ++ spec_test_options.bls_spec_test_version,
    );
    try fixture_archive.fetch(
        allocator,
        io,
        spec_test_options.interchange_spec_test_url ++ "/archive/refs/tags/" ++ spec_test_options.interchange_spec_test_version ++ ".tar.gz",
        spec_test_options.interchange_spec_test_sha256,
        out_dir ++ "/interchange/" ++ spec_test_options.interchange_spec_test_version,
    );
    try @import("download_ssz_spec_tests.zig").download(allocator, io);

    std.Io.Dir.cwd().deleteFile(io, nightly_marker) catch |err| switch (err) {
        error.FileNotFound => {},
        else => return err,
    };
}
