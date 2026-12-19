//! Session keys and the WHOAREYOU challenges this node sent, per Endpoint
//!
//! spec: https://github.com/ethereum/network-specs/blob/277ceb399c15df86efb17d51eb58200c26879784/discv5/discv5-theory.md?plain=1#L196-L214

const std = @import("std");
const types = @import("types.zig");
const constants = @import("wire/constants.zig");

pub const session_capacity_max: usize = 2_048;
pub const challenge_capacity_max: usize = 4096;
pub const first_nonce_counter: u32 = 1;

sessions: SessionMap,
session_capacity: u32,
/// Pending challenges, swap-removed.
challenges: std.ArrayList(Challenge),
challenge_timeout_ms: u64,
session_idle_timeout_ms: u64,
oldest_challenge_ms: ?u64 = null,
oldest_session_ms: ?u64 = null,

pub const InitError = std.mem.Allocator.Error || error{ InvalidCapacity, InvalidTimeout };

pub const Config = struct {
    session_capacity: usize,
    challenge_capacity: usize,
    challenge_timeout_ms: u64,
    session_idle_timeout_ms: u64,
};

pub const Session = struct {
    read_key: [16]u8,
    write_key: [16]u8,
    nonce_counter: u32 = 0,
};

pub const Outbound = struct {
    write_key: [16]u8,
    nonce: [constants.nonce_size]u8,
};

pub const KnownIdentity = struct {
    sequence: u64,
    public_key: [33]u8,
};

pub const Challenge = struct {
    peer: types.Endpoint,
    data: [constants.whoareyou_packet_size]u8,
    attempts_remaining: u8 = 3,
    sent_at_ms: u64,
    /// What the engine knew about the peer when it issued the challenge. Verification uses this
    /// instead of consulting routing later.
    known: ?KnownIdentity,
};

pub const SessionEntry = struct {
    value: Session,
    alternate_read_key: ?[16]u8 = null,
    last_used_ms: u64,
};

const SessionMap = std.array_hash_map.Auto(types.Endpoint, SessionEntry);

const SessionStore = @This();

pub fn init(self: *SessionStore, allocator: std.mem.Allocator, config: Config) InitError!void {
    if (config.challenge_timeout_ms == 0 or config.session_idle_timeout_ms == 0)
        return error.InvalidTimeout;
    if (config.session_capacity == 0 or config.session_capacity > session_capacity_max)
        return error.InvalidCapacity;
    if (config.challenge_capacity == 0 or config.challenge_capacity > challenge_capacity_max)
        return error.InvalidCapacity;

    var sessions: SessionMap = .empty;
    errdefer sessions.deinit(allocator);
    try sessions.ensureTotalCapacity(allocator, config.session_capacity);
    self.* = .{
        .sessions = sessions,
        .session_capacity = @intCast(config.session_capacity),
        .challenges = try .initCapacity(allocator, config.challenge_capacity),
        .challenge_timeout_ms = config.challenge_timeout_ms,
        .session_idle_timeout_ms = config.session_idle_timeout_ms,
    };
}

pub fn deinit(self: *SessionStore, allocator: std.mem.Allocator) void {
    for (self.sessions.values()) |*entry| clearSession(entry);
    self.sessions.deinit(allocator);
    self.challenges.deinit(allocator);
    self.* = undefined;
}

pub fn hasSession(self: *const SessionStore, peer: types.Endpoint) bool {
    return self.sessions.contains(peer);
}

/// The pointer is valid until the store is next mutated.
pub fn get(self: *const SessionStore, peer: types.Endpoint) ?*const SessionEntry {
    return self.sessions.getPtr(peer);
}

/// Marks the `peer`'s session as recently used.
pub fn refresh(self: *SessionStore, peer: types.Endpoint, now_ms: u64) bool {
    const stored = self.sessions.getPtr(peer) orelse return false;
    stored.last_used_ms = now_ms;
    return true;
}

/// Returns the key and nonce for an outgoing message.
pub fn outbound(
    self: *SessionStore,
    peer: types.Endpoint,
    random_tail: *const [8]u8,
    now_ms: u64,
) ?Outbound {
    const stored = self.sessions.getPtr(peer) orelse return null;
    // Unique counter to add entropy to the nonce. This realistically never wraps; we need 4b packets sent to a peer for that
    const counter = stored.value.nonce_counter +% 1;
    const nonce = makeNonce(counter, random_tail);
    stored.value.nonce_counter = counter;
    stored.last_used_ms = now_ms;
    return .{ .write_key = stored.value.write_key, .nonce = nonce };
}

/// Retains the preceding read key until replacement or session expiry. Crossed handshakes may
/// select different write generations at each endpoint, so receiving never promotes old keys.
pub fn install(
    self: *SessionStore,
    peer: types.Endpoint,
    active: *const Session,
    now_ms: u64,
) void {
    if (self.sessions.getPtr(peer)) |stored| {
        const counter = if (std.mem.eql(u8, &stored.value.write_key, &active.write_key))
            @max(stored.value.nonce_counter, active.nonce_counter)
        else
            active.nonce_counter;
        if (!std.mem.eql(u8, &stored.value.read_key, &active.read_key)) {
            if (stored.alternate_read_key) |*key| std.crypto.secureZero(u8, key);
            stored.alternate_read_key = stored.value.read_key;
        }
        std.crypto.secureZero(u8, std.mem.asBytes(&stored.value));
        stored.value = active.*;
        stored.value.nonce_counter = counter;
        stored.last_used_ms = now_ms;
    } else {
        if (self.sessions.count() == self.session_capacity) self.evictOldestSession();
        self.sessions.putAssumeCapacityNoClobber(peer, .{
            .value = active.*,
            .last_used_ms = now_ms,
        });
    }
    self.oldest_session_ms = @min(self.oldest_session_ms orelse now_ms, now_ms);
}

/// Stores a challenge for `peer` unless one is already pending. When the cache is full, the
/// oldest challenge is evicted.
pub fn putChallenge(
    self: *SessionStore,
    peer: types.Endpoint,
    data: *const [constants.whoareyou_packet_size]u8,
    known: ?KnownIdentity,
    now_ms: u64,
) bool {
    if (self.findChallenge(peer) != null) return false;
    const challenge: Challenge = .{ .peer = peer, .data = data.*, .sent_at_ms = now_ms, .known = known };
    self.challenges.appendBounded(challenge) catch {
        var oldest = &self.challenges.items[0];
        for (self.challenges.items[1..]) |*stored| {
            if (stored.sent_at_ms < oldest.sent_at_ms) oldest = stored;
        }
        oldest.* = challenge;
    };
    self.oldest_challenge_ms = @min(self.oldest_challenge_ms orelse now_ms, now_ms);
    return true;
}

pub fn expireChallenges(self: *SessionStore, now_ms: u64) usize {
    if (!expiredAt(self.oldest_challenge_ms orelse return 0, now_ms, self.challenge_timeout_ms)) return 0;
    var expired: usize = 0;
    self.oldest_challenge_ms = null;
    var index = self.challenges.items.len;
    while (index > 0) {
        index -= 1;
        const sent_at_ms = self.challenges.items[index].sent_at_ms;
        if (!expiredAt(sent_at_ms, now_ms, self.challenge_timeout_ms)) {
            self.oldest_challenge_ms = @min(self.oldest_challenge_ms orelse sent_at_ms, sent_at_ms);
            continue;
        }
        self.removeChallenge(&self.challenges.items[index]);
        expired += 1;
    }
    return expired;
}

pub fn expireSessions(self: *SessionStore, now_ms: u64) usize {
    if (!expiredAt(self.oldest_session_ms orelse return 0, now_ms, self.session_idle_timeout_ms)) return 0;
    var expired: usize = 0;
    self.oldest_session_ms = null;
    var index = self.sessions.count();
    while (index > 0) {
        index -= 1;
        const last_used_ms = self.sessions.values()[index].last_used_ms;
        if (!expiredAt(last_used_ms, now_ms, self.session_idle_timeout_ms)) {
            self.oldest_session_ms = @min(self.oldest_session_ms orelse last_used_ms, last_used_ms);
            continue;
        }
        clearSession(&self.sessions.values()[index]);
        self.sessions.swapRemoveAt(index);
        expired += 1;
    }
    return expired;
}

/// Cached lower bounds can wake early after a refresh or removal; expiry recomputes them.
pub fn nextDeadlineMs(self: *const SessionStore) ?u64 {
    var next: ?u64 = null;
    if (self.oldest_challenge_ms) |oldest| next = oldest +| self.challenge_timeout_ms;
    if (self.oldest_session_ms) |oldest| {
        const deadline = oldest +| self.session_idle_timeout_ms;
        next = @min(next orelse deadline, deadline);
    }
    return next;
}

pub fn findChallenge(self: *SessionStore, peer: types.Endpoint) ?*Challenge {
    for (self.challenges.items) |*entry| {
        if (entry.peer.eql(&peer)) return entry;
    }
    return null;
}

/// Moves the last pending challenge into `entry`, so pointers from `findChallenge` are invalid
/// after any removal.
pub fn removeChallenge(self: *SessionStore, entry: *Challenge) void {
    _ = self.challenges.swapRemove(@as([*]Challenge, @ptrCast(entry)) - self.challenges.items.ptr);
    if (self.challenges.items.len == 0) self.oldest_challenge_ms = null;
}

fn evictOldestSession(self: *SessionStore) void {
    var iterator = self.sessions.iterator();
    var oldest = iterator.next().?;
    while (iterator.next()) |entry| {
        if (entry.value_ptr.last_used_ms < oldest.value_ptr.last_used_ms) oldest = entry;
    }
    const key = oldest.key_ptr.*;
    clearSession(oldest.value_ptr);
    const removed = self.sessions.swapRemove(key);
    std.debug.assert(removed);
    if (self.sessions.count() == 0) self.oldest_session_ms = null;
}

pub fn makeNonce(counter: u32, random_tail: *const [8]u8) [constants.nonce_size]u8 {
    var nonce: [constants.nonce_size]u8 = undefined;
    std.mem.writeInt(u32, nonce[0..4], counter, .big);
    @memcpy(nonce[4..], random_tail);
    return nonce;
}

fn expiredAt(start_ms: u64, now_ms: u64, timeout_ms: u64) bool {
    return now_ms >= start_ms +| timeout_ms;
}

fn clearSession(entry: *SessionEntry) void {
    std.crypto.secureZero(u8, std.mem.asBytes(&entry.value));
    if (entry.alternate_read_key) |*key| std.crypto.secureZero(u8, key);
    entry.alternate_read_key = null;
}

comptime {
    std.debug.assert(@sizeOf(SessionEntry) <= 128);
    std.debug.assert(@sizeOf(Challenge) <= 208);
    std.debug.assert(@sizeOf(SessionStore) <= 128);
}

test {
    _ = @import("session_store_test.zig");
}
