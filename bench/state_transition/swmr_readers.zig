//! Measures how concurrent tree readers affect the writer's block processing.
//!
//! The writer applies the real blocks of `era_files[1]` to the state of `era_files[0]` without
//! signature checks, keeps the last few post-states and, with `SWMR_PUBLISH=1`, publishes every
//! post-state root through `Snapshots`. `SWMR_READERS` threads repeatedly pin the current root and
//! read random validators and balances through `BeaconStateReadView`, plus one
//! `get_pending_balance_to_withdraw` per pin, as gossip validation of exits and slashings would.
//!
//! With `SWMR_CONTROL=1` the readers do the same lookups on a copy of the anchor in a separate pool,
//! so they share no memory with the writer and only compete for cores, caches and bandwidth.
//!
//! Env: SWMR_READERS (default 0), SWMR_PUBLISH (default 0), SWMR_BLOCKS (default 160),
//! SWMR_CONTROL (default 0).
//! Run with: zig build run:bench_swmr_readers -Doptimize=ReleaseSafe

const std = @import("std");
const pmt = @import("persistent_merkle_tree");
const Node = pmt.Node;
const state_transition = @import("state_transition");
const config = @import("config");
const download_era_options = @import("download_era_options");
const era = @import("era");
const time = @import("time");
const preset = state_transition.preset;
const ForkSeq = config.ForkSeq;
const CachedBeaconState = state_transition.CachedBeaconState;
const slotFromStateBytes = @import("utils.zig").slotFromStateBytes;
const loadState = @import("utils.zig").loadState;
const loadBlock = @import("utils.zig").loadBlock;

const StateView = @import("fork_types").BeaconStateReadView(.fulu);

const max_blocks = 2048;
const kept_states = 4;
const lookups_per_pin = 256;

const Reader = struct {
    snapshots: *pmt.Snapshots,
    pool: *const Node.Pool,
    reader_slot: u32,
    validator_count: u64,
    stop: *const std.atomic.Value(bool),
    control_root: ?Node.Id = null,
    lookups: u64 = 0,
    pins: u64 = 0,
    checksum: u64 = 0,

    fn run(self: *Reader) void {
        var rng = std.Random.DefaultPrng.init(@as(u64, 0x9e3779b97f4a7c15) ^ self.reader_slot);
        const random = rng.random();
        while (!self.stop.load(.monotonic)) {
            const root = self.control_root orelse self.snapshots.acquire(self.reader_slot);
            const state = StateView.init(self.pool, root);
            for (0..lookups_per_pin) |_| {
                const index = random.uintLessThan(u64, self.validator_count);
                const validator = state.getValidator(index) catch @panic("validator");
                const balance = state.getBalance(index) catch @panic("balance");
                self.checksum +%= validator.exit_epoch +% validator.effective_balance +% balance +% @intFromBool(validator.slashed);
            }
            self.checksum +%= state.getPendingBalanceToWithdraw(random.uintLessThan(u64, self.validator_count)) catch @panic("pending");
            if (self.control_root == null) self.snapshots.release(self.reader_slot);
            self.lookups += lookups_per_pin;
            self.pins += 1;
        }
    }
};

fn envInt(map: *const std.process.Environ.Map, name: []const u8, default: u32) !u32 {
    const value = map.get(name) orelse return default;
    return std.fmt.parseInt(u32, value, 10);
}

fn percentile(sorted: []const f64, p: usize) f64 {
    if (sorted.len == 0) return 0;
    return sorted[@min(sorted.len - 1, sorted.len * p / 100)];
}

pub fn main(init: std.process.Init) !void {
    const io = init.io;
    var stdout_buf: [4096]u8 = undefined;
    var stdout_file_writer = std.Io.File.stdout().writer(io, &stdout_buf);
    const stdout = &stdout_file_writer.interface;

    const reader_count = try envInt(init.environ_map, "SWMR_READERS", 0);
    const publish = try envInt(init.environ_map, "SWMR_PUBLISH", 0) != 0;
    const block_limit = @min(max_blocks, try envInt(init.environ_map, "SWMR_BLOCKS", 160));
    const control = try envInt(init.environ_map, "SWMR_CONTROL", 0) != 0;
    if (reader_count > 0 and !publish) return error.ReadersNeedPublish;

    const allocator = std.heap.c_allocator;

    var pool = try Node.Pool.init(.{ .page_allocator = std.heap.c_allocator, .allocator = allocator, .pool_size = 32_000_000 });
    defer pool.deinit();

    const state_path = try std.fs.path.join(allocator, &.{ download_era_options.era_out_dir, download_era_options.era_files[0] });
    defer allocator.free(state_path);
    var state_reader = try era.Reader.open(allocator, io, config.mainnet.config, state_path);
    defer state_reader.close(allocator);
    const state_bytes = try state_reader.readSerializedState(allocator, null);
    defer allocator.free(state_bytes);

    const fork: ForkSeq = .fulu;
    const state_slot = slotFromStateBytes(state_bytes);
    if (config.mainnet.config.forkSeq(state_slot) != fork) return error.UnexpectedFork;

    const blocks_path = try std.fs.path.join(allocator, &.{ download_era_options.era_out_dir, download_era_options.era_files[1] });
    defer allocator.free(blocks_path);
    var blocks_reader = try era.Reader.open(allocator, io, config.mainnet.config, blocks_path);
    defer blocks_reader.close(allocator);

    const beacon_state = try loadState(fork, allocator, &pool, state_bytes);
    const beacon_config = config.BeaconConfig.init(config.mainnet.chain_config, (try beacon_state.genesisValidatorsRoot()).*);
    var pubkey_cache = try state_transition.PubkeyCache.initCapacity(
        allocator,
        io,
        try std.math.add(usize, try beacon_state.validatorsCount(), preset.MAX_DEPOSITS),
    );
    defer pubkey_cache.deinit();

    const anchor = try CachedBeaconState.createCachedBeaconState(allocator, io, beacon_state, .{
        .config = &beacon_config,
        .pubkey_cache = &pubkey_cache,
    }, .{ .skip_sync_committee_cache = false, .skip_sync_pubkeys = false });
    try state_transition.buildSlashingsCacheFromStateIfNeeded(allocator, anchor.state, &anchor.slashings_cache);
    _ = try anchor.state.hashTreeRootParallel(io);
    const validator_count = try anchor.state.validatorsCount();

    var ring: [kept_states]?*CachedBeaconState = @splat(null);
    defer for (&ring) |*entry| {
        if (entry.*) |state| {
            state.deinit();
            allocator.destroy(state);
        }
    };
    ring[0] = anchor;

    var snapshots = pmt.Snapshots.init(&pool);
    defer if (publish) snapshots.deinit();
    if (publish) try snapshots.publish(anchor.state.root());

    var control_pool = if (control) try Node.Pool.init(.{ .page_allocator = std.heap.c_allocator, .allocator = allocator, .pool_size = 16_000_000 }) else undefined;
    defer if (control) control_pool.deinit();
    const control_state = if (control) try loadState(fork, allocator, &control_pool, state_bytes) else undefined;
    defer if (control) {
        control_state.deinit();
        allocator.destroy(control_state);
    };
    if (control) _ = try control_state.hashTreeRootParallel(io);

    var stop: std.atomic.Value(bool) = .init(false);
    const readers = try allocator.alloc(Reader, reader_count);
    defer allocator.free(readers);
    const threads = try allocator.alloc(std.Thread, reader_count);
    defer allocator.free(threads);
    var spawned: usize = 0;
    defer {
        stop.store(true, .monotonic);
        for (threads[0..spawned]) |thread| thread.join();
    }
    for (readers, threads, 0..) |*reader, *thread, i| {
        reader.* = .{
            .snapshots = &snapshots,
            .pool = if (control) &control_pool else &pool,
            .control_root = if (control) control_state.root() else null,
            .reader_slot = @intCast(i),
            .validator_count = validator_count,
            .stop = &stop,
        };
        thread.* = try std.Thread.spawn(.{}, Reader.run, .{reader});
        spawned += 1;
    }

    var block_ms: [max_blocks]f64 = undefined;
    var boundary_ms: [max_blocks]f64 = undefined;
    var block_count: usize = 0;
    var boundary_count: usize = 0;
    var max_retired: u32 = 0;
    var retired_full: u32 = 0;

    const wall = time.start(io);
    var pre = anchor;
    var next: usize = 1;
    var slot = state_slot + 1;
    while (block_count + boundary_count < block_limit and slot - state_slot <= preset.SLOTS_PER_HISTORICAL_ROOT) : (slot += 1) {
        const block_bytes = try blocks_reader.readSerializedBlock(allocator, slot) orelse continue;
        defer allocator.free(block_bytes);
        var block = try loadBlock(fork, allocator, block_bytes);
        defer block.deinit(allocator);
        const pre_epoch = (try pre.state.slot()) / preset.SLOTS_PER_EPOCH;

        const timer = time.start(io);
        const post = try state_transition.state_transition.stateTransition(
            allocator,
            io,
            pre,
            block,
            .{ .verify_signatures = false, .verify_proposer = false },
            null,
        );
        if (publish) {
            snapshots.publish(post.state.root()) catch |err| switch (err) {
                error.RetiredFull => retired_full += 1,
                else => return err,
            };
            max_retired = @max(max_retired, snapshots.retired_len);
        }
        const ms = time.durationSeconds(time.since(io, timer)) * 1000;

        if (ring[next]) |old| {
            old.deinit();
            allocator.destroy(old);
        }
        ring[next] = post;
        next = (next + 1) % kept_states;
        pre = post;

        if (slot / preset.SLOTS_PER_EPOCH != pre_epoch) {
            boundary_ms[boundary_count] = ms;
            boundary_count += 1;
        } else {
            block_ms[block_count] = ms;
            block_count += 1;
        }
    }
    const wall_s = time.durationSeconds(time.since(io, wall));

    stop.store(true, .monotonic);
    for (threads) |thread| thread.join();
    spawned = 0;

    std.mem.sort(f64, block_ms[0..block_count], {}, std.sort.asc(f64));
    std.mem.sort(f64, boundary_ms[0..boundary_count], {}, std.sort.asc(f64));
    var block_sum: f64 = 0;
    for (block_ms[0..block_count]) |ms| block_sum += ms;

    var lookups: u64 = 0;
    var pins: u64 = 0;
    var checksum: u64 = 0;
    for (readers) |reader| {
        lookups += reader.lookups;
        pins += reader.pins;
        checksum +%= reader.checksum;
    }

    try stdout.print(
        "control={} readers={} publish={} blocks={} boundaries={} | block ms mean {d:.2} p50 {d:.2} p90 {d:.2} p99 {d:.2} | boundary ms p50 {d:.1} max {d:.1} | wall {d:.2}s",
        .{
            control,                                        reader_count,                                                   publish,
            block_count,                                    boundary_count,                                                 block_sum / @as(f64, @floatFromInt(block_count)),
            percentile(block_ms[0..block_count], 50),       percentile(block_ms[0..block_count], 90),                       percentile(block_ms[0..block_count], 99),
            percentile(boundary_ms[0..boundary_count], 50), if (boundary_count > 0) boundary_ms[boundary_count - 1] else 0, wall_s,
        },
    );
    if (reader_count > 0) {
        try stdout.print(" | reads {d:.2} M/s ({d:.0} k/s per reader), pins {}, max retired {}, retired_full {}, checksum {x}", .{
            @as(f64, @floatFromInt(lookups)) / wall_s / 1e6,
            @as(f64, @floatFromInt(lookups)) / wall_s / 1e3 / @as(f64, @floatFromInt(reader_count)),
            pins,
            max_retired,
            retired_full,
            checksum,
        });
    }
    try stdout.print("\n", .{});
    try stdout.flush();
}
