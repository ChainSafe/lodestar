//! The work SEACAST does off the chunk path (`seacast.host` "Jobs"): a chunk's
//! proof where the codec defers it, a group's level 2, and the encoding of a
//! body this node publishes. One job runs at a time, over one workspace.
//!
//! A job is a sequence of steps, each bounded (`seacast.codec.segment` "Cost"),
//! in two phases with the network thread between them:
//!
//! - `solve`: the group is rebuilt or encoded in the workspace.
//! - the network thread takes the slots the result needs from the pool.
//! - `write`: the frames, and a decoded body, are written into those slots.
//!
//! An executor runs a phase's steps. `Stepped` runs a few on each poll, on the
//! network thread: for tests. `Worker` runs them on a thread of its own: while a
//! phase runs, that thread alone reads the workspace, the job, the job's input
//! frames and its output slots, and the network thread only polls and sets the
//! cancel flag. Nothing here allocates after `init`.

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

pub const Context = struct {
    group: *segment.Group,
    codec: *const Codec,
    /// Hashes a body as a message of the whole payload's topic.
    whole: *const Codec,
};

pub const Step = enum { more, done };

/// One bounded piece of `job`'s phase.
pub fn step(job: *Job, context: *const Context) Step {
    assert(!job.failed);
    const group = context.group;
    switch (job.kind) {
        .verify => {
            assert(job.cursor < job.proofs_len);
            const proof = &job.proofs[job.cursor];
            proof.verdict = context.codec.verify(&proof.chunk);
            job.cursor += 1;
            return if (job.cursor == job.proofs_len) .done else .more;
        },
        .decode => switch (job.phase) {
            .solve => {
                if (!job.began) {
                    job.began = true;
                    const first = payload.split(Codec.bytesOf(&job.inputs[0].frame)) orelse return fail(job);
                    job.named = first.context;
                    context.codec.beginDecode(group, job.inputs) catch return fail(job);
                    return .more;
                }
                switch (group.step()) {
                    .more => return .more,
                    .too_few, .inconsistent => return fail(job),
                    .complete => {},
                }
                job.n = @intCast(group.n);
                job.k = @intCast(group.k);
                job.body_len = group.bodyLen() orelse return fail(job);
                if (job.body_len == 0 or job.body_len > job.body_cap or job.n > job.rebuilt.len) return fail(job);
                return .done;
            },
            .write => {
                if (job.cursor < job.n) {
                    const index = job.cursor;
                    if (group.wasGiven(index)) {
                        assert(job.inputs[job.input_at].index == index);
                        job.rebuilt[index] = job.inputs[job.input_at];
                        job.input_at += 1;
                    } else {
                        const output = &job.outputs[index];
                        job.rebuilt[index] = context.codec.writeFrame(&job.named, group, index, output.buffer.?, output.bytes);
                    }
                    job.cursor += 1;
                    return .more;
                }
                const written = group.bodyInto(job.body_out) orelse return fail(job);
                assert(written == job.body_len and written == job.body_out.len);
                // The group's key binds the slot its chunks name, not the body's (seacast-lite.md
                // 1): a body of another slot, or one that is no envelope, fails level 2. The
                // block root a chunk names is bound by nothing here, and is not held against
                // the group.
                const said = envelope.context(job.body_out) orelse return fail(job);
                if (said.slot != job.named.slot) return fail(job);
                job.body_id = context.whole.contentId(job.body_out);
                return .done;
            },
        },
        .encode => switch (job.phase) {
            .solve => {
                if (!job.began) {
                    job.began = true;
                    group.beginEncode(job.body) catch return fail(job);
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
                return .done;
            },
            .write => {
                const index = job.cursor;
                const output = &job.outputs[index];
                job.rebuilt[index] = context.codec.writeFrame(&job.named, group, index, output.buffer.?, output.bytes);
                job.cursor += 1;
                return if (job.cursor == job.n) .done else .more;
            },
        },
    }
}

fn fail(job: *Job) Step {
    job.failed = true;
    return .done;
}

/// The steps the longest phase takes, and more: what a loop over `step` is bounded by.
pub const steps_max: usize = segment.Group.max_steps + seacast.max_bitmap_bits + 8;

/// Runs the phase's steps on the caller's thread, `steps` on each poll.
pub const Stepped = struct {
    steps: u32,
    running: bool = false,

    fn start(self: *Stepped) void {
        assert(!self.running);
        self.running = true;
    }

    fn poll(self: *Stepped, job: *Job, context: *const Context, cancel: bool) bool {
        assert(self.running);
        for (0..self.steps) |_| {
            if (!cancel and step(job, context) == .more) continue;
            self.running = false;
            return true;
        }
        return false;
    }
};

/// Called from the worker's thread when a phase ends: wakes the network thread.
pub const Waker = struct {
    context: ?*anyopaque,
    wake: *const fn (context: ?*anyopaque) void,
};

/// Runs the phase's steps on a thread of its own.
pub const Worker = struct {
    thread: std.Thread,
    state: std.atomic.Value(u32) = .init(idle),
    cancel: std.atomic.Value(bool) = .init(false),
    job: *Job,
    context: Context,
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

    /// `self`, `job` and what `context` points to stay where they are until `stop`.
    fn spawn(self: *Worker, job: *Job, context: Context, waker: ?Waker) std.Thread.SpawnError!void {
        self.* = .{ .thread = undefined, .job = job, .context = context, .waker = waker };
        self.thread = try std.Thread.spawn(.{ .stack_size = stack_bytes }, run, .{self});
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
                if (step(self.job, &self.context) == .done) break;
            } else unreachable;
            self.state.store(finished, .release);
            io().futexWake(u32, &self.state.raw, 1);
            if (self.waker) |waker| waker.wake(waker.context);
        }
    }

    fn start(self: *Worker) void {
        assert(self.state.load(.acquire) == idle);
        self.cancel.store(false, .release);
        self.state.store(running, .release);
        io().futexWake(u32, &self.state.raw, 1);
    }

    fn poll(self: *Worker) bool {
        if (self.state.load(.acquire) != finished) return false;
        self.state.store(idle, .release);
        return true;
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

pub const Executor = union(enum) {
    stepped: Stepped,
    worker: *Worker,

    pub fn start(self: *Executor) void {
        switch (self.*) {
            .stepped => |*stepped| stepped.start(),
            .worker => |worker| worker.start(),
        }
    }

    /// Whether the phase started has ended, by its last step or by `cancel`.
    pub fn poll(self: *Executor, job: *Job, context: *const Context, cancel: bool) bool {
        switch (self.*) {
            .stepped => |*stepped| return stepped.poll(job, context, cancel),
            .worker => |worker| {
                if (cancel) worker.cancel.store(true, .release);
                return worker.poll();
            },
        }
    }
};

/// The workspace, the job and the executor: what the binding runs its jobs with.
pub const Bench = struct {
    group: segment.Group,
    inputs: []Chunk,
    rebuilt: []Chunk,
    outputs: []Output,
    job: Job = .{},
    executor: Executor,
    worker: ?*Worker = null,

    pub const Config = struct {
        max_indices: u32,
        /// `stepped`: the steps of one poll. Null: a worker thread.
        stepped: ?u32,
        waker: ?Waker = null,
    };

    /// The bytes of `init` that grow with `max_indices`: the group's chunks and the job's
    /// tables. The group's tree and scratch, some hundreds of kilobytes, come on top.
    pub fn sizedBytes(max_indices: u32) usize {
        const limits = groupLimits(max_indices);
        return limits.data_bytes + limits.parity_bytes + @as(usize, max_indices) * (2 * @sizeOf(Chunk) + @sizeOf(Output));
    }

    pub const InitError = Allocator.Error || std.Thread.SpawnError;

    /// `whole` and `codec` outlive the bench, and the bench stays where `self` is.
    pub fn init(self: *Bench, allocator: Allocator, config: Config, codec: *const Codec, whole: *const Codec) InitError!void {
        var group = try segment.Group.init(allocator, groupLimits(config.max_indices));
        errdefer group.deinit(allocator);
        const inputs = try allocator.alloc(Chunk, config.max_indices);
        errdefer allocator.free(inputs);
        const rebuilt = try allocator.alloc(Chunk, config.max_indices);
        errdefer allocator.free(rebuilt);
        const outputs = try allocator.alloc(Output, config.max_indices);
        errdefer allocator.free(outputs);
        @memset(outputs, .{});
        self.* = .{ .group = group, .inputs = inputs, .rebuilt = rebuilt, .outputs = outputs, .executor = .{ .stepped = .{ .steps = config.stepped orelse 1 } } };
        if (config.stepped != null) return;
        const worker = try allocator.create(Worker);
        errdefer allocator.destroy(worker);
        try worker.spawn(&self.job, .{ .group = &self.group, .codec = codec, .whole = whole }, config.waker);
        self.worker = worker;
        self.executor = .{ .worker = worker };
    }

    /// Stops the worker. The job's buffers are read no more from here.
    pub fn stop(self: *Bench) void {
        if (self.worker) |worker| worker.stop();
        self.executor = .{ .stepped = .{ .steps = 1 } };
    }

    /// After `stop`.
    pub fn deinit(self: *Bench, allocator: Allocator) void {
        assert(self.executor == .stepped);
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
