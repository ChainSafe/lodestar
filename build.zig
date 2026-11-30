const std = @import("std");
const zapi = @import("zapi");
const zbuild = @import("zbuild");

pub fn build(b: *std.Build) !void {
    @setEvalBranchQuota(200_000);
    const manifest = @import("build.zig.zon");
    const result = try zbuild.configureBuild(b, manifest, .{});

    zapi.addAddonIdentity(
        b,
        result.library("bindings").?,
        manifest,
    );

    const spec_test_options = manifest.options_modules.spec_test_options;
    const print_spec_test_version = b.addSystemCommand(&.{
        "echo",
        b.fmt("{s}-generic-{s}-ssz-{s}-{s}", .{
            spec_test_options.spec_test_version.default,
            spec_test_options.ssz_generic_spec_test_version.default,
            spec_test_options.ssz_spec_test_version.default,
            spec_test_options.ssz_spec_test_sha256.default,
        }),
    });
    b.step("spec-test-version", "Print the pinned spec test cache key").dependOn(&print_spec_test_version.step);

    configureEreVerifier(b, result);
    try configureSszCompileFailTests(b, result);
}

/// The SSZ fixtures expect some declarations and paths to be refused at compile time. Each such case
/// is one object that must fail to compile with the message `write_generic_tests.zig` recorded for
/// it, run as part of `test:ssz_generic_spec_tests`.
fn configureSszCompileFailTests(b: *std.Build, result: zbuild.BuildResult) !void {
    const step = &b.top_level_steps.get("test:ssz_generic_spec_tests").?.step;
    const dir = "test/spec/ssz/compile_fail";
    const manifest = b.build_root.handle.readFileAlloc(b.graph.io, dir ++ "/cases.tsv", b.allocator, .limited(1 << 20)) catch |err| switch (err) {
        error.FileNotFound => {
            const fail = b.addFail(dir ++ "/cases.tsv is missing; run `zig build run:write_ssz_generic_spec_tests`");
            step.dependOn(&fail.step);
            return;
        },
        else => return err,
    };
    const ssz = result.module("ssz").?;
    const descriptor_types = b.createModule(.{
        .root_source_file = b.path("test/spec/ssz/descriptor_types.zig"),
        .imports = &.{.{ .name = "ssz", .module = ssz }},
    });
    var lines = std.mem.tokenizeScalar(u8, manifest, '\n');
    while (lines.next()) |line| {
        const tab = std.mem.findScalar(u8, line, '\t') orelse return error.InvalidCompileFailManifest;
        const file = line[0..tab];
        const object = b.addObject(.{
            .name = std.fs.path.stem(file),
            .root_module = b.createModule(.{
                .root_source_file = b.path(b.pathJoin(&.{ dir, file })),
                .target = ssz.resolved_target,
                .optimize = ssz.optimize,
                .imports = &.{
                    .{ .name = "ssz", .module = ssz },
                    .{ .name = "descriptor_types", .module = descriptor_types },
                },
            }),
        });
        object.expect_errors = .{ .contains = line[tab + 1 ..] };
        step.dependOn(&object.step);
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
