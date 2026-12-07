//! Each node owns one queue. Only its creating environment may drain or close it.
//! Ingress environments address it by a non-recycled id, never a pointer or a JS reference.
const std = @import("std");
const js = @import("zapi:zapi").js;
const napi = @import("zapi:zapi").napi;
const GossipQueue = @import("gossip_queue");
const alloc = std.heap.c_allocator;
const RegisteredQueue = struct {
    id: u32,
    owner: napi.c.napi_env,
    queue: GossipQueue,
    signalled: bool = false,
    next: ?*RegisteredQueue,
};
var lock: std.Io.Mutex = .init;
var head: ?*RegisteredQueue = null;
var next_id: u32 = 0;
var count: usize = 0;
const max_queues = 64;

fn lookup(id: u32, owner_only: bool) !*RegisteredQueue {
    var cursor = head;
    for (0..count) |_| {
        const q = cursor.?;
        if (q.id == id) {
            if (owner_only and q.owner != js.env().env) return error.WrongGossipQueueOwner;
            return q;
        }
        cursor = q.next;
    }
    return error.GossipQueueClosed;
}
fn nowMs() u64 {
    return @intCast(std.Io.Clock.awake.now(js.io()).toMilliseconds());
}
pub fn create(validators: js.Number, concurrency: js.Number) !js.Number {
    const validator_count = try validators.toU32Exact();
    const max_executing = try concurrency.toU32Exact();
    if (max_executing == 0) return error.InvalidGossipQueueConfig;
    const limits = GossipQueue.policy.queueLimits(validator_count);
    var seed: u64 = undefined;
    js.io().random(std.mem.asBytes(&seed));
    lock.lockUncancelable(js.io());
    defer lock.unlock(js.io());
    if (count == max_queues or next_id == std.math.maxInt(u32)) return error.TooManyGossipQueues;
    const q = try alloc.create(RegisteredQueue);
    errdefer alloc.destroy(q);
    q.* = .{ .id = next_id + 1, .owner = js.env().env, .queue = try GossipQueue.init(alloc, limits, seed), .next = head };
    errdefer q.queue.deinit();
    q.queue.execution = GossipQueue.policy.executionLimits(&limits, max_executing);
    try js.env().addEnvCleanupHook(RegisteredQueue, q, cleanup);
    next_id = q.id;
    head = q;
    count += 1;
    return js.Number.from(q.id);
}
fn remove(target: *RegisteredQueue) void {
    var link = &head;
    for (0..count) |_| {
        const q = link.*.?;
        if (q == target) {
            link.* = q.next;
            q.queue.deinit();
            alloc.destroy(q);
            count -= 1;
            return;
        }
        link = &q.next;
    }
    unreachable;
}
fn cleanup(q: *RegisteredQueue) void {
    lock.lockUncancelable(js.io());
    defer lock.unlock(js.io());
    remove(q);
}
pub fn close(id_arg: js.Number) !void {
    const id = try id_arg.toU32Exact();
    lock.lockUncancelable(js.io());
    defer lock.unlock(js.io());
    const q = lookup(id, true) catch |err| switch (err) {
        error.GossipQueueClosed => return,
        else => return err,
    };
    try js.env().removeEnvCleanupHook(RegisteredQueue, q, cleanup);
    remove(q);
}
fn peerKey(value: js.String) !GossipQueue.Peer {
    var buf: [129]u8 = undefined;
    const bytes = try value.toSlice(&buf);
    if (bytes.len == 0 or bytes.len == buf.len - 1 and try value.len() > 128 or std.mem.indexOfScalar(u8, bytes, 0) != null) return error.InvalidGossipPeer;
    var key: GossipQueue.Peer = @splat(0);
    @memcpy(key[0..bytes.len], bytes);
    return key;
}
fn parseKind(value: js.String) !GossipQueue.Kind {
    var buf: [64]u8 = undefined;
    return std.meta.stringToEnum(GossipQueue.Kind, try value.toSlice(&buf)) orelse error.InvalidGossipKind;
}
pub fn offer(
    id_arg: js.Number,
    kind_arg: js.String,
    fork_arg: js.Number,
    digest_arg: js.Number,
    peer_arg: js.String,
    context_arg: js.String,
    data_arg: js.Uint8Array,
    slot_arg: js.Number,
    latest_arg: js.Number,
) !js.Boolean {
    const id = try id_arg.toU32Exact();
    const kind = try parseKind(kind_arg);
    const fork = std.enums.fromInt(GossipQueue.ForkSeq, try fork_arg.toU32Exact()) orelse return error.InvalidFork;
    var digest: [4]u8 = undefined;
    std.mem.writeInt(u32, &digest, try digest_arg.toU32Exact(), .big);
    const peer = try peerKey(peer_arg);
    var context_buffer: [GossipQueue.policy.receipt_max + 2]u8 = undefined;
    const context = try context_arg.toSlice(&context_buffer);
    if (context.len > GossipQueue.policy.receipt_max) return error.InvalidGossipReceipt;
    const bytes = try data_arg.toSlice();
    const slot = try slot_arg.toSafeInteger();
    const latest = try latest_arg.toSafeInteger();
    lock.lockUncancelable(js.io());
    defer lock.unlock(js.io());
    const q = lookup(id, false) catch return js.Boolean.from(false);
    const now = nowMs();
    q.queue.expire(now);
    const accepted = try q.queue.enqueue(.{
        .kind = kind,
        .fork = fork,
        .fork_digest = digest,
        .peer = peer,
        .receipt = context,
        .ssz_bytes = bytes,
        .deadline_ms = now + 30_000,
    }, .{
        .now_ms = now,
        .current_slot = slot,
        .current_slot_with_gossip_disparity = latest,
    });
    const wake = accepted and !q.signalled;
    q.signalled = q.signalled or wake;
    return js.Boolean.from(wake);
}
fn copyBytes(bytes: []const u8) !napi.Value {
    const array = try js.Uint8Array.alloc(bytes.len);
    @memcpy(try array.toSlice(), bytes);
    return array.val;
}
fn tokenValue(token: GossipQueue.Token) napi.Value {
    return js.BigInt.from((@as(u64, token.generation) << 16) | token.index).toValue();
}
fn parseToken(value: js.BigInt) !GossipQueue.Token {
    const encoded = try value.toU64Exact();
    return .{ .index = @truncate(encoded), .generation = encoded >> 16 };
}
const Check = struct {
    token: GossipQueue.Token,
    peer: GossipQueue.Peer,
    kind: GossipQueue.Kind,
    slot: u64,
    root: [32]u8,
    parent: ?[32]u8,
    payload: bool,
};
const Delivery = struct {
    token: GossipQueue.Token,
    context: []const u8,
    data: []const u8,
    slot: ?u64,
    queued_ms: u64,
    group: ?GossipQueue.AttestationDataBytes,
};
const Selection = struct {
    messages: [GossipQueue.batch_max]Delivery = undefined,
    batch: GossipQueue.Batch = .{},
    delay: i64 = -1,
    blocked: bool = false,

    fn release(self: *Selection) void {
        for (self.messages[0..self.batch.len]) |message| {
            alloc.free(message.context);
            alloc.free(message.data);
        }
    }
};
pub fn checks(id_arg: js.Number, slot_arg: js.Number) !js.Array {
    const id = try id_arg.toU32Exact();
    const slot = try slot_arg.toSafeInteger();
    var rows: [GossipQueue.batch_max]Check = undefined;
    const count_checks = blk: {
        lock.lockUncancelable(js.io());
        defer lock.unlock(js.io());
        const q = try lookup(id, true);
        q.signalled = false;
        const queue = &q.queue;
        const now = nowMs();
        queue.maintain(now, slot);
        const batch = queue.claimChecks(now, GossipQueue.batch_max);
        for (batch.tokens[0..batch.len], 0..) |token, i| {
            const c = queue.get(token).?;
            rows[i] = .{
                .token = token,
                .peer = c.peer,
                .kind = c.kind,
                .slot = c.metadata.slot.?,
                .root = c.metadata.root.?,
                .parent = c.metadata.parent_hash,
                .payload = c.metadata.payload_present,
            };
        }
        break :blk batch.len;
    };
    errdefer {
        lock.lockUncancelable(js.io());
        defer lock.unlock(js.io());
        if (lookup(id, true)) |q| {
            for (rows[0..count_checks]) |check| if (q.queue.get(check.token)) |cell| {
                if (cell.state == .checking) q.queue.cancel(cell);
            };
        } else |_| {}
    }
    const env = js.env();
    const result = try env.createArrayWithLength(count_checks);
    for (rows[0..count_checks], 0..) |check, i| {
        const obj = try env.createObject();
        try obj.setNamedProperty("token", tokenValue(check.token));
        try obj.setNamedProperty("peerId", try env.createStringUtf8(std.mem.sliceTo(&check.peer, 0)));
        try obj.setNamedProperty("kind", try env.createStringUtf8(@tagName(check.kind)));
        try obj.setNamedProperty("slot", js.Number.from(check.slot).val);
        try obj.setNamedProperty("root", try copyBytes(&check.root));
        try obj.setNamedProperty("parentBlockHash", if (check.parent) |v| try copyBytes(&v) else try env.getNull());
        try obj.setNamedProperty("payloadPresent", js.Boolean.from(check.payload).val);
        try result.setElement(@intCast(i), obj);
    }
    return .{ .val = result };
}

const Classification = struct { token: GossipQueue.Token, decision: GossipQueue.Decision };

fn select(id: u32, ordinary: bool, decisions: []const Classification, result: *Selection) !void {
    lock.lockUncancelable(js.io());
    defer lock.unlock(js.io());
    const queue = &(try lookup(id, true)).queue;
    const now = nowMs();
    queue.expire(now);
    for (decisions) |item| _ = queue.classify(item.token, item.decision);
    result.batch = queue.claimDemand(now, .{ .items = GossipQueue.batch_max, .bytes = 8 * 1024 * 1024, .ordinary = ordinary });
    for (result.batch.tokens[0..result.batch.len], 0..) |token, i| {
        const c = queue.get(token).?;
        const buffers = queue.take(token);
        result.messages[i] = .{
            .token = token,
            .context = buffers.receipt,
            .data = buffers.ssz_bytes,
            .slot = c.metadata.slot,
            .queued_ms = now -| c.queued_ms,
            .group = c.metadata.group,
        };
    }
    queue.finish(&result.batch);
    const ready = queue.readiness();
    result.blocked = !ordinary and ready.ordinary;
    if (queue.pending() or ready.checks or ready.urgent or (ordinary and ready.ordinary)) {
        result.delay = 0;
    } else if (queue.deadline()) |deadline| result.delay = @intCast(deadline -| now);
}
pub fn drain(id_arg: js.Number, ready_arg: js.Boolean, tokens_arg: js.BigUint64Array, decisions_arg: js.Uint8Array) !js.Value {
    const id = try id_arg.toU32Exact();
    const tokens = try tokens_arg.toSlice();
    const decisions = try decisions_arg.toSlice();
    if (tokens.len != decisions.len or tokens.len > GossipQueue.batch_max) return error.InvalidGossipCheckBatch;
    var batch: [GossipQueue.batch_max]Classification = undefined;
    for (tokens, decisions, batch[0..tokens.len]) |token, decision, *item| item.* = .{
        .token = .{ .index = @truncate(token), .generation = token >> 16 },
        .decision = std.enums.fromInt(GossipQueue.Decision, decision) orelse return error.InvalidGossipCheckDecision,
    };
    var selection: Selection = .{};
    try select(id, try ready_arg.toBool(), batch[0..tokens.len], &selection);
    defer selection.release();
    errdefer {
        lock.lockUncancelable(js.io());
        defer lock.unlock(js.io());
        if (lookup(id, true)) |q| {
            for (selection.batch.tokens[0..selection.batch.len]) |token| if (q.queue.get(token)) |_| q.queue.retire(token);
        } else |_| {}
    }
    const env = js.env();
    const out = try env.createObject();
    const jobs = try env.createArrayWithLength(selection.batch.job_count);
    for (selection.batch.jobs[0..selection.batch.job_count], 0..) |job, j| {
        const messages = try env.createArrayWithLength(job.len);
        for (selection.messages[job.start..][0..job.len], 0..) |message, i| {
            const obj = try env.createObject();
            try obj.setNamedProperty("token", tokenValue(message.token));
            try obj.setNamedProperty("data", try copyBytes(message.data));
            try obj.setNamedProperty("context", try env.createStringUtf8(message.context));
            try obj.setNamedProperty("slot", if (message.slot) |slot| js.Number.from(slot).val else try env.getNull());
            try obj.setNamedProperty("queueSeconds", js.Number.from(@as(f64, @floatFromInt(message.queued_ms)) / 1000).val);
            try obj.setNamedProperty("group", if (message.group) |v| try copyBytes(&v) else try env.getNull());
            try messages.setElement(@intCast(i), obj);
        }
        try jobs.setElement(@intCast(j), messages);
    }
    try out.setNamedProperty("blocked", js.Boolean.from(selection.blocked).val);
    try out.setNamedProperty("jobs", jobs);
    try out.setNamedProperty("delay", js.Number.from(selection.delay).val);
    return .{ .val = out };
}
pub fn complete(id_arg: js.Number, handle: js.BigInt, skipped_arg: ?js.Boolean) !js.Boolean {
    const id = try id_arg.toU32Exact();
    const token = try parseToken(handle);
    const skipped = if (skipped_arg) |arg| try arg.toBool() else false;
    lock.lockUncancelable(js.io());
    defer lock.unlock(js.io());
    const q = lookup(id, true) catch return js.Boolean.from(false);
    return js.Boolean.from(q.queue.complete(token, nowMs(), skipped));
}
pub fn notify(id_arg: js.Number, root_arg: js.Uint8Array) !void {
    const id = try id_arg.toU32Exact();
    const root = try root_arg.toSlice();
    if (root.len != 32) return error.InvalidBlockRoot;
    lock.lockUncancelable(js.io());
    defer lock.unlock(js.io());
    (try lookup(id, true)).queue.notifyBlock(root[0..32].*);
}
pub fn setPeerFatal(id_arg: js.Number, peer_arg: js.String, fatal_arg: js.Boolean) !void {
    const id = try id_arg.toU32Exact();
    const peer = try peerKey(peer_arg);
    const fatal = try fatal_arg.toBool();
    lock.lockUncancelable(js.io());
    defer lock.unlock(js.io());
    (try lookup(id, true)).queue.setPeerFatal(peer, fatal);
}
pub fn dropQueued(id_arg: js.Number) !void {
    const id = try id_arg.toU32Exact();
    lock.lockUncancelable(js.io());
    defer lock.unlock(js.io());
    (try lookup(id, true)).queue.dropQueued();
}
const Snapshot = struct { context: []u8, data: []u8 };
fn freeSnapshot(list: *std.ArrayList(Snapshot)) void {
    for (list.items) |item| {
        alloc.free(item.context);
        alloc.free(item.data);
    }
    list.deinit(alloc);
}
fn snapshot(id: u32, kind: GossipQueue.Kind) !std.ArrayList(Snapshot) {
    lock.lockUncancelable(js.io());
    defer lock.unlock(js.io());
    const queue = &(try lookup(id, true)).queue;
    var list: std.ArrayList(Snapshot) = .empty;
    errdefer freeSnapshot(&list);
    const queued = queue.queues[@backingInt(kind)][@backingInt(GossipQueue.State.queued)];
    try list.ensureTotalCapacity(alloc, queued.len);
    var index = queued.head_index;
    for (0..queued.len) |_| {
        const cell = &queue.cells[index];
        index = cell.state_link.next_index;
        if (!queue.queuedForDelivery(cell)) continue;
        const context = try alloc.dupe(u8, cell.receipt);
        errdefer alloc.free(context);
        list.appendAssumeCapacity(.{ .context = context, .data = try alloc.dupe(u8, cell.ssz_bytes) });
    }
    return list;
}
pub fn dump(id_arg: js.Number, kind_arg: js.String) !js.Array {
    const kind = try parseKind(kind_arg);
    var list = try snapshot(try id_arg.toU32Exact(), kind);
    defer freeSnapshot(&list);
    const env = js.env();
    const result = try env.createArrayWithLength(list.items.len);
    for (list.items, 0..) |item, i| {
        const obj = try env.createObject();
        try obj.setNamedProperty("context", try env.createStringUtf8(item.context));
        try obj.setNamedProperty("data", try copyBytes(item.data));
        try result.setElement(@intCast(i), obj);
    }
    return .{ .val = result };
}

pub fn stats(id_arg: js.Number) !js.Value {
    const id = try id_arg.toU32Exact();
    const Row = struct { queued: usize, executing: usize, keys: usize, drops: std.EnumArray(GossipQueue.DropReason, u64), waits: std.EnumArray(GossipQueue.WaitFor, GossipQueue.WaitStats) };
    var rows: [GossipQueue.policy.kind_count]Row = undefined;
    const ages = blk: {
        lock.lockUncancelable(js.io());
        defer lock.unlock(js.io());
        const queue = &(try lookup(id, true)).queue;
        const groups = &queue.groups;
        const key_count = groups.ready.len + groups.timer_count;
        for (std.enums.values(GossipQueue.Kind), 0..) |kind, k| {
            rows[k] = .{
                .queued = queue.queues[k][@backingInt(GossipQueue.State.queued)].len,
                .executing = queue.executing_items[k],
                .keys = if (kind == .beacon_attestation) key_count else 1,
                .drops = queue.drops[k],
                .waits = queue.wait_stats[k],
            };
        }
        const now = nowMs();
        const ages = try alloc.alloc(u32, key_count);
        var index = groups.ready.head_index;
        for (ages[0..groups.ready.len]) |*age| {
            const group = &groups.rows[index];
            age.* = std.math.lossyCast(u32, now -| group.created_ms);
            index = group.link.next_index;
        }
        for (ages[groups.ready.len..], groups.timers[0..groups.timer_count]) |*age, i| {
            age.* = std.math.lossyCast(u32, now -| groups.rows[i].created_ms);
        }
        break :blk ages;
    };
    defer alloc.free(ages);
    const env = js.env();
    const topics = try env.createObject();
    inline for (@typeInfo(GossipQueue.Kind).@"enum".field_names, 0..) |topic, k| {
        const obj = try env.createObject();
        inline for (.{ "queued", "executing", "keys" }) |name| try obj.setNamedProperty(name, js.Number.from(@field(rows[k], name)).val);
        const drops = try env.createObject();
        inline for (comptime std.enums.values(GossipQueue.DropReason)) |r| try drops.setNamedProperty(@tagName(r), js.Number.from(rows[k].drops.get(r)).val);
        try obj.setNamedProperty("drops", drops);
        inline for (std.enums.values(GossipQueue.WaitFor)) |target| {
            const waits = try env.createObject();
            const stats_row = rows[k].waits.get(target);
            inline for (.{ "current", "entered", "resolved", "limited", "expired" }) |name| try waits.setNamedProperty(name, js.Number.from(@field(stats_row, name)).val);
            try waits.setNamedProperty("resolveSeconds", js.Number.from(@as(f64, @floatFromInt(stats_row.resolve_ms)) / 1000).val);
            try waits.setNamedProperty("expireSeconds", js.Number.from(@as(f64, @floatFromInt(stats_row.expire_ms)) / 1000).val);
            try obj.setNamedProperty(@tagName(target), waits);
        }
        try topics.setNamedProperty(topic, obj);
    }
    const js_ages = try js.Uint32Array.alloc(ages.len);
    @memcpy(try js_ages.toSlice(), ages);
    const out = try env.createObject();
    try out.setNamedProperty("topics", topics);
    try out.setNamedProperty("keyAgeMs", js_ages.val);
    return .{ .val = out };
}
