const std = @import("std");
const afl = @import("afl");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});
    const libraries_only = b.option(
        bool,
        "harness-libs-only",
        "Install the native test libraries and their dependencies without an AFL++ driver",
    ) orelse false;

    const lodestar_z = b.dependency("lodestar_z", .{
        .target = target,
        .optimize = optimize,
        .@"build_options.expensive_safety_checks" = true,
    });

    const dep_blst = b.dependency("blst", .{
        .optimize = optimize,
        .target = target,
    });

    const dep_snappy = b.dependency("snappy", .{
        .target = target,
        .optimize = optimize,
    });

    const dep_hashtree = b.dependency("hashtree", .{
        .target = target,
        .optimize = optimize,
    });

    if (libraries_only) {
        b.installArtifact(dep_blst.artifact("blst"));
        b.installArtifact(dep_hashtree.artifact("hashtree"));
    }

    // Tool: extract corpus seeds from spec test vectors
    {
        const extract_mod = b.createModule(.{
            .root_source_file = b.path(
                "tools/extract_spec_corpus.zig",
            ),
            .target = target,
            .optimize = optimize,
        });
        extract_mod.addImport(
            "snappy",
            dep_snappy.module("snappy"),
        );
        const extract_exe = b.addExecutable(.{
            .name = "extract_spec_corpus",
            .root_module = extract_mod,
        });
        const run_extract = b.addRunArtifact(extract_exe);
        run_extract.setCwd(b.path("."));
        const extract_step = b.step(
            "extract-corpus",
            "Extract spec test vectors as corpus seeds",
        );
        extract_step.dependOn(&run_extract.step);
    }

    const Fuzzer = struct {
        name: []const u8,
        extra_libs: []const *std.Build.Step.Compile = &.{},
        /// Links the leanXMSS verifier proven in ethereum/eth-xmss-vrf, which exists
        /// for Linux on x86_64 and aarch64 only. The target is skipped elsewhere.
        proven_xmss_verifier: bool = false,

        /// Returns the corpus directory path for this fuzzer.
        /// Change the suffix to switch between -cmin and -initial.
        fn corpus(self: @This(), bb: *std.Build) []const u8 {
            return bb.fmt("corpus/{s}-cmin", .{self.name});
        }

        fn source(self: @This(), bb: *std.Build) []const u8 {
            return bb.fmt("src/fuzz_{s}.zig", .{self.name});
        }
    };

    const fuzzers = &[_]Fuzzer{
        .{ .name = "ssz_basic" },
        .{ .name = "ssz_bitlist" },
        .{ .name = "ssz_bitvector" },
        .{ .name = "ssz_bytelist" },
        .{ .name = "ssz_containers" },
        .{ .name = "ssz_signed_block", .extra_libs = &.{dep_hashtree.artifact("hashtree")} },
        .{ .name = "ssz_lists" },
        .{ .name = "ssz_chunked_leaf_set", .extra_libs = &.{dep_hashtree.artifact("hashtree")} },
        .{ .name = "ssz_nested_opaque_proof", .extra_libs = &.{dep_hashtree.artifact("hashtree")} },
        .{ .name = "ssz_opaque_roundtrip", .extra_libs = &.{dep_hashtree.artifact("hashtree")} },
        .{ .name = "bls_public_key", .extra_libs = &.{dep_blst.artifact("blst")} },
        .{ .name = "bls_signature", .extra_libs = &.{dep_blst.artifact("blst")} },
        .{ .name = "bls_aggregate_pk", .extra_libs = &.{dep_blst.artifact("blst")} },
        .{ .name = "bls_aggregate_sig", .extra_libs = &.{dep_blst.artifact("blst")} },
        .{ .name = "xmss_verify", .proven_xmss_verifier = true },
    };

    for (fuzzers) |fuzzer| {
        const cpu_arch = target.result.cpu.arch;
        if (fuzzer.proven_xmss_verifier) {
            if (target.result.os.tag != .linux or (cpu_arch != .x86_64 and cpu_arch != .aarch64)) continue;
        }
        const lib_mod = b.createModule(.{
            .root_source_file = b.path(fuzzer.source(b)),
            .target = target,
            .optimize = optimize,
        });
        lib_mod.addImport("ssz", lodestar_z.module("ssz"));
        lib_mod.addImport("bls", lodestar_z.module("bls"));
        lib_mod.addImport(
            "consensus_types",
            lodestar_z.module("consensus_types"),
        );
        lib_mod.addImport("preset", lodestar_z.module("preset"));
        lib_mod.addImport("constants", lodestar_z.module("constants"));
        lib_mod.addImport(
            "persistent_merkle_tree",
            lodestar_z.module("persistent_merkle_tree"),
        );
        lib_mod.addImport("lean_xmss", lodestar_z.module("lean_xmss"));
        if (fuzzer.proven_xmss_verifier) {
            const proven = b.lazyDependency("eth_xmss_vrf", .{}) orelse continue;
            lib_mod.addIncludePath(proven.path("formal/verified_asm"));
            lib_mod.addCSourceFile(.{
                .file = b.path("src/xmss_proven_verifier.S"),
                // On x86_64 the linker must not rewrite the proven calls through the GOT.
                .flags = if (cpu_arch == .x86_64) &.{"-Wa,-mrelax-relocations=no"} else &.{},
            });

            // The pool is the same for every target, so it is made once, on the build machine.
            const host_lodestar_z = b.dependency("lodestar_z", .{ .target = b.graph.host, .optimize = .ReleaseFast });
            const pool_layout = b.createModule(.{ .root_source_file = b.path("src/xmss_pool.zig") });
            const write_pool_mod = b.createModule(.{
                .root_source_file = b.path("tools/write_xmss_pool.zig"),
                .target = b.graph.host,
                .optimize = .ReleaseFast,
            });
            write_pool_mod.addImport("xmss_pool", pool_layout);
            write_pool_mod.addImport("lean_xmss", host_lodestar_z.module("lean_xmss"));
            for ([_][]const u8{ "known_answer.hex", "pq_orbit.hex", "wrong_root.hex", "wrong_sum.hex" }) |name| {
                write_pool_mod.addAnonymousImport(name, .{
                    .root_source_file = lodestar_z.path(b.fmt("src/lean_xmss/testdata/{s}", .{name})),
                });
            }
            const write_pool = b.addRunArtifact(b.addExecutable(.{
                .name = "write_xmss_pool",
                .root_module = write_pool_mod,
            }));
            lib_mod.addImport("xmss_pool", pool_layout);
            lib_mod.addAnonymousImport("xmss_pool.bin", .{
                .root_source_file = write_pool.addOutputFileArg("xmss_pool.bin"),
            });
        }

        const lib = b.addLibrary(.{
            .name = fuzzer.name,
            .root_module = lib_mod,
        });
        lib.root_module.stack_check = false;
        if (libraries_only) {
            b.installArtifact(lib);
            continue;
        }
        lib.root_module.fuzz = true;

        const exe = afl.addInstrumentedExe(b, lib, fuzzer.extra_libs);
        const run_step = b.step(
            b.fmt("run-{s}", .{fuzzer.name}),
            b.fmt("Run {s} with afl-fuzz", .{fuzzer.name}),
        );

        const mkdir = b.addSystemCommand(&.{
            "mkdir", "-p",
        });
        mkdir.addDirectoryArg2(
            b.path(b.fmt("afl-out/{s}", .{fuzzer.name})),
            .{},
        );
        const run = afl.addFuzzerRun(
            b,
            exe,
            b.path(fuzzer.corpus(b)),
            b.path(b.fmt("afl-out/{s}", .{fuzzer.name})),
        );
        run.step.dependOn(&mkdir.step);
        run_step.dependOn(&run.step);

        const install = b.addInstallBinFile(
            exe,
            b.fmt("fuzz-{s}", .{fuzzer.name}),
        );
        b.getInstallStep().dependOn(&install.step);
    }
}
