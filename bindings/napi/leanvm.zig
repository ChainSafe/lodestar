//! NAPI bindings for the aggregation of leanXMSS signatures into leanVM proofs. The keys and
//! signatures are `xmss.zig`'s.
//!
//! Proving and verifying run on the libuv pool. Aggregation fans out from there over leanVM's
//! own thread pool, which outlives the addon.
//!
//! Claims and signed claims cross the boundary packed: `CLAIM_SIZE` bytes of public key then
//! message, and `SIGNED_SIZE` bytes of the same then signature.
const std = @import("std");
const zapi = @import("zapi:zapi");
const js = zapi.js;
const napi = zapi.napi;
const leanvm = @import("leanvm");
const xmss = leanvm.xmss;

pub const CLAIM_SIZE: u32 = @sizeOf(xmss.Claim);
pub const SIGNED_SIZE: u32 = @sizeOf(xmss.Signed);
pub const MAX_RECURSIONS: u32 = leanvm.max_recursions;
pub const MIN_LOG_INV_RATE: u32 = leanvm.min_log_inv_rate;
pub const MAX_LOG_INV_RATE: u32 = leanvm.max_log_inv_rate;

/// False where the build has no leanVM library. Every other function then fails.
pub fn isAvailable() js.Boolean {
    return js.Boolean.from(leanvm.cpuSupported());
}

/// leanVM's protocol version: proofs verify only between builds of the same one.
pub fn protocolVersion() !js.Number {
    try ensureAvailable();
    return js.Number.from(try leanvm.protocolVersion());
}

const AllocatorStats = js.Object(struct {
    liveBytes: js.Number,
    retainedBytes: js.Number,
    reusedBlocks: js.Number,
    mappedBlocks: js.Number,
    unmappedBlocks: js.Number,
});

/// What leanVM's allocator holds, on any build: it calls nothing of the library.
pub fn allocatorStats() !AllocatorStats {
    const stats = leanvm.rust_allocator.stats();
    const result = AllocatorStats{ .val = try js.env().createObject() };
    try result.set(.{
        .liveBytes = js.Number.from(stats.live_bytes),
        .retainedBytes = js.Number.from(stats.retained_bytes),
        .reusedBlocks = js.Number.from(stats.reused_blocks),
        .mappedBlocks = js.Number.from(stats.mapped_blocks),
        .unmappedBlocks = js.Number.from(stats.unmapped_blocks),
    });
    return result;
}

/// Guards every entry that calls the library.
fn ensureAvailable() !void {
    if (!leanvm.cpuSupported()) return error.LeanvmUnavailable;
}

/// A whole number of `T`, copied out of the JS heap for a worker thread.
fn dupePacked(comptime T: type, allocator: std.mem.Allocator, bytes: js.Uint8Array, comptime err: anyerror) ![]T {
    const slice = try bytes.toSlice();
    if (slice.len % @sizeOf(T) != 0) return err;
    const copy = try allocator.alloc(T, slice.len / @sizeOf(T));
    @memcpy(std.mem.sliceAsBytes(copy), slice);
    return copy;
}

const SetupTask = struct {
    pub fn compute(_: *SetupTask) !void {
        try leanvm.setup();
    }

    pub fn resolve(_: *SetupTask, _: napi.Env) void {}

    pub fn deinit(_: *SetupTask) void {}
};

/// Starts leanVM and compiles the aggregation guest ahead of the first
/// `aggregate` or `verifyAggregate`, which otherwise pays for it.
pub fn setup() !js.Value {
    try ensureAvailable();
    return js.spawn(SetupTask, .{}, "leanvm.setup");
}

const VerifyAggregateTask = struct {
    arena: std.heap.ArenaAllocator,
    proof: []const u8,
    claims: []const xmss.Claim,
    valid: bool = false,

    /// A proof that does not decode or does not prove the claims is invalid.
    pub fn compute(self: *VerifyAggregateTask) !void {
        const proof = leanvm.Proof.fromBytes(self.proof, self.claims) catch |err| switch (err) {
            error.MalformedEncoding => return,
            else => return err,
        };
        defer proof.deinit();
        proof.verify() catch |err| switch (err) {
            error.InvalidProof => return,
            else => return err,
        };
        self.valid = true;
    }

    pub fn resolve(self: *VerifyAggregateTask, _: napi.Env) js.Boolean {
        return js.Boolean.from(self.valid);
    }

    pub fn deinit(self: *VerifyAggregateTask) void {
        self.arena.deinit();
    }
};

/// Resolves with whether `proof` proves exactly `claims`: packed, strictly
/// sorted. Claims that are not sorted are proven by no proof.
pub fn verifyAggregate(proof: js.Uint8Array, claims: js.Uint8Array) !js.Value {
    try ensureAvailable();
    var arena: std.heap.ArenaAllocator = .init(js.allocator());
    errdefer arena.deinit();
    const allocator = arena.allocator();

    const task: VerifyAggregateTask = .{
        .proof = try allocator.dupe(u8, try proof.toSlice()),
        .claims = try dupePacked(xmss.Claim, allocator, claims, error.InvalidClaimsLength),
        .arena = arena,
    };
    return js.spawn(VerifyAggregateTask, task, "leanvm.verifyAggregate");
}

const ChildInput = struct {
    proof: js.Uint8Array,
    claims: js.Uint8Array,
};

const Child = struct {
    proof: []const u8,
    claims: []const xmss.Claim,
};

const AggregateTask = struct {
    arena: std.heap.ArenaAllocator,
    children: []const Child,
    signed: []const xmss.Signed,
    declare: ?[]const xmss.Claim,
    log_inv_rate: u32,
    proof: []const u8 = &.{},
    claims: []const xmss.Claim = &.{},

    pub fn compute(self: *AggregateTask) !void {
        var decoded: [leanvm.max_recursions]*leanvm.Proof = undefined;
        var count: usize = 0;
        defer for (decoded[0..count]) |child| child.deinit();
        for (self.children) |child| {
            decoded[count] = leanvm.Proof.fromBytes(child.proof, child.claims) catch |err| switch (err) {
                error.MalformedEncoding => return error.InvalidChild,
                else => return err,
            };
            count += 1;
        }

        const proof = try leanvm.aggregate(.{
            .children = decoded[0..count],
            .signed = self.signed,
            .declare = self.declare,
        }, self.log_inv_rate);
        defer proof.deinit();
        const allocator = self.arena.allocator();
        self.proof = try proof.toBytes(allocator);
        self.claims = try proof.claims(allocator);
    }

    pub fn resolve(self: *AggregateTask, env: napi.Env) !napi.Value {
        const result = try env.createObject();
        try result.setNamedProperty("proof", js.Uint8Array.from(self.proof).toValue());
        try result.setNamedProperty("claims", js.Uint8Array.from(std.mem.sliceAsBytes(self.claims)).toValue());
        return result;
    }

    pub fn deinit(self: *AggregateTask) void {
        self.arena.deinit();
    }
};

/// Resolves with `{proof, claims}`: a proof that every one of its packed,
/// sorted `claims` is backed by a valid leanXMSS signature.
///
/// - `children`: at most `MAX_RECURSIONS` earlier results, each `{proof, claims}`.
/// - `signed`: packed signed claims, in any order.
/// - `declare`: undefined publishes every claim of the children and of
///   `signed`. Otherwise exactly these packed, strictly sorted claims are
///   published, each covered by a child or by `signed`.
/// - `log_inv_rate`: in `MIN_LOG_INV_RATE..=MAX_LOG_INV_RATE`. Higher is a
///   smaller proof and a slower prover.
///
/// Every signature is verified first: one that does not verify rejects with
/// `InvalidSignature`. The children are not: an invalid one rejects, with
/// `InvalidChild` or `Prove`, and never yields a proof of a false claim.
/// Aggregations run one at a time.
pub fn aggregate(
    children: js.Array,
    signed: js.Uint8Array,
    declare: ?js.Uint8Array,
    log_inv_rate: js.Number,
) !js.Value {
    try ensureAvailable();
    const child_count = try children.length();
    if (child_count > leanvm.max_recursions) return error.TooManyChildren;

    var arena: std.heap.ArenaAllocator = .init(js.allocator());
    errdefer arena.deinit();
    const allocator = arena.allocator();

    const copied = try allocator.alloc(Child, child_count);
    for (copied, 0..) |*child, i| {
        const input = try (try (try children.get(@intCast(i))).asObject(ChildInput)).get();
        child.* = .{
            .proof = try allocator.dupe(u8, try input.proof.toSlice()),
            .claims = try dupePacked(xmss.Claim, allocator, input.claims, error.InvalidClaimsLength),
        };
    }

    const task: AggregateTask = .{
        .children = copied,
        .signed = try dupePacked(xmss.Signed, allocator, signed, error.InvalidSignedLength),
        .declare = if (declare) |claims|
            try dupePacked(xmss.Claim, allocator, claims, error.InvalidClaimsLength)
        else
            null,
        .log_inv_rate = try log_inv_rate.toU32Exact(),
        .arena = arena,
    };
    return js.spawn(AggregateTask, task, "leanvm.aggregate");
}
