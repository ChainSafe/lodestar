const std = @import("std");
const builtin = @import("builtin");
const testing = std.testing;
const sha3 = std.crypto.hash.sha3;
const keccak = @import("root.zig");

test "single and batched calls can select the engine concurrently" {
    if (builtin.single_threaded) return error.SkipZigTest;

    const Worker = struct {
        ready: std.Io.Event = .unset,
        start: std.Io.Event = .unset,
        digest: [32]u8 = undefined,
        output: [32]u8 = undefined,

        fn run(self: *@This()) void {
            self.ready.set(testing.io);
            self.start.waitUncancelable(testing.io);
            keccak.keccak256(3, "abc", 32, &self.digest);
            keccak.shake256(3, "abc", 32, &self.output);
        }
    };
    var worker: Worker = .{};
    const inputs = [_][3]u8{ "abc".*, "def".* };
    var digests: [inputs.len][32]u8 = undefined;
    var outputs: [inputs.len][32]u8 = undefined;
    {
        const thread = try std.Thread.spawn(.{}, Worker.run, .{&worker});
        defer thread.join();
        worker.ready.waitUncancelable(testing.io);
        worker.start.set(testing.io);
        try keccak.keccak256Many(3, &inputs, 32, &digests);
        try keccak.shake256Many(3, &inputs, 32, &outputs);
    }

    var expected: [32]u8 = undefined;
    sha3.Keccak256.hash("abc", &expected, .{});
    try testing.expectEqual(expected, worker.digest);
    try testing.expectEqual(expected, digests[0]);
    sha3.Shake256.hash("abc", &expected, .{});
    try testing.expectEqual(expected, worker.output);
    try testing.expectEqual(expected, outputs[0]);
}

test "single inputs agree with std and empty batches leave outputs untouched" {
    inline for (.{ 0, 116, 136 }) |in_len| {
        const input: [in_len]u8 = @splat(0x42);
        var digest: [20]u8 = undefined;
        var output: [200]u8 = undefined;
        keccak.keccak256(in_len, &input, digest.len, &digest);
        keccak.shake256(in_len, &input, output.len, &output);

        var expected_digest: [32]u8 = undefined;
        sha3.Keccak256.hash(&input, &expected_digest, .{});
        try testing.expectEqualSlices(u8, expected_digest[0..digest.len], &digest);
        var expected_output: [output.len]u8 = undefined;
        sha3.Shake256.hash(&input, &expected_output, .{});
        try testing.expectEqual(expected_output, output);

        var digests = [_][digest.len]u8{digest};
        var outputs = [_][output.len]u8{output};
        try keccak.keccak256Many(in_len, &.{}, digest.len, digests[0..0]);
        try keccak.shake256Many(in_len, &.{}, output.len, outputs[0..0]);
        try testing.expectEqual(digest, digests[0]);
        try testing.expectEqual(output, outputs[0]);
    }
}

test "mismatched batch lengths leave the output buffer untouched" {
    const inputs: [2][62]u8 = @splat(@splat(0x42));
    inline for (.{ keccak.keccak256Many, keccak.shake256Many }, .{ 20, 200 }) |hashMany, out_len| {
        const untouched: [2][out_len]u8 = @splat(@splat(0xa5));
        var outputs = untouched;
        for ([_][2]usize{ .{ 2, 1 }, .{ 1, 2 }, .{ 1, 0 }, .{ 0, 1 } }) |counts| {
            const n, const m = counts;
            errdefer std.debug.print("{d} inputs, {d} outputs of {d} bytes\n", .{ n, m, out_len });
            try testing.expectError(error.LengthMismatch, hashMany(62, inputs[0..n], out_len, outputs[0..m]));
            try testing.expectEqual(untouched, outputs);
        }
    }
}

test "keccak256Many and shake256Many equal std's, at the first hash of the lengths and after" {
    const max_count = 17;
    var prng: std.Random.DefaultPrng = .init(2);
    const random = prng.random();
    inline for (.{ 62, 1642 }) |in_len| {
        var inputs: [max_count][in_len]u8 = undefined;
        random.bytes(std.mem.asBytes(&inputs));
        for (0..2) |_| {
            var digests: [max_count][20]u8 = undefined;
            try keccak.keccak256Many(in_len, &inputs, 20, &digests);
            var outputs: [max_count][200]u8 = undefined;
            try keccak.shake256Many(in_len, &inputs, 200, &outputs);
            for (&inputs, &digests, &outputs) |*input, *digest, *output| {
                var keccak256: [32]u8 = undefined;
                sha3.Keccak256.hash(input, &keccak256, .{});
                try testing.expectEqualSlices(u8, keccak256[0..20], digest);
                var shake256: [200]u8 = undefined;
                sha3.Shake256.hash(input, &shake256, .{});
                try testing.expectEqualSlices(u8, &shake256, output);
            }
        }
    }
}
