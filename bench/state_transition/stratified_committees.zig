//! Cost of the committees of an Izar epoch: stratified core committees against one shuffle of the sorted attesting
//! set, and what the committees cost the epoch transition and an epoch cache built from a state.
//!
//! The state benches use a synthetic Izar state of `SC_REGISTRY` validators, the first `SC_ACTIVE` of them active and
//! all others exited, with attesting sets of `CORE_SIZE` and `ORBIT_SIZE`. The epoch bench also reports the
//! `process_attesting_set_update` and `process_ptc_window` steps from the epoch transition metrics. Settings come
//! from the environment:
//!
//! - `SC_REGISTRY` validators in the registry, default 2400000
//! - `SC_ACTIVE` active validators, default 700000
//! - `SC_THREADS` threads for `Io`, default the CPU count. The committee and PTC builds also run on one thread.
//! - `SC_REPS` repetitions of the state benches, default 7
//! - `SC_BUILD_REPS` repetitions of the committee and PTC builds, default 300
//! - `SC_MODES` any of `build,ptc,shuffling,epoch,cache`, default all
//!
//! zig build run:bench_stratified_committees -Doptimize=ReleaseFast
const std = @import("std");
const builtin = @import("builtin");
const st = @import("state_transition");
const ct = @import("consensus_types");
const config_module = @import("config");
const fork_types = @import("fork_types");
const Node = @import("persistent_merkle_tree").Node;
const preset = @import("preset").preset;
const c = @import("constants");
const time = @import("time");

const Sha256 = std.crypto.hash.sha2.Sha256;
const BeaconConfig = config_module.BeaconConfig;
const AnyBeaconState = fork_types.AnyBeaconState;
const BeaconState = fork_types.BeaconState;
const CachedBeaconState = st.CachedBeaconState;
const PubkeyCache = st.PubkeyCache;
const EpochShuffling = st.epoch_shuffling.EpochShuffling;
const AttestingSet = st.attesting_set.AttestingSet;

const eth = 1_000_000_000;
const fork_epoch = 5;
/// The state benches run the transition from the epoch before into this one
const epoch = 100;
const slots = preset.SLOTS_PER_EPOCH;

const Settings = struct {
    registry: usize = 2_400_000,
    active: usize = 700_000,
    threads: usize = 0,
    reps: usize = 7,
    build_reps: usize = 300,
    modes: []const u8 = "build,ptc,shuffling,epoch,cache",

    fn has(self: *const Settings, mode: []const u8) bool {
        var it = std.mem.tokenizeScalar(u8, self.modes, ',');
        while (it.next()) |m| if (std.mem.eql(u8, m, mode)) return true;
        return false;
    }
};

var out_buf: [8192]u8 = undefined;
var out: *std.Io.Writer = undefined;
var settings: Settings = .{};
var io_global: std.Io = undefined;

fn ms(io: std.Io, from: std.Io.Timestamp) f64 {
    return @as(f64, @floatFromInt(time.since(io, from).nanoseconds)) / std.time.ns_per_ms;
}

fn peakRssMiB() f64 {
    const usage = std.posix.getrusage(std.posix.rusage.SELF);
    return @as(f64, @floatFromInt(usage.maxrss)) / 1024;
}

fn loadAverage(buf: *[64]u8) []const u8 {
    const bytes = std.Io.Dir.cwd().readFile(io_global, "/proc/loadavg", buf) catch return "?";
    var it = std.mem.tokenizeScalar(u8, bytes, ' ');
    var end: usize = 0;
    for (0..3) |_| {
        const field = it.next() orelse break;
        end = @intFromPtr(field.ptr) - @intFromPtr(bytes.ptr) + field.len;
    }
    return bytes[0..end];
}

fn report(bench: []const u8, case: []const u8, threads: usize, samples: []f64) !void {
    std.mem.sortUnstable(f64, samples, {}, std.sort.asc(f64));
    const n = samples.len;
    var load_buf: [64]u8 = undefined;
    try out.print(
        "RESULT bench={s} case={s} threads={d} reps={d} median_ms={d:.3} p10_ms={d:.3} p90_ms={d:.3} min_ms={d:.3} load={s}\n",
        .{ bench, case, threads, n, samples[n / 2], samples[n / 10], samples[n * 9 / 10], samples[0], loadAverage(&load_buf) },
    );
    try out.flush();
}

/// An attesting set whose core is in an order unlike index order, of active validators
fn attestingSet(allocator: std.mem.Allocator, core_size: usize, orbit_size: usize) !AttestingSet {
    const active = settings.active;
    const core = try allocator.alloc(u64, core_size);
    errdefer allocator.free(core);
    var in_core = try std.DynamicBitSetUnmanaged.initEmpty(allocator, active);
    defer in_core.deinit(allocator);
    for (core, 0..) |*index, i| {
        index.* = (i * 7919 + 17) % active;
        if (in_core.isSet(@intCast(index.*))) return error.CoreCollision;
        in_core.set(@intCast(index.*));
    }
    const orbit = try allocator.alloc(u64, orbit_size);
    errdefer allocator.free(orbit);
    const stride = (active - core_size) / orbit_size;
    var candidate: usize = 0;
    var taken: usize = 0;
    for (0..active) |index| {
        if (in_core.isSet(index)) continue;
        if (candidate % stride == 0 and taken < orbit_size) {
            orbit[taken] = index;
            taken += 1;
        }
        candidate += 1;
    }
    if (taken != orbit_size) return error.OrbitTooSmall;
    return .{ .epoch = epoch, .core = core, .orbit = orbit, .orbit_candidate_count = active - core_size };
}

fn hashOf(value: u64) [32]u8 {
    var preimage: [8]u8 = undefined;
    std.mem.writeInt(u64, &preimage, value, .little);
    var digest: [32]u8 = undefined;
    Sha256.hash(&preimage, &digest, .{});
    return digest;
}

const set_sizes = [_]struct { name: []const u8, core: usize, orbit: usize }{
    .{ .name = "full_7168_1024", .core = 7168, .orbit = 1024 },
    .{ .name = "uneven_7167_1023", .core = 7167, .orbit = 1023 },
};

/// The shuffling as before stratified core committees: one shuffle of the sorted attesting set
fn flatShuffling(allocator: std.mem.Allocator, io: std.Io, set: *const AttestingSet) !*EpochShuffling {
    const indices = try set.sortedIndices(allocator);
    errdefer allocator.free(indices);
    return EpochShuffling.init(allocator, io, hashOf(1), epoch, indices);
}

fn stratifiedShuffling(allocator: std.mem.Allocator, io: std.Io, set: *const AttestingSet) !*EpochShuffling {
    return EpochShuffling.initStratified(allocator, io, .{ .attester = hashOf(1), .band = hashOf(2) }, set);
}

fn benchBuild(allocator: std.mem.Allocator, io: std.Io, threads: usize) !void {
    const flat_samples = try allocator.alloc(f64, settings.build_reps);
    defer allocator.free(flat_samples);
    const stratified_samples = try allocator.alloc(f64, settings.build_reps);
    defer allocator.free(stratified_samples);
    for (set_sizes) |sizes| {
        var set = try attestingSet(allocator, sizes.core, sizes.orbit);
        defer set.deinit(allocator);
        // Interleaved so that load changes hit both
        for (0..settings.build_reps) |rep| {
            var timer = time.start(io);
            const flat = try flatShuffling(allocator, io, &set);
            flat_samples[rep] = ms(io, timer);
            flat.deinit();
            timer = time.start(io);
            const strat = try stratifiedShuffling(allocator, io, &set);
            stratified_samples[rep] = ms(io, timer);
            strat.deinit();
        }
        try report("build_flat", sizes.name, threads, flat_samples);
        try report("build_stratified", sizes.name, threads, stratified_samples);
    }
}

fn benchPtc(allocator: std.mem.Allocator, io: std.Io, threads: usize, state: *BeaconState(.izar), increments: []const u16) !void {
    const flat_samples = try allocator.alloc(f64, settings.build_reps);
    defer allocator.free(flat_samples);
    const stratified_samples = try allocator.alloc(f64, settings.build_reps);
    defer allocator.free(stratified_samples);
    for (set_sizes) |sizes| {
        var set = try attestingSet(allocator, sizes.core, sizes.orbit);
        defer set.deinit(allocator);
        const flat = try flatShuffling(allocator, io, &set);
        defer flat.deinit();
        const strat = try stratifiedShuffling(allocator, io, &set);
        defer strat.deinit();
        for (0..settings.build_reps) |rep| {
            var timer = time.start(io);
            _ = try st.computePayloadTimelinessCommitteesForEpoch(.izar, io, state, epoch, flat, increments);
            flat_samples[rep] = ms(io, timer);
            timer = time.start(io);
            _ = try st.computePayloadTimelinessCommitteesForEpoch(.izar, io, state, epoch, strat, increments);
            stratified_samples[rep] = ms(io, timer);
        }
        try report("ptc_flat", sizes.name, threads, flat_samples);
        try report("ptc_stratified", sizes.name, threads, stratified_samples);
    }
}

fn effectiveBalance(index: usize) u64 {
    if (index >= settings.active) return 0;
    // About as many validators at 2048 ETH as the core has seats, the others at 32 ETH
    return if (index % 97 == 0) 2048 * eth else 32 * eth;
}

/// An Izar state in the last slot of the epoch before `epoch`, with the attesting sets of that epoch, the one before
/// and `epoch`
fn buildState(allocator: std.mem.Allocator, pool: *Node.Pool, config: *const BeaconConfig) !*AnyBeaconState {
    const any_state = try allocator.create(AnyBeaconState);
    errdefer allocator.destroy(any_state);
    any_state.* = try AnyBeaconState.fromValue(allocator, pool, .izar, &ct.izar.BeaconState.default_value);
    errdefer any_state.deinit();
    const state = any_state.castToFork(.izar);
    try state.setSlot(epoch * slots - 1);
    try state.setFork(&.{
        .previous_version = config.chain.HEZE_FORK_VERSION,
        .current_version = config.chain.IZAR_FORK_VERSION,
        .epoch = fork_epoch,
    });
    const finalized: ct.phase0.Checkpoint.Type = .{ .epoch = epoch - 3, .root = @splat(0x11) };
    const justified: ct.phase0.Checkpoint.Type = .{ .epoch = epoch - 2, .root = @splat(0x22) };
    try state.inner.setValue("finalized_checkpoint", &finalized);
    try state.inner.setValue("previous_justified_checkpoint", &finalized);
    try state.inner.setValue("current_justified_checkpoint", &justified);
    for (0..epoch + 4) |e| try state.setRandaoMix(e, &hashOf(e));

    var validators = try state.validators();
    var balances = try state.balances();
    var previous_participation = try state.previousEpochParticipation();
    var current_participation = try state.currentEpochParticipation();
    var inactivity_scores = try state.inactivityScores();
    for (0..settings.registry) |i| {
        const active = i < settings.active;
        var validator = ct.izar.Validator.default_value;
        std.mem.writeInt(u64, validator.pubkey[0..8], i, .little);
        std.mem.writeInt(u64, validator.execution_address[0..8], i, .little);
        validator.max_effective_balance = 2048 * eth;
        validator.effective_balance = effectiveBalance(i);
        validator.activation_eligibility_epoch = 0;
        validator.activation_epoch = 0;
        validator.exit_epoch = if (active) c.FAR_FUTURE_EPOCH else 1;
        validator.withdrawable_epoch = if (active) c.FAR_FUTURE_EPOCH else 2;
        try validators.pushValue(&validator);
        try balances.push(if (active) effectiveBalance(i) + (i % 1000) * 1_000_000 else 0);
        try previous_participation.push(if (active) 0b111 else 0);
        try current_participation.push(if (active) 0b111 else 0);
        try inactivity_scores.push(0);
    }

    var lookahead: [fork_types.ForkTypes(.fulu).ProposerLookahead.length]u64 = undefined;
    for (&lookahead, 0..) |*proposer, i| proposer.* = (i * 7919) % settings.active;
    try state.setProposerLookahead(&lookahead);
    const window = try allocator.create(ct.izar.PtcWindow.Type);
    defer allocator.destroy(window);
    for (window, 0..) |*committee, window_slot| {
        for (committee, 0..) |*member, i| member.* = (window_slot * committee.len + i) % settings.active;
    }
    try state.inner.setValue("ptc_window", window);
    try state.commit();

    // The sets of the epoch before and of `epoch`, and a copy of the first for the epoch before that
    try st.attesting_set.initializeAttestingSets(allocator, config, state, epoch - 1);
    var previous = try st.attesting_set.readAttestingSet(allocator, state, epoch - 1);
    defer previous.deinit(allocator);
    const copy: ct.izar.AttestingSet.Type = .{
        .epoch = epoch - 2,
        .core = .fromOwnedSlice(previous.core),
        .orbit = .fromOwnedSlice(previous.orbit),
        .orbit_candidate_count = previous.orbit_candidate_count,
    };
    var sets = try state.inner.get("attesting_sets");
    try sets.setValue((epoch - 2) % preset.ATTESTING_SET_EPOCHS, &copy);
    try state.commit();
    return any_state;
}

fn izarSchedule(chain: config_module.ChainConfig) config_module.ChainConfig {
    return chain.merge(.{
        .ALTAIR_FORK_EPOCH = 0,
        .BELLATRIX_FORK_EPOCH = 0,
        .CAPELLA_FORK_EPOCH = 0,
        .DENEB_FORK_EPOCH = 0,
        .ELECTRA_FORK_EPOCH = 0,
        .FULU_FORK_EPOCH = 0,
        .GLOAS_FORK_EPOCH = 0,
        .HEZE_FORK_EPOCH = 0,
        .IZAR_FORK_EPOCH = fork_epoch,
    });
}

/// The steps of the epoch transition that the epoch bench reports from the metrics
const timed_steps = [_][]const u8{ "process_attesting_set_update", "process_ptc_window" };

/// The total of `stfn_epoch_transition_step_seconds` for `step` so far, in ms
fn stepTotalMs(allocator: std.mem.Allocator, step: []const u8) !f64 {
    var aw: std.Io.Writer.Allocating = .init(allocator);
    defer aw.deinit();
    try st.metrics.write(&aw.writer);
    var prefix_buf: [128]u8 = undefined;
    const prefix = try std.fmt.bufPrint(&prefix_buf, "lodestar_stfn_epoch_transition_step_seconds_sum{{step=\"{s}\"}} ", .{step});
    var lines = std.mem.tokenizeScalar(u8, aw.written(), '\n');
    while (lines.next()) |line| {
        if (std.mem.startsWith(u8, line, prefix)) return try std.fmt.parseFloat(f64, line[prefix.len..]) * std.time.ms_per_s;
    }
    return 0;
}

fn benchEpoch(allocator: std.mem.Allocator, io: std.Io, cached: *CachedBeaconState) !void {
    try st.metrics.init(allocator, io, .{});
    defer st.metrics.deinit();
    const transition = try allocator.alloc(f64, settings.reps);
    defer allocator.free(transition);
    const root = try allocator.alloc(f64, settings.reps);
    defer allocator.free(root);
    var step_samples: [timed_steps.len][]f64 = undefined;
    for (&step_samples) |*samples| samples.* = try allocator.alloc(f64, settings.reps);
    defer for (step_samples) |samples| allocator.free(samples);
    for (0..settings.reps) |rep| {
        const clone = try cached.clone(allocator, .{});
        defer {
            clone.deinit();
            allocator.destroy(clone);
        }
        var steps_before: [timed_steps.len]f64 = undefined;
        for (timed_steps, &steps_before) |step, *before| before.* = try stepTotalMs(allocator, step);
        var timer = time.start(io);
        try st.processSlots(allocator, io, clone, epoch * slots, null, null);
        transition[rep] = ms(io, timer);
        for (timed_steps, steps_before, &step_samples) |step, before, samples| samples[rep] = try stepTotalMs(allocator, step) - before;
        timer = time.start(io);
        _ = try clone.state.hashTreeRootParallel(io);
        root[rep] = ms(io, timer);
    }
    try report("epoch_transition", "registry", settings.threads, transition);
    try report("epoch_post_root", "registry", settings.threads, root);
    for (timed_steps, step_samples) |step, samples| try report(step, "registry", settings.threads, samples);
}

/// One shuffling as the epoch transition and the epoch cache compute it, attesting set read from the state included
fn benchStateShuffling(allocator: std.mem.Allocator, io: std.Io, threads: usize, state: *BeaconState(.izar)) !void {
    const samples = try allocator.alloc(f64, settings.build_reps);
    defer allocator.free(samples);
    for (0..settings.build_reps) |rep| {
        const timer = time.start(io);
        const shuffling = try st.epoch_shuffling.computeAttestingSetShufflingAtEpoch(allocator, io, state, epoch);
        samples[rep] = ms(io, timer);
        shuffling.deinit();
    }
    try report("state_shuffling", "registry", threads, samples);
}

fn benchCache(allocator: std.mem.Allocator, io: std.Io, cached: *CachedBeaconState) !void {
    const samples = try allocator.alloc(f64, settings.reps);
    defer allocator.free(samples);
    for (0..settings.reps) |rep| {
        const timer = time.start(io);
        const epoch_cache = try st.EpochCache.createFromState(
            allocator,
            io,
            cached.state,
            .{ .config = cached.config, .pubkey_cache = cached.epoch_cache.pubkey_cache },
            .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = true },
        );
        samples[rep] = ms(io, timer);
        epoch_cache.deinit();
    }
    try report("create_epoch_cache", "registry", settings.threads, samples);
}

pub fn main(init: std.process.Init) !void {
    const allocator = std.heap.c_allocator;
    const env = init.environ_map;
    if (env.get("SC_REGISTRY")) |v| settings.registry = try std.fmt.parseInt(usize, v, 10);
    if (env.get("SC_ACTIVE")) |v| settings.active = try std.fmt.parseInt(usize, v, 10);
    if (env.get("SC_REPS")) |v| settings.reps = try std.fmt.parseInt(usize, v, 10);
    if (env.get("SC_BUILD_REPS")) |v| settings.build_reps = try std.fmt.parseInt(usize, v, 10);
    if (env.get("SC_MODES")) |v| settings.modes = v;
    settings.threads = if (env.get("SC_THREADS")) |v| try std.fmt.parseInt(usize, v, 10) else try std.Thread.getCpuCount();

    var threaded = std.Io.Threaded.init(allocator, .{
        .async_limit = if (settings.threads <= 1) .nothing else .limited(settings.threads - 1),
    });
    defer threaded.deinit();
    const io = threaded.io();
    io_global = io;
    var single = std.Io.Threaded.init(allocator, .{ .async_limit = .nothing });
    defer single.deinit();
    const single_io = single.io();

    var stdout_file_writer = std.Io.File.stdout().writer(io, &out_buf);
    out = &stdout_file_writer.interface;
    try out.print("registry={d} active={d} threads={d} reps={d} build_reps={d} preset={s} optimize={s}\n", .{
        settings.registry, settings.active, settings.threads, settings.reps, settings.build_reps, @tagName(@import("preset").active_preset), @tagName(builtin.optimize),
    });
    try out.flush();

    const active_config = config_module.mainnet.chain_config;
    var config = BeaconConfig.init(izarSchedule(active_config), c.ZERO_HASH);

    if (settings.has("build")) {
        try benchBuild(allocator, single_io, 1);
        if (settings.threads > 1) try benchBuild(allocator, io, settings.threads);
    }

    if (settings.has("ptc")) {
        var pool = try Node.Pool.init(.{ .page_allocator = std.heap.page_allocator, .allocator = allocator, .pool_size = 1_000_000 });
        defer pool.deinit();
        var state = try AnyBeaconState.fromValue(allocator, &pool, .izar, &ct.izar.BeaconState.default_value);
        defer state.deinit();
        for (0..epoch + 4) |e| try state.castToFork(.izar).setRandaoMix(e, &hashOf(e));
        const increments = try allocator.alloc(u16, settings.registry);
        defer allocator.free(increments);
        for (increments, 0..) |*increment, i| increment.* = @intCast(effectiveBalance(i) / preset.EFFECTIVE_BALANCE_INCREMENT);
        try benchPtc(allocator, single_io, 1, state.castToFork(.izar), increments);
        if (settings.threads > 1) try benchPtc(allocator, io, settings.threads, state.castToFork(.izar), increments);
    }

    if (!settings.has("shuffling") and !settings.has("epoch") and !settings.has("cache")) return;

    var pool = try Node.Pool.init(.{ .page_allocator = std.heap.page_allocator, .allocator = allocator, .pool_size = @intCast(20_000_000 + 20 * settings.registry) });
    defer pool.deinit();
    var pubkeys = PubkeyCache.init(allocator, io);
    defer pubkeys.deinit();

    var timer = time.start(io);
    const any_state = try buildState(allocator, &pool, &config);
    try out.print("built state in {d:.0} ms, rss {d:.0} MiB\n", .{ ms(io, timer), peakRssMiB() });
    try out.flush();
    timer = time.start(io);
    const cached = try CachedBeaconState.createCachedBeaconState(allocator, io, any_state, .{ .config = &config, .pubkey_cache = &pubkeys }, .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = true });
    defer {
        cached.deinit();
        allocator.destroy(cached);
    }
    try out.print("cached state in {d:.0} ms\n", .{ms(io, timer)});
    timer = time.start(io);
    _ = try cached.state.hashTreeRootParallel(io);
    try out.print("state root in {d:.0} ms, rss {d:.0} MiB, nodes in use {d}\n", .{ ms(io, timer), peakRssMiB(), pool.memoryStats().nodes_in_use });
    try out.flush();
    defer st.deinitReusedEpochTransitionCache();

    if (settings.has("shuffling")) {
        try benchStateShuffling(allocator, single_io, 1, cached.state.castToFork(.izar));
        if (settings.threads > 1) try benchStateShuffling(allocator, io, settings.threads, cached.state.castToFork(.izar));
    }
    if (settings.has("cache")) try benchCache(allocator, io, cached);
    if (settings.has("epoch")) try benchEpoch(allocator, io, cached);
    try out.print("peak rss {d:.0} MiB, nodes in use {d}\n", .{ peakRssMiB(), pool.memoryStats().nodes_in_use });
    try out.flush();
}
