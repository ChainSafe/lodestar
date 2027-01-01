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
    configureLeanXmss(b, result);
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

/// Links `rust/lean_xmss`, a Rust crate that wraps eth-xmss-vrf's leanXMSS, into the `xmss` module. A
/// target with no Rust triple here gets the module with `lean_xmss_available = false`, and fails to
/// compile it.
///
/// The archive is built once per machine, not per checkout: it lives in Zig's global cache under
/// a hash of what determines it, and cargo runs only when that archive is missing. Running cargo
/// needs a C linker for the host and rustup, which installs the toolchain `rust-toolchain.toml` pins.
fn configureLeanXmss(b: *std.Build, result: zbuild.BuildResult) void {
    const module = result.module("xmss").?;
    const target = module.resolved_target.?;
    const triple = leanXmssRustTriple(target.result);
    // Named for the crate: an options file identical to another package's in one compilation
    // is one file rooting two modules, which Zig rejects.
    const options = b.addOptions();
    options.addOption(bool, "lean_xmss_available", triple != null);
    module.addOptions("xmss_options", options);
    const rust_triple = triple orelse return;

    // The crate asserts eth-xmss-vrf's sizes against these, which `src/xmss` passes buffers of.
    const constants = @import("src/constants/root.zig");
    const env = [_][]const u8{
        b.fmt("LODESTAR_XMSS_PUBKEY_SIZE={d}", .{constants.XMSS_PUBKEY_SIZE}),
        b.fmt("LODESTAR_XMSS_MESSAGE_SIZE={d}", .{constants.XMSS_MESSAGE_SIZE}),
        b.fmt("LODESTAR_XMSS_SIGNATURE_SIZE={d}", .{constants.XMSS_SIGNATURE_SIZE}),
    };
    const crate = "rust/lean_xmss";
    const key = leanXmssArchiveKey(b, crate, rust_triple, &env) catch |err|
        std.debug.panic("cannot read {s}: {t}", .{ crate, err });

    module.link_libc = true;
    // Rust's unwinder, which macOS has in libSystem.
    if (target.result.os.tag == .linux) module.linkSystemLibrary("unwind", .{});

    const build_archive = b.addExecutable(.{
        .name = "build_lean_xmss_archive",
        .root_module = b.createModule(.{
            .root_source_file = b.path("scripts/build_lean_xmss_archive.zig"),
            .target = b.graph.host,
            .optimize = .Debug,
        }),
    });
    const run = b.addRunArtifact(build_archive);
    run.addDirectoryArg(b.graph.path(.global_cache, "lodestar-lean-xmss"));
    run.addArg(&key);
    run.addDirectoryArg(b.path(crate));
    run.addArg(rust_triple);
    module.addObjectFile(run.addOutputFileArg("liblodestar_lean_xmss.a"));
    run.addArgs(&env);
}

/// A hash of everything that determines the archive: the crate's files, which pin eth-xmss-vrf and the
/// Rust toolchain, the target and cargo's environment. A file added to the crate is added here.
fn leanXmssArchiveKey(b: *std.Build, crate: []const u8, rust_triple: []const u8, env: []const []const u8) ![32]u8 {
    var hasher = std.crypto.hash.sha2.Sha256.init(.{});
    for ([_][]const u8{ "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "src/lib.rs" }) |name| {
        const path = b.pathJoin(&.{ crate, name });
        b.dependOnFileContents(b.path(path));
        const contents = try b.root.root_dir.handle.readFileAlloc(b.graph.io, b.pathJoin(&.{ b.root.sub_path, path }), b.allocator, .unlimited);
        hasher.update(std.mem.asBytes(&@as(u64, contents.len)));
        hasher.update(contents);
    }
    hasher.update(rust_triple);
    for (env) |pair| {
        hasher.update(&.{0});
        hasher.update(pair);
    }
    var digest: [32]u8 = undefined;
    hasher.final(&digest);
    return std.fmt.bytesToHex(digest[0..16], .lower);
}

fn leanXmssRustTriple(target: std.Target) ?[]const u8 {
    return switch (target.os.tag) {
        .linux => switch (target.cpu.arch) {
            .x86_64 => switch (target.abi) {
                .gnu => "x86_64-unknown-linux-gnu",
                .musl => "x86_64-unknown-linux-musl",
                else => null,
            },
            .aarch64 => switch (target.abi) {
                .gnu => "aarch64-unknown-linux-gnu",
                .musl => "aarch64-unknown-linux-musl",
                else => null,
            },
            else => null,
        },
        .macos => switch (target.cpu.arch) {
            .x86_64 => "x86_64-apple-darwin",
            .aarch64 => "aarch64-apple-darwin",
            else => null,
        },
        else => null,
    };
}
