const std = @import("std");
const zapi = @import("zapi");
const zbuild = @import("zbuild");

pub fn build(b: *std.Build) !void {
    @setEvalBranchQuota(200_000);
    const manifest = @import("build.zig.zon");
    try shareTestData(b);
    const result = try zbuild.configureBuild(b, manifest, .{});
    // binding.zig checks its quiche_send_info against the C compiler's layout for the target.
    const network = result.module("network").?;
    const send_info_layout = b.addTranslateC(.{
        .root_source_file = b.path("src/network/quic/send_info_layout.h"),
        .target = network.resolved_target.?,
        .optimize = network.optimize.?,
    });
    send_info_layout.addIncludePath(result.dependency("quiche_zig").?.builder.dependency("quiche", .{}).path("include"));
    network.addImport("quiche_send_info_layout", send_info_layout.createModule());

    zapi.addAddonIdentity(
        b,
        result.library("bindings").?,
        manifest,
    );

    const spec_test_options = manifest.options_modules.spec_test_options;
    var archive_digests: std.crypto.hash.sha2.Sha256 = .init(.{});
    inline for (@typeInfo(@TypeOf(spec_test_options)).@"struct".field_names) |name| {
        if (comptime std.mem.endsWith(u8, name, "_sha256")) {
            archive_digests.update(@field(spec_test_options, name).default);
        }
    }
    const print_spec_test_version = b.addSystemCommand(&.{
        "echo",
        b.fmt("{s}-generic-{s}-ssz-{s}-bls-{s}-interchange-{s}-{s}", .{
            spec_test_options.spec_test_version.default,
            spec_test_options.ssz_generic_spec_test_version.default,
            spec_test_options.ssz_spec_test_version.default,
            spec_test_options.bls_spec_test_version.default,
            spec_test_options.interchange_spec_test_version.default,
            &std.fmt.bytesToHex(archive_digests.finalResult(), .lower),
        }),
    });
    b.step("spec-test-version", "Print the pinned spec test cache key").dependOn(&print_spec_test_version.step);

    configureEreVerifier(b, result);
}

/// `LODESTAR_TEST_DATA_DIR` moves the downloaded spec tests and era files out of the checkout so
/// several checkouts share one copy. An explicit `-D` flag wins. The TypeScript tests read the
/// same variable in `packages/spec-test-util/src/fixtures.ts`.
fn shareTestData(b: *std.Build) !void {
    // The configuration cache does not track the environment.
    b.graph.poisonCache();
    const dir = b.graph.environ_map.get("LODESTAR_TEST_DATA_DIR") orelse return;
    if (dir.len == 0) return;
    const out_dirs = [_][2][]const u8{
        .{ "spec_test_options.spec_test_out_dir", "spec_tests" },
        .{ "download_era_options.era_out_dir", "era" },
    };
    for (out_dirs) |out_dir| {
        if (b.user_input_options.contains(out_dir[0])) continue;
        _ = try b.addUserInputOption(out_dir[0], b.pathResolve(&.{ b.root.root_dir.path orelse ".", b.root.sub_path, dir, out_dir[1] }));
    }
}

/// HACK:
/// Manually make ere.zig link `libere_verifier_c` into the `ere_verifier` module. A Zig
/// linker bug makes us have to workaround this way:
///
/// - Mach-O: Zig's stab parser assumes every function stab group is exactly
///   BNSYM, FUN, FUN, ENSYM and aborts on the `N_SOL` entries in ere's merged
///   object. With stabs stripped it links, but it detects TLV initialisers by
///   the `$tlv$init` symbol name, and dyld rejects the output as a malformed
///   thread-local.
///   Workaround: We convert the archive into `libere_verifier_c.dylib`
///   with Apple's `ld` and install it next to `bindings.node`,
///   where its `@loader_path` rpath finds it at runtime.
///
///   Sources:
///   https://codeberg.org/ziglang/zig/src/commit/7647adab80dd088f4de3610fd245915a912eb6ad/src/link/MachO/Object.zig#L1001-L1019
///   https://codeberg.org/ziglang/zig/src/commit/7647adab80dd088f4de3610fd245915a912eb6ad/src/link/MachO/Symbol.zig#L46
fn configureEreVerifier(b: *std.Build, result: zbuild.BuildResult) void {
    const package = result.dependency("ere").?;
    if (package.builder.named_lazy_paths.get("libere_verifier_c.dylib")) |dylib| {
        const install = b.addInstallLibFile(dylib, "libere_verifier_c.dylib");
        b.top_level_steps.get("build-lib:bindings").?.step.dependOn(&install.step);
    }
}
