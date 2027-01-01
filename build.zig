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
    configureKeccak(b, result);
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

/// One module per row, named `keccak[_<feature>]_x<width>`: a copy of `src/keccak/sponge.zig`
/// and `src/keccak/permute.zig` that hashes `width` inputs at a time, compiled for the build's
/// target CPU plus the row's features. A target gets the rows for its architecture and the rows
/// that name none. `src/keccak/engines.zig` groups rows into engines and checks at run time
/// which engines the CPU supports.
const keccak_rows = [_]struct {
    arch: ?std.Target.Cpu.Arch = null,
    features: []const []const u8 = &.{},
    width: usize,
}{
    .{ .width = 1 },
    // Test only: no engine uses these. They let the tests cover every width on any CPU.
    .{ .width = 2 },
    .{ .width = 4 },
    .{ .width = 8 },
    .{ .arch = .x86_64, .features = &.{ "bmi", "bmi2" }, .width = 1 },
    .{ .arch = .x86_64, .features = &.{"avx2"}, .width = 4 },
    .{ .arch = .x86_64, .features = &.{"avx512vl"}, .width = 2 },
    .{ .arch = .x86_64, .features = &.{"avx512vl"}, .width = 4 },
    .{ .arch = .x86_64, .features = &.{"avx512f"}, .width = 8 },
    .{ .arch = .aarch64, .features = &.{"sha3"}, .width = 2 },
};

fn configureKeccak(b: *std.Build, result: zbuild.BuildResult) void {
    const keccak = result.module("keccak").?;
    const target = keccak.resolved_target.?;
    // A source file can belong to only one module, so each row gets its own copies and its own
    // options file.
    const copies = b.addWriteFiles();
    for (keccak_rows) |row| {
        const arch = target.result.cpu.arch;
        if (row.arch) |row_arch| {
            if (row_arch != arch) continue;
        }
        var query = target.query;
        var name: []const u8 = "keccak";
        for (row.features) |feature_name| {
            const feature = for (arch.allFeaturesList()) |feature| {
                if (std.mem.eql(u8, feature.name, feature_name)) break feature;
            } else std.debug.panic("{t} has no CPU feature {s}", .{ arch, feature_name });
            query.cpu_features_add.addFeature(feature.index);
            name = b.fmt("{s}_{s}", .{ name, feature_name });
        }
        name = b.fmt("{s}_x{d}", .{ name, row.width });
        _ = copies.addCopyFile(b.path("src/keccak/permute.zig"), b.fmt("{s}/permute.zig", .{name}));
        const module = b.createModule(.{
            .root_source_file = copies.addCopyFile(
                b.path("src/keccak/sponge.zig"),
                b.fmt("{s}/sponge.zig", .{name}),
            ),
            .target = b.resolveTargetQuery(query),
            .optimize = keccak.optimize,
        });
        module.addAnonymousImport("options", .{ .root_source_file = copies.add(
            b.fmt("{s}/options.zig", .{name}),
            b.fmt("pub const width = {d};\n", .{row.width}),
        ) });
        keccak.addImport(name, module);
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
