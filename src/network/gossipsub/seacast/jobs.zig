//! The work SEACAST does off the chunk path (`seacast.host` "Jobs"): a chunk's proof where
//! the codec defers it, a group's level 2, and the encoding of a body this node publishes.
//! One job runs at a time, over one workspace, as bounded steps in two phases: `solve`
//! rebuilds or encodes the group, the network thread then takes the slots the result needs,
//! and `write` fills them. The steps run on a worker's thread, or a few on each poll on the
//! network thread: for tests. Nothing here allocates after `init`.

const std = @import("std");
const seacast = @import("seacast");
const chain_mirror = @import("chain_mirror.zig");
const envelope = @import("envelope.zig");
const frame_pool = @import("frame_pool.zig");

const assert = std.debug.assert;
const Allocator = std.mem.Allocator;
const Buffer = frame_pool.Buffer;
const payload = seacast.eth.payload;
const segment = seacast.codec.segment;

pub const Codec = payload.Codec(Buffer, chain_mirror.ChainMirror);
pub const Chunk = Codec.Chunk;

/// The proofs one job checks.
pub const verify_batch: usize = 16;

/// The workspace's bytes for groups of at most `max_indices` chunks: every data chunk
/// and every parity chunk at the longest a segment is.
pub fn groupLimits(max_indices: u32) segment.Limits {
    const data: usize = @min(max_indices, segment.max_plain_chunks);
    const parity: usize = @min(max_indices / 2, segment.max_chunks / 2);
    return .{ .data_bytes = data * segment.max_segment_size, .parity_bytes = parity * segment.max_segment_size };
}

pub const Kind = enum { verify, decode, encode };
pub const Phase = enum { solve, write };

pub const Proof = struct {
    token: seacast.types.JobToken,
    chunk: Chunk,
    verdict: seacast.ValidationResult = .reject,
};

/// A slot the network thread took for a frame the job writes.
pub const Output = struct {
    buffer: ?Buffer = null,
    bytes: []u8 = &.{},
};

pub const Job = struct {
    kind: Kind = .verify,
    phase: Phase = .solve,
    began: bool = false,
    cursor: u32 = 0,
    /// The phase ended without its result: the group is inconsistent, or the body is
    /// none this node takes.
    failed: bool = false,

    proofs: [verify_batch]Proof = undefined,
    proofs_len: usize = 0,

    token: seacast.types.DecodeToken = undefined,
    /// A decode's chunks, in index order.
    inputs: []const Chunk = &.{},
    input_at: usize = 0,

    /// A publisher's body.
    body: []const u8 = &.{},
    /// What the frames written name.
    named: payload.Context = undefined,

    n: u32 = 0,
    k: u32 = 0,
    outputs: []Output = &.{},
    rebuilt: []Chunk = &.{},
    body_len: usize = 0,
    body_cap: usize = 0,
    body_out: []u8 = &.{},
    /// The decoded body's message ID on the whole payload's topic.
    body_id: [payload.content_id_bytes]u8 = undefined,
};

pub const Step = enum { more, done };

/// One bounded piece of the phase of `bench.job`.
pub fn step(bench: *Bench) Step {
    const job = &bench.job;
    const group = &bench.group;
    assert(!job.failed);
    if (job.kind == .verify) {
        assert(job.cursor < job.proofs_len);
        const proof = &job.proofs[job.cursor];
        proof.verdict = bench.codec.verify(&proof.chunk);
        job.cursor += 1;
        return if (job.cursor == job.proofs_len) .done else .more;
    }
    switch (job.phase) {
        .solve => {
            if (!job.began) {
                job.began = true;
                if (job.kind == .encode) {
                    group.beginEncode(job.body) catch return fail(job);
                    return .more;
                }
                const first = payload.split(Codec.bytesOf(&job.inputs[0].frame)) orelse return fail(job);
                job.named = first.context;
                bench.codec.beginDecode(group, job.inputs) catch return fail(job);
                return .more;
            }
            switch (group.step()) {
                .more => return .more,
                .too_few, .inconsistent => return fail(job),
                .complete => {},
            }
            job.n = @intCast(group.n);
            job.k = @intCast(group.k);
            if (job.n > job.rebuilt.len) return fail(job);
            if (job.kind == .encode) return .done;
            job.body_len = group.bodyLen() orelse return fail(job);
            if (job.body_len == 0 or job.body_len > job.body_cap) return fail(job);
            return .done;
        },
        .write => {
            if (job.cursor < job.n) {
                const index = job.cursor;
                if (job.kind == .decode and group.wasGiven(index)) {
                    assert(job.inputs[job.input_at].index == index);
                    job.rebuilt[index] = job.inputs[job.input_at];
                    job.input_at += 1;
                } else {
                    const output = &job.outputs[index];
                    job.rebuilt[index] = bench.codec.writeFrame(&job.named, group, index, output.buffer.?, output.bytes);
                }
                job.cursor += 1;
                return if (job.kind == .encode and job.cursor == job.n) .done else .more;
            }
            const written = group.bodyInto(job.body_out) orelse return fail(job);
            assert(written == job.body_len and written == job.body_out.len);
            // The group's key binds the slot its chunks name, not the body's (seacast-lite.md 1):
            // a body of another slot, or one that is no envelope, fails level 2. The block root
            // a chunk names is bound by nothing here, and is not held against the group.
            const said = envelope.context(job.body_out) orelse return fail(job);
            if (said.slot != job.named.slot) return fail(job);
            job.body_id = bench.whole.contentId(job.body_out);
            return .done;
        },
    }
}

fn fail(job: *Job) Step {
    job.failed = true;
    return .done;
}

/// The steps the longest phase takes, and more: what a loop over `step` is bounded by.
const steps_max: usize = segment.Group.max_steps + seacast.max_bitmap_bits + 8;

/// Called from the worker's thread when a phase ends: wakes the network thread.
pub const Waker = struct {
    context: ?*anyopaque,
    wake: *const fn (context: ?*anyopaque) void,
};

/// Runs a phase's steps on a thread of its own. While a phase runs, that thread alone reads
/// the bench, the job's input frames and its output slots: the network thread only polls
/// and sets the cancel flag.
pub const Worker = struct {
    thread: std.Thread,
    state: std.atomic.Value(u32) = .init(idle),
    cancel: std.atomic.Value(bool) = .init(false),
    bench: *Bench,
    waker: ?Waker,

    const idle: u32 = 0;
    const running: u32 = 1;
    const finished: u32 = 2;
    const quit: u32 = 3;

    /// The worker's stack, reserved and not touched past what a step's frames take.
    pub const stack_bytes: usize = 1024 * 1024;

    fn io() std.Io {
        return std.Io.Threaded.global_single_threaded.io();
    }

    fn run(self: *Worker) void {
        for (0..std.math.maxInt(usize)) |_| {
            const seen = self.state.load(.acquire);
            if (seen == quit) return;
            if (seen != running) {
                io().futexWaitUncancelable(u32, &self.state.raw, seen);
                continue;
            }
            for (0..steps_max) |_| {
                if (self.cancel.load(.acquire)) break;
                if (step(self.bench) == .done) break;
            } else unreachable;
            self.state.store(finished, .release);
            io().futexWake(u32, &self.state.raw, 1);
            if (self.waker) |waker| waker.wake(waker.context);
        }
    }

    /// Stops the phase at hand, if any, and ends the thread.
    fn stop(self: *Worker) void {
        self.cancel.store(true, .release);
        for (0..std.math.maxInt(usize)) |_| {
            const seen = self.state.load(.acquire);
            if (seen != running) break;
            io().futexWaitUncancelable(u32, &self.state.raw, running);
        }
        self.state.store(quit, .release);
        io().futexWake(u32, &self.state.raw, 1);
        self.thread.join();
    }
};

/// The workspace, the job and what runs its phases: what the binding runs its jobs with.
pub const Bench = struct {
    group: segment.Group,
    inputs: []Chunk,
    rebuilt: []Chunk,
    outputs: []Output,
    job: Job = .{},
    codec: *const Codec,
    /// Hashes a body as a message of the whole payload's topic.
    whole: *const Codec,
    /// With no worker: the steps of one poll, on the caller's thread.
    steps: u32,
    worker: ?*Worker = null,

    pub const Config = struct {
        max_indices: u32,
        /// The steps of one poll. Null: a worker thread.
        stepped: ?u32,
        waker: ?Waker = null,
    };

    /// The bytes of `init` that grow with `max_indices`: the group's chunks and the job's
    /// tables. The group's tree and scratch, some hundreds of kilobytes, come on top.
    pub fn sizedBytes(max_indices: u32) usize {
        const limits = groupLimits(max_indices);
        return limits.data_bytes + limits.parity_bytes + @as(usize, max_indices) * (2 * @sizeOf(Chunk) + @sizeOf(Output));
    }

    /// `whole` and `codec` outlive the bench, and the bench stays where `self` is.
    pub fn init(self: *Bench, allocator: Allocator, config: Config, codec: *const Codec, whole: *const Codec) (Allocator.Error || std.Thread.SpawnError)!void {
        var group = try segment.Group.init(allocator, groupLimits(config.max_indices));
        errdefer group.deinit(allocator);
        const inputs = try allocator.alloc(Chunk, config.max_indices);
        errdefer allocator.free(inputs);
        const rebuilt = try allocator.alloc(Chunk, config.max_indices);
        errdefer allocator.free(rebuilt);
        const outputs = try allocator.alloc(Output, config.max_indices);
        errdefer allocator.free(outputs);
        @memset(outputs, .{});
        self.* = .{ .group = group, .inputs = inputs, .rebuilt = rebuilt, .outputs = outputs, .codec = codec, .whole = whole, .steps = config.stepped orelse 0 };
        if (config.stepped != null) return;
        const worker = try allocator.create(Worker);
        errdefer allocator.destroy(worker);
        worker.* = .{ .thread = undefined, .bench = self, .waker = config.waker };
        worker.thread = try std.Thread.spawn(.{ .stack_size = Worker.stack_bytes }, Worker.run, .{worker});
        self.worker = worker;
    }

    /// Begins the phase of `job`.
    pub fn start(self: *Bench) void {
        const worker = self.worker orelse return;
        assert(worker.state.load(.acquire) == Worker.idle);
        worker.cancel.store(false, .release);
        worker.state.store(Worker.running, .release);
        Worker.io().futexWake(u32, &worker.state.raw, 1);
    }

    /// Whether the phase started has ended, by its last step or by `cancel`.
    pub fn poll(self: *Bench, cancel: bool) bool {
        if (self.worker) |worker| {
            if (cancel) worker.cancel.store(true, .release);
            if (worker.state.load(.acquire) != Worker.finished) return false;
            worker.state.store(Worker.idle, .release);
            return true;
        }
        for (0..self.steps) |_| {
            if (cancel or step(self) == .done) return true;
        }
        return false;
    }

    pub fn stop(self: *Bench) void {
        if (self.worker) |worker| worker.stop();
    }

    /// After `stop`.
    pub fn deinit(self: *Bench, allocator: Allocator) void {
        if (self.worker) |worker| allocator.destroy(worker);
        allocator.free(self.outputs);
        allocator.free(self.rebuilt);
        allocator.free(self.inputs);
        self.group.deinit(allocator);
        self.* = undefined;
    }
};

test {
    _ = @import("jobs_test.zig");
}
