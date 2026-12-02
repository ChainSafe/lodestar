const std = @import("std");
const seacast = @import("seacast");
const binding_mod = @import("binding.zig");
const config_mod = @import("config.zig");
const mirror_test = @import("chain_mirror_test.zig");
const CountingAllocator = @import("../../counting_allocator.zig").CountingAllocator;

const testing = std.testing;
const Binding = binding_mod.Binding;
const payload = seacast.eth.payload;
const ns_per_ms = std.time.ns_per_ms;

pub const topic: u16 = 7;
const object_type = payload.payload_type;

pub const small: config_mod.Config = .{
    .uplink_bps = 50_000_000,
    .clock = mirror_test.config.clock,
    .deferred_chunks = 8,
    .unverified_chunks = 4,
    .body_slots = 2,
};

pub fn params(sessions: u16) binding_mod.Params {
    return .{
        .sessions = sessions,
        .topic = topic,
        .topic_name = "/eth2/01020304/execution_payload_segment/ssz_snappy",
        .fork_digest = .{ 1, 2, 3, 4 },
        .body_bytes = 64 * 1024,
        .payload_topic = topic + 1,
        .payload_topic_name = "/eth2/01020304/execution_payload/ssz_snappy",
        .seed = 0x5eed,
    };
}

pub fn identity(byte: u8) [39]u8 {
    return @splat(byte);
}

pub fn ref(session: u16) @import("../peer_book.zig").Ref {
    return .{ .index = session, .generation = 1 };
}

pub fn at(ms: u64) @import("../../time.zig").Now {
    return mirror_test.inSlot(10, ms);
}

pub fn ns(ms: u64) u64 {
    return at(ms).nanos();
}

test "the node, the mirror and the slab are sized from the payload's maxima" {
    for ([_]struct { u32, u32 }{
        .{ 1, 2 },
        .{ 16 * 1024, 2 },
        .{ 16 * 1024 + 1, 4 },
        .{ 128 * 16 * 1024, 256 },
        // Past the code's bodies a group is plain: the compression's chunks, and never
        // fewer than the widest coded group a shorter body has.
        .{ 128 * 16 * 1024 + 1, 256 },
        .{ 4 * 1024 * 1024, 299 },
        .{ 10 * 1024 * 1024, 747 },
        .{ std.math.maxInt(u32), 1024 },
    }) |case| try testing.expectEqual(case[1], binding_mod.maxIndices(case[0]));
    var last: u32 = 0;
    for (0..2_048) |step| {
        const indices = binding_mod.maxIndices(@intCast(1 + step * 8_192));
        try testing.expect(indices >= last);
        last = indices;
    }

    var mainnet = params(256);
    mainnet.body_bytes = 10 * 1024 * 1024;
    const defaults: config_mod.Config = .{ .uplink_bps = 50_000_000, .clock = small.clock };
    const sizes = try binding_mod.Sizes.of(&defaults, &mainnet);
    const cap = &sizes.node.capacities;
    try testing.expectEqual(@as(u32, 512), sizes.core_ids);
    try testing.expectEqual(@as(usize, 512), cap.max_peers);
    try testing.expectEqual(@as(usize, 129), cap.fillQuorum());
    try testing.expectEqual(@as(usize, 6), cap.max_groups);
    try testing.expectEqual(@as(usize, 6 * 747), cap.max_stored_chunks);
    try testing.expectEqual(@as(usize, 512 * 6), cap.max_pairs);
    try testing.expectEqual(cap.max_pairs, cap.max_owed_pairs);
    try testing.expectEqual(@as(usize, 1), cap.max_relation_keys);
    try testing.expectEqual(@as(usize, 256 + 64), cap.max_queue_entries_per_peer);
    try testing.expectEqual(@as(usize, 6), cap.max_owed_single_per_peer);
    try testing.expectEqual(@as(usize, 6 * 747), cap.max_asks);
    try testing.expectEqual(@as(usize, 12), sizes.node.max_pending_groups);
    try testing.expectEqual(@as(usize, 3), cap.max_deliveries);
    // 4,772 frames may be resident: 4,482 stored, 256 deferred, 32 unverified and two in
    // flight. 747 slots hold a group of any shape; the rest are of the unit's size.
    try testing.expectEqual(@as(u32, 747), sizes.pool.large_slots);
    try testing.expectEqual(@as(u32, 6 * 747 + 256 + 32 + 2 - 747), sizes.pool.frame_slots);
    try testing.expectEqual(@as(usize, 4025 * 17_024 + 747 * 33_408 + 3 * 10_485_824), try sizes.pool.slabBytes());
    try testing.expectEqual(@as(usize, 124_934_848), try sizes.pool.slabBytes());
    try testing.expectEqual(@as(u64, 50_000_000), sizes.node.uplink_bps);
    try testing.expect(sizes.node.hash_seed != 0 and sizes.node.hash_seed != sizes.node.seed);
    try testing.expect(sizes.type_params.host_relations and sizes.type_params.max_indices == 747 and sizes.type_params.max_groups_per_slot == 2);

    var invalid = params(0);
    try testing.expectError(error.InvalidLimits, binding_mod.Sizes.of(&small, &invalid));
    invalid = params(2);
    invalid.body_bytes = 0;
    try testing.expectError(error.InvalidLimits, binding_mod.Sizes.of(&small, &invalid));
    var slow = small;
    slow.uplink_bps = 1;
    try testing.expectError(error.InvalidLimits, binding_mod.Sizes.of(&slow, &params(2)));
}

test "a session is a core peer, its subscription a JOIN and its mesh membership a relation, with nothing allocated after create" {
    var counting: CountingAllocator = .{ .backing = testing.allocator };
    const binding = try Binding.create(counting.allocator(), &small, params(4));
    const allocated = counting.bytes;
    counting.byte_limit = allocated;
    defer {
        binding.audit();
        std.debug.assert(counting.bytes == allocated);
        binding.destroy(counting.allocator());
        std.debug.assert(counting.bytes == 0);
    }
    try testing.expect(binding.domain == .committed);

    binding.peerOpened(0, &identity(1), ref(0), ns(0));
    binding.peerOpened(2, &identity(2), ref(2), ns(0));
    const first = binding.coreId(0).?;
    const second = binding.coreId(2).?;
    try testing.expect(first != second and binding.coreId(1) == null);
    var expected: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(&identity(1), &expected, .{});
    try testing.expectEqualSlices(u8, &expected, &binding.mirror.nodeId(first));
    try testing.expect(!binding.node.isLinked(first, object_type));

    binding.sessionChanged(topic + 1, 0, true, true, ns(1));
    try testing.expect(!binding.node.isLinked(first, object_type) and !binding.related(0));
    binding.sessionChanged(topic, 0, true, false, ns(1));
    try testing.expect(binding.node.isLinked(first, object_type) and !binding.related(0));
    try testing.expect(!binding.node.isLinked(second, object_type));
    binding.sessionChanged(topic, 0, true, true, ns(2));
    try testing.expect(binding.related(0) and !binding.related(2));
    binding.sessionChanged(topic, 0, true, true, ns(2));
    try testing.expectEqual(@as(u64, 1), binding.counters.relations_added);

    binding.sessionChanged(topic, 2, false, true, ns(3));
    try testing.expect(!binding.related(2) and !binding.node.isLinked(second, object_type));
    binding.sessionChanged(topic, 2, true, true, ns(3));
    try testing.expect(binding.related(2));

    binding.sessionChanged(topic, 0, true, false, ns(4));
    try testing.expect(!binding.related(0) and binding.node.isLinked(first, object_type));
    binding.sessionChanged(topic, 0, true, true, ns(5));
    try testing.expect(binding.related(0));
    binding.sessionChanged(topic, 0, false, false, ns(6));
    try testing.expect(!binding.related(0) and !binding.node.isLinked(first, object_type));
    try testing.expectEqual(@as(u64, 1), binding.counters.leaves);

    binding.sessionChanged(topic, 0, true, true, ns(7));
    var now_ms: u64 = 7;
    for (0..64) |_| {
        if (binding.related(0)) break;
        now_ms += 100;
        binding.advance(at(now_ms));
        binding.drain();
        binding.audit();
    }
    try testing.expect(binding.related(0) and binding.node.isLinked(first, object_type));
    try testing.expect(!binding.unsettled);

    binding.sessionChanged(topic, 0, true, true, ns(0));
    try testing.expectEqual(ns(now_ms), binding.clock_ns);
    binding.peerClosed(0, ns(0));
    binding.peerClosed(0, ns(now_ms));
    binding.sessionChanged(topic, 0, true, true, ns(now_ms));
    try testing.expect(binding.coreId(0) == null and !binding.related(0));
    try testing.expect(binding.related(2));
    try testing.expectEqual(@as(u64, 0), binding.counters.buffers_released);
}

test "a closed session's core id is reused only once the node has cleared it" {
    var counting: CountingAllocator = .{ .backing = testing.allocator };
    const binding = try Binding.create(counting.allocator(), &small, params(2));
    counting.byte_limit = counting.bytes;
    defer binding.destroy(counting.allocator());

    var now_ms: u64 = 0;
    var seen = std.StaticBitSet(4).empty;
    for (0..4) |_| {
        binding.peerOpened(0, &identity(1), ref(0), ns(now_ms));
        seen.set(@intCast(binding.coreId(0).?));
        binding.sessionChanged(topic, 0, true, true, ns(now_ms));
        try testing.expect(binding.related(0));
        binding.peerClosed(0, ns(now_ms));
        binding.audit();
    }
    try testing.expectEqual(@as(usize, 4), seen.count());

    binding.peerOpened(0, &identity(1), ref(0), ns(now_ms));
    binding.sessionChanged(topic, 0, true, true, ns(now_ms));
    try testing.expect(binding.coreId(0) == null and !binding.related(0));
    try testing.expectEqual(@as(u64, 1), binding.counters.peers_deferred);
    try testing.expect(binding.unsettled);
    binding.audit();
    for (0..256) |_| {
        if (binding.related(0)) break;
        now_ms += 50;
        binding.advance(at(now_ms));
        binding.drain();
    }
    try testing.expect(binding.related(0) and !binding.unsettled);
    binding.audit();

    for (0..200) |round| {
        binding.peerClosed(0, ns(now_ms));
        binding.peerOpened(0, &identity(@intCast(round % 7)), ref(0), ns(now_ms));
        binding.sessionChanged(topic, 0, true, round % 2 == 0, ns(now_ms));
        now_ms += 20;
        binding.advance(at(now_ms));
        binding.drain();
        binding.audit();
    }
    try testing.expectEqual(@as(u64, 0), binding.counters.ids_retired);
}

test "an idle node asks for its next timer and for no more immediate turns than a heartbeat's upkeep takes" {
    const binding = try Binding.create(testing.allocator, &small, params(2));
    defer binding.destroy(testing.allocator);
    try testing.expect(binding.schedule().runnable);
    binding.peerOpened(1, &identity(3), ref(1), ns(0));
    binding.sessionChanged(topic, 1, true, true, ns(0));

    var now = at(0);
    var waits: usize = 0;
    var consecutive: usize = 0;
    const turns: usize = 2_000;
    for (0..turns) |_| {
        binding.advance(now);
        binding.drain();
        const next = binding.schedule();
        if (next.runnable) {
            consecutive += 1;
            try testing.expect(consecutive <= 4);
            continue;
        }
        consecutive = 0;
        waits += 1;
        const deadline = next.deadline.?;
        try testing.expect(deadline.compare(.gt, now.monotonic));
        now.wall.raw = .fromNanoseconds(now.wall.raw.nanoseconds + (deadline.raw.nanoseconds - now.monotonic.raw.nanoseconds));
        now.monotonic = deadline;
    }
    const elapsed_ms: u64 = @intCast(@divTrunc(now.monotonic.raw.nanoseconds - at(0).monotonic.raw.nanoseconds, ns_per_ms));
    try testing.expect(waits * 5 >= turns);
    try testing.expect(elapsed_ms >= waits * 350);
    try testing.expect(binding.related(1));
    binding.audit();
}

test "what a node had passed on of routed requests starts again with each wall slot" {
    const binding = try Binding.create(testing.allocator, &small, params(2));
    defer binding.destroy(testing.allocator);
    binding.advance(at(0));
    const node_id: seacast.NodeId = @splat(7);
    _ = try binding.node.forwarded.put(.{ node_id, object_type }, 1);
    binding.advance(at(100));
    try testing.expectEqual(@as(usize, 1), binding.node.forwarded.len());
    binding.advance(mirror_test.inSlot(11, 0));
    try testing.expect(binding.node.forwarded.isEmpty());
}

test "create frees what it took when any allocation fails" {
    var devnet = small;
    devnet.domain = .devnet_first_seen;
    var succeeded = false;
    for (0..4096) |fail_index| {
        var failing = std.testing.FailingAllocator.init(testing.allocator, .{ .fail_index = fail_index });
        const binding = Binding.create(failing.allocator(), &devnet, params(2)) catch |err| {
            try testing.expectEqual(error.OutOfMemory, err);
            try testing.expectEqual(failing.allocated_bytes, failing.freed_bytes);
            continue;
        };
        try testing.expect(binding.domain == .devnet_first_seen);
        try testing.expect(fail_index > 8);
        binding.audit();
        binding.destroy(failing.allocator());
        try testing.expectEqual(failing.allocated_bytes, failing.freed_bytes);
        succeeded = true;
        break;
    }
    try testing.expect(succeeded);
}

test "at mainnet sizes the binding allocates what its parts account for, under 288 MiB" {
    var mainnet = params(256);
    mainnet.body_bytes = 10 * 1024 * 1024;
    const defaults: config_mod.Config = .{ .uplink_bps = 50_000_000, .clock = small.clock };
    const sizes = try binding_mod.Sizes.of(&defaults, &mainnet);
    var counting: CountingAllocator = .{ .backing = std.heap.page_allocator };
    var node = try binding_mod.Node.init(counting.allocator(), sizes.node);
    const node_bytes = counting.bytes;
    node.deinit(counting.allocator());
    try testing.expectEqual(@as(usize, 0), counting.bytes);

    const binding = try Binding.create(counting.allocator(), &defaults, mainnet);
    defer binding.destroy(counting.allocator());
    try testing.expectEqual(counting.bytes, binding.allocated_bytes);
    const slab = try sizes.pool.slabBytes();
    const workspace = @import("jobs.zig").Bench.sizedBytes(747);
    try testing.expectEqual(@as(usize, 747 * 32_768 + 128 * 32_768), workspace - 747 * (2 * @sizeOf(binding_mod.PayloadCodec.Chunk) + @sizeOf(@import("jobs.zig").Output)));
    // The slab, the node, the job workspace, and under 4 MiB of tables by session and by
    // core peer id with the group's tree and scratch.
    const rest = binding.allocated_bytes - slab - node_bytes - workspace;
    try testing.expect(rest < 4 * 1024 * 1024);
    try testing.expect(node_bytes < 128 * 1024 * 1024);
    try testing.expect(binding.allocated_bytes < 288 * 1024 * 1024);
}
