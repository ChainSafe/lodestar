//! Keccak-256 and SHAKE256 for individual inputs and batches of equal-length inputs.

const std = @import("std");
const assert = std.debug.assert;
const engines = @import("engines.zig");

/// An engine determines how inputs are hashed in parallel.
/// Its tags depend on the target architecture.
pub const Engine = engines.Engine;

/// Returns the engine selected on the current CPU.
pub const preferredEngine = engines.preferredEngine;

/// Writes the first `out_len` bytes of Keccak-256 of `input` to `output`.
/// The input and output buffers must not overlap.
pub fn keccak256(
    comptime in_len: usize,
    input: *const [in_len]u8,
    comptime out_len: usize,
    output: *[out_len]u8,
) void {
    const inputs: *const [1][in_len]u8 = input;
    const outputs: *[1][out_len]u8 = output;
    keccak256Many(in_len, inputs, out_len, outputs) catch unreachable;
}

/// Writes the first `out_len` bytes of Keccak-256 of `inputs[i]` to `outputs[i]`.
/// The slices must not overlap. If their lengths differ, returns
/// `error.LengthMismatch` without writing to `outputs`.
pub fn keccak256Many(
    comptime in_len: usize,
    inputs: []const [in_len]u8,
    comptime out_len: usize,
    outputs: [][out_len]u8,
) error{LengthMismatch}!void {
    comptime assert(out_len >= 1 and out_len <= 32);
    if (inputs.len != outputs.len) return error.LengthMismatch;
    Dispatch(0x01, in_len, out_len).resolve()(inputs, outputs);
}

/// Writes `out_len` bytes of SHAKE256 of `input` to `output`.
/// The input and output buffers must not overlap.
pub fn shake256(
    comptime in_len: usize,
    input: *const [in_len]u8,
    comptime out_len: usize,
    output: *[out_len]u8,
) void {
    const inputs: *const [1][in_len]u8 = input;
    const outputs: *[1][out_len]u8 = output;
    shake256Many(in_len, inputs, out_len, outputs) catch unreachable;
}

/// Writes `out_len` bytes of SHAKE256 of `inputs[i]` to `outputs[i]`.
/// The slices must not overlap. If their lengths differ, returns
/// `error.LengthMismatch` without writing to `outputs`.
pub fn shake256Many(
    comptime in_len: usize,
    inputs: []const [in_len]u8,
    comptime out_len: usize,
    outputs: [][out_len]u8,
) error{LengthMismatch}!void {
    comptime assert(out_len >= 1);
    if (inputs.len != outputs.len) return error.LengthMismatch;
    Dispatch(0x1f, in_len, out_len).resolve()(inputs, outputs);
}

fn Dispatch(comptime delimiter: u8, comptime in_len: usize, comptime out_len: usize) type {
    return struct {
        const Fn = fn (inputs: []const [in_len]u8, outputs: [][out_len]u8) void;

        // Concurrent callers may select the engine twice. Only the function pointer is shared.
        var hash_fn: *const Fn = initAndHash;

        inline fn resolve() *const Fn {
            return @atomicLoad(*const Fn, &hash_fn, .monotonic);
        }

        fn initAndHash(inputs: []const [in_len]u8, outputs: [][out_len]u8) void {
            const selected = switch (preferredEngine()) {
                inline else => |engine| on(engine),
            };
            @atomicStore(*const Fn, &hash_fn, selected, .monotonic);
            selected(inputs, outputs);
        }

        fn on(comptime engine: Engine) *const Fn {
            return struct {
                fn hash(inputs: []const [in_len]u8, outputs: [][out_len]u8) void {
                    const stages = comptime engines.stages(engine);
                    engines.hashMany(
                        stages,
                        delimiter,
                        in_len,
                        out_len,
                        inputs,
                        outputs,
                    );
                }
            }.hash;
        }
    };
}

test {
    _ = engines;
    _ = @import("root_test.zig");
}
