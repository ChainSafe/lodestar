const std = @import("std");
const zapi = @import("zapi");
const zbuild = @import("zbuild");

pub fn build(b: *std.Build) !void {
    @setEvalBranchQuota(200_000);
    const manifest = @import("build.zig.zon");
    try shareTestData(b);
    const result = try zbuild.configureBuild(b, manifest, .{});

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
    configureVerification(b, result, "verify", "Check Zig invariants with Owi (-- --list, --filter=NAME or --replay=FILE)");
    configureVerification(b, result, "verify:extended", "Include slower Zig verification checks");
    configureVerification(b, result, "verify:test", "Test the Zig verification workflow");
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

fn configureVerification(b: *std.Build, result: zbuild.BuildResult, comptime step: []const u8, description: []const u8) void {
    const suite_path = if (std.mem.eql(u8, step, "verify:test")) "scripts/verify/test/fixtures.zig" else "test/verify/root.zig";
    const options = b.addOptions();
    options.addOption(bool, "extended", std.mem.eql(u8, step, "verify:extended"));

    const run = b.addSystemCommand(&.{"node"});
    run.addFileArg(b.path("scripts/verify/run.mjs"));
    run.addArgs(&.{ step, @import("builtin").zig_version_string });
    inline for (.{ true, false }) |wasm| {
        const root = b.createModule(.{
            .root_source_file = b.path(if (wasm) "scripts/verify/wasm.zig" else "scripts/verify/native.zig"),
            .target = if (wasm) b.resolveTargetQuery(.{ .cpu_arch = .wasm32, .os_tag = .freestanding }) else b.graph.host,
            .optimize = if (wasm) .safe else .debug,
            .strip = wasm,
        });
        const proof = b.createModule(.{ .root_source_file = b.path("scripts/verify/proof.zig") });
        const suite = b.createModule(.{ .root_source_file = b.path(suite_path) });
        root.addImport("proof", proof);
        root.addImport("suite", suite);
        root.addImport("build_options", result.optionsModule("build_options").?);
        suite.addImport("proof", proof);
        suite.addOptions("suite_options", options);
        // Reuse Lodestar's module roots and import edges with the verifier's target
        // and safety mode. Lazy analysis stops at unused native dependencies.
        const names = std.meta.fieldNames(@TypeOf(@import("build.zig.zon").modules));
        suite.addImport("build_options", result.optionsModule("build_options").?);
        for (names) |name| {
            const source = if (std.mem.eql(u8, name, "state_transition"))
                b.path("src/state_transition/verify_root.zig")
            else
                result.module(name).?.root_source_file;
            suite.addImport(name, b.createModule(.{ .root_source_file = source }));
        }
        for (names) |name| {
            const module = suite.import_table.get(name).?;
            for (result.module(name).?.import_table.keys()) |dep| {
                if (suite.import_table.get(dep)) |import| module.addImport(dep, import);
            }
        }
        const exe = b.addExecutable(.{ .name = if (wasm) "properties" else "replay", .root_module = root });
        if (wasm) {
            exe.entry = .disabled;
            exe.rdynamic = true;
        }
        run.addArtifactArg(exe);
    }
    run.addPassthruArgs();
    b.step(step, description).dependOn(&run.step);
}
