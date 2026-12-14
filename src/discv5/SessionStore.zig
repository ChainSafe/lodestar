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
challenges: []?ChallengeEntry,
challenge_count: usize = 0,
oldest_challenge_ms: ?u64 = null,
oldest_session_ms: ?u64 = null,

pub const InitError = std.mem.Allocator.Error || error{InvalidCapacity};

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

// Never grows but churns for life; tombstones would turn every miss into a full-capacity probe.
const SessionMap = std.array_hash_map.Auto(types.Endpoint, SessionEntry);

const ChallengeEntry = struct {
    peer: types.Endpoint,
    value: Challenge,
};

const SessionStore = @This();

pub fn init(
    self: *SessionStore,
    allocator: std.mem.Allocator,
    session_capacity: usize,
    challenge_capacity: usize,
) InitError!void {
    if (session_capacity == 0 or session_capacity > session_capacity_max)
        return error.InvalidCapacity;
    if (challenge_capacity == 0 or challenge_capacity > challenge_capacity_max)
        return error.InvalidCapacity;

    var sessions: SessionMap = .empty;
    // Growing allocates entries and index separately; a failed index allocation keeps the entries.
    errdefer sessions.deinit(allocator);
    try sessions.ensureTotalCapacity(allocator, session_capacity);
    const challenges = try allocator.alloc(?ChallengeEntry, challenge_capacity);

    @memset(challenges, null);
    self.* = .{
        .sessions = sessions,
        .session_capacity = @intCast(session_capacity),
        .challenges = challenges,
    };
}

pub fn deinit(self: *SessionStore, allocator: std.mem.Allocator) void {
    for (self.sessions.values()) |*entry| clearSession(entry);
    self.sessions.deinit(allocator);
    allocator.free(self.challenges);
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
    var oldest: usize = 0;
    for (self.challenges, 0..) |entry, index| {
        const stored = entry orelse {
            oldest = index;
            break;
        };
        if (stored.value.sent_at_ms < self.challenges[oldest].?.value.sent_at_ms)
            oldest = index;
    }
    if (self.challenges[oldest] == null) self.challenge_count += 1;
    self.challenges[oldest] = .{
        .peer = peer,
        .value = .{ .data = data.*, .sent_at_ms = now_ms, .known = known },
    };
    self.oldest_challenge_ms = @min(self.oldest_challenge_ms orelse now_ms, now_ms);
    return true;
}

pub fn getChallenge(self: *const SessionStore, peer: types.Endpoint) ?Challenge {
    const index = self.findChallenge(peer) orelse return null;
    return self.challenges[index].?.value;
}

/// Charges a pending challenge before verification, without refreshing its lifetime.
/// The caller must have checked that the challenge is live.
pub fn useChallengeAttempt(self: *SessionStore, peer: types.Endpoint) void {
    const index = self.findChallenge(peer) orelse unreachable;
    const stored = &self.challenges[index].?.value;
    std.debug.assert(stored.attempts_remaining > 0);
    stored.attempts_remaining -= 1;
    if (stored.attempts_remaining == 0) self.removeChallenge(peer);
}

pub fn expireChallenges(self: *SessionStore, now_ms: u64, timeout_ms: u64) usize {
    if (!expiredAt(self.oldest_challenge_ms orelse return 0, now_ms, timeout_ms)) return 0;
    var expired: usize = 0;
    self.oldest_challenge_ms = null;
    for (self.challenges) |*slot| {
        const stored = slot.* orelse continue;
        if (!expiredAt(stored.value.sent_at_ms, now_ms, timeout_ms)) {
            self.oldest_challenge_ms = @min(self.oldest_challenge_ms orelse stored.value.sent_at_ms, stored.value.sent_at_ms);
            continue;
        }
        slot.* = null;
        expired += 1;
    }
    self.challenge_count -= expired;
    return expired;
}

pub fn expireSessions(self: *SessionStore, now_ms: u64, timeout_ms: u64) usize {
    if (!expiredAt(self.oldest_session_ms orelse return 0, now_ms, timeout_ms)) return 0;
    var expired: usize = 0;
    self.oldest_session_ms = null;
    // Backwards, so each swap-remove moves in an entry that was already checked.
    var index = self.sessions.count();
    while (index > 0) {
        index -= 1;
        const last_used_ms = self.sessions.values()[index].last_used_ms;
        if (!expiredAt(last_used_ms, now_ms, timeout_ms)) {
            self.oldest_session_ms = @min(self.oldest_session_ms orelse last_used_ms, last_used_ms);
            continue;
        }
        self.removeSessionAt(index);
        expired += 1;
    }
    return expired;
}

/// Cached lower bounds can wake early after a refresh or removal; expiry recomputes them.
pub fn nextDeadlineMs(
    self: *const SessionStore,
    challenge_timeout_ms: u64,
    session_idle_timeout_ms: u64,
) ?u64 {
    var next: ?u64 = null;
    if (self.oldest_challenge_ms) |oldest| next = oldest +| challenge_timeout_ms;
    if (self.oldest_session_ms) |oldest| {
        const deadline = oldest +| session_idle_timeout_ms;
        next = @min(next orelse deadline, deadline);
    }
    return next;
}

fn findChallenge(self: *const SessionStore, peer: types.Endpoint) ?usize {
    for (self.challenges, 0..) |entry, index| {
        if (entry) |stored| if (stored.peer.eql(&peer)) return index;
    }
    return null;
}

pub fn removeChallenge(self: *SessionStore, peer: types.Endpoint) void {
    const index = self.findChallenge(peer) orelse return;
    self.challenges[index] = null;
    self.challenge_count -= 1;
    if (self.challenge_count == 0) self.oldest_challenge_ms = null;
}

fn evictOldestSession(self: *SessionStore) void {
    const values = self.sessions.values();
    std.debug.assert(values.len > 0);
    var oldest: usize = 0;
    for (values[1..], 1..) |entry, index| {
        if (entry.last_used_ms < values[oldest].last_used_ms) oldest = index;
    }
    self.removeSessionAt(oldest);
    if (self.sessions.count() == 0) self.oldest_session_ms = null;
}

fn removeSessionAt(self: *SessionStore, index: usize) void {
    clearSession(&self.sessions.values()[index]);
    self.sessions.swapRemoveAt(index);
    // Swap-removal copies the last entry into `index` and leaves its keys in the vacated slot.
    std.crypto.secureZero(u8, std.mem.asBytes(&self.sessions.values().ptr[self.sessions.count()]));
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
    std.debug.assert(@sizeOf(ChallengeEntry) <= 208);
    std.debug.assert(@sizeOf(SessionStore) <= 104);
}

test {
    _ = @import("session_store_test.zig");
}
