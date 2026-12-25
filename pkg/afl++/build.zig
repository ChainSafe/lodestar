const std = @import("std");

/// Creates a build step that produces an AFL++-instrumented fuzzing
/// executable.
///
/// Returns a `LazyPath` to the resulting fuzzing executable.
pub fn addInstrumentedExe(
    b: *std.Build,
    obj: *std.Build.Step.Compile,
    extra_libs: []const *std.Build.Step.Compile,
) std.Build.LazyPath {
    const pkg = b.dependencyFromBuildZig(
        @This(),
        .{},
    );

    const afl_cc = b.addSystemCommand(&.{
        b.findProgram(.{ .names = &.{"afl-cc"} }) orelse
            @panic("Could not find 'afl-cc', which is required to build"),
        "-O3",
    });
    afl_cc.addArg("-o");
    const fuzz_exe = afl_cc.addOutputFileArg2(obj.name, .{});
    afl_cc.addFileArg2(pkg.path("afl.c"), .{});
    const archive = obj.getEmittedBin();
    // On Linux, link the native archive so AFL++ does not need an LLVM bitcode
    // reader compatible with Zig's. AFL++'s instrumentation pass never sees that
    // code, so Zig must emit the trace-pc-guard callbacks AFL++'s runtime counts.
    // Only the LLVM backend emits them; x86_64 Debug would otherwise use the
    // self-hosted backend and produce an uninstrumented fuzzer.
    // Mach-O keeps the bitcode path, where section placement differs.
    const is_linux = obj.root_module.resolved_target.?.result.os.tag == .linux;
    if (is_linux) {
        obj.use_llvm = true;
        obj.sanitize_coverage_trace_pc_guard = true;
    }
    afl_cc.addFileArg2(if (is_linux) archive else obj.getEmittedLlvmBc(), .{});
    for (extra_libs) |lib| {
        afl_cc.addFileArg2(lib.getEmittedBin(), .{});
    }
    return fuzz_exe;
}

/// Creates a run step that invokes `afl-fuzz` with the given instrumented
/// executable, input corpus directory, and output directory.
///
/// Returns the `Run` step so callers can wire it into a build step.
pub fn addFuzzerRun(
    b: *std.Build,
    exe: std.Build.LazyPath,
    corpus_dir: std.Build.LazyPath,
    output_dir: std.Build.LazyPath,
) *std.Build.Step.Run {
    const run = b.addSystemCommand(&.{
        b.findProgram(.{ .names = &.{"afl-fuzz"} }) orelse
            @panic("Could not find 'afl-fuzz', which is required to run"),
        "-i",
    });
    run.addDirectoryArg2(corpus_dir, .{});
    run.addArgs(&.{"-o"});
    run.addDirectoryArg2(output_dir, .{});
    run.addArgs(&.{"--"});
    run.addFileArg2(exe, .{});
    return run;
}

// Required so `zig build` works although it does nothing.
pub fn build(b: *std.Build) !void {
    _ = b;
}
