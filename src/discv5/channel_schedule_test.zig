const std = @import("std");
const Channel = @import("Channel.zig");
const enr = @import("identity/enr.zig");
const support = @import("test_support.zig");
const types = @import("types.zig");
const constants = @import("wire/constants.zig");
const packet = @import("wire/packet.zig");

const Datagram = struct {
    bytes: [constants.packet_size_max]u8 = undefined,
    length: u16 = 0,

    fn slice(self: *const Datagram) []const u8 {
        return self.bytes[0..self.length];
    }
};

const Pair = struct {
    nodes: [2]Channel,
    randoms: [2]std.Random.DefaultCsprng,
    records: [2]enr.Record,
    scratch: Channel.Scratch = .{},
    challenges: [2][constants.whoareyou_packet_size]u8,
    handshakes: [2]Datagram = .{ .{}, .{} },
    replies: [2]Datagram = .{ .{}, .{} },

    fn init(self: *Pair) !void {
        self.* = .{
            .nodes = undefined,
            .randoms = .{ .init(support.seed(1)), .init(support.seed(2)) },
            .records = undefined,
            .challenges = undefined,
        };
        for (0..2) |index| {
            const key = try support.keyPair(@intCast(0x11 + index * 0x11));
            self.records[index] = try enr.Record.initTrusted(&key, 1, support.loopback(@intCast(index + 1), @intCast(9_001 + index)));
        }
        try self.nodes[0].init(std.testing.allocator, try support.keyPair(0x11), self.records[0], support.channelConfig());
        errdefer self.nodes[0].deinit(std.testing.allocator);
        try self.nodes[1].init(std.testing.allocator, try support.keyPair(0x22), self.records[1], support.channelConfig());
        errdefer self.nodes[1].deinit(std.testing.allocator);
        for (0..2) |sender| {
            const recipient = 1 - sender;
            var cold: Datagram = .{};
            const sealed = try self.nodes[sender].seal(&cold.bytes, self.peer(recipient), "request", self.randoms[sender].random(), 1);
            const decoded_cold = try packet.decode(cold.bytes[0..sealed.packet_length], &self.nodes[recipient].local_record.node_id, &self.scratch.associated_data);
            try std.testing.expect(decoded_cold.form == .message);
            try std.testing.expect(self.nodes[recipient].openOrdinary(&decoded_cold, self.peer(sender).address, 1, &self.scratch) == null);
            var challenge: Datagram = .{};
            challenge.length = try self.nodes[recipient].challenge(&challenge.bytes, self.peer(sender), &decoded_cold.nonce, null, self.randoms[recipient].random(), 1);
            const decoded_who = try packet.decode(challenge.slice(), &self.nodes[sender].local_record.node_id, &self.scratch.associated_data);
            try std.testing.expect(decoded_who.form == .whoareyou);
            self.challenges[sender] = decoded_who.associated_data[0..constants.whoareyou_packet_size].*;
        }
    }

    fn deinit(self: *Pair) void {
        for (&self.nodes) |*node| node.deinit(std.testing.allocator);
    }

    fn peer(self: *const Pair, index: usize) types.Endpoint {
        return support.endpoint(&self.records[index]);
    }

    fn advance(self: *Pair, sender: usize, step: u8, now_ms: u64) !void {
        const recipient = 1 - sender;
        switch (step) {
            0 => {
                const sealed = try self.nodes[sender].answerChallenge(&self.handshakes[sender].bytes, .{
                    .peer = self.peer(recipient),
                    .remote_public_key = &self.records[recipient].public_key,
                    .plaintext = if (sender == 0) "request A" else "request B",
                    .challenge_data = &self.challenges[sender],
                    .enr_sequence = 0,
                    .random = self.randoms[sender].random(),
                    .now_ms = now_ms,
                });
                self.handshakes[sender].length = sealed.packet_length;
            },
            1 => {
                const decoded = try packet.decode(self.handshakes[sender].slice(), &self.nodes[recipient].local_record.node_id, &self.scratch.associated_data);
                const received = self.nodes[recipient].receiveHandshake(&decoded, self.nodes[recipient].liveChallenge(self.peer(sender), now_ms).?, now_ms, &self.scratch);
                try std.testing.expect(received == .authenticated);
                try std.testing.expectEqualSlices(u8, if (sender == 0) "request A" else "request B", received.authenticated.plaintext);
                const sealed = try self.nodes[recipient].sealEstablished(&self.replies[sender].bytes, self.peer(sender), if (sender == 0) "response A" else "response B", self.randoms[recipient].random(), now_ms);
                self.replies[sender].length = sealed.packet_length;
            },
            2 => {
                const decoded = try packet.decode(self.replies[sender].slice(), &self.nodes[sender].local_record.node_id, &self.scratch.associated_data);
                const received = self.nodes[sender].openOrdinary(&decoded, self.peer(recipient).address, now_ms, &self.scratch).?;
                try std.testing.expectEqualSlices(u8, if (sender == 0) "response A" else "response B", received.plaintext);
            },
            else => unreachable,
        }
    }
};

test "crossed cold handshakes and delayed replies authenticate in every bounded ordering" {
    var schedules: usize = 0;
    for (0..4) |first| {
        for (first + 1..5) |second| {
            for (second + 1..6) |third| {
                var pair: Pair = undefined;
                try pair.init();
                defer pair.deinit();
                var steps = [_]u8{ 0, 0 };
                for (0..6) |position| {
                    const sender: usize = if (position == first or position == second or position == third) 0 else 1;
                    try pair.advance(sender, steps[sender], position + 2);
                    steps[sender] += 1;
                }
                for (0..2) |sender| {
                    const recipient = 1 - sender;
                    try std.testing.expectEqual(@as(usize, 0), pair.nodes[sender].sessions.challenges.items.len);
                    var ordinary: Datagram = .{};
                    const sealed = try pair.nodes[sender].sealEstablished(&ordinary.bytes, pair.peer(recipient), "still connected", pair.randoms[sender].random(), 10);
                    const decoded = try packet.decode(ordinary.bytes[0..sealed.packet_length], &pair.nodes[recipient].local_record.node_id, &pair.scratch.associated_data);
                    const received = pair.nodes[recipient].openOrdinary(&decoded, pair.peer(sender).address, 10, &pair.scratch).?;
                    try std.testing.expectEqualSlices(u8, "still connected", received.plaintext);
                }
                schedules += 1;
            }
        }
    }
    try std.testing.expectEqual(@as(usize, 20), schedules);
}

test "invalid crossed handshake preserves both read generations for a genuine retry" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    pair.nodes[1].sessions.install(pair.peer(0), &.{
        .read_key = @as([16]u8, @splat(0xA1)),
        .write_key = @as([16]u8, @splat(0xA2)),
    }, 1);
    try pair.advance(0, 0, 2);
    try pair.advance(1, 0, 3);
    const current_key = pair.nodes[1].sessions.get(pair.peer(0)).?.value.read_key;
    const alternate_key = pair.nodes[1].sessions.get(pair.peer(0)).?.alternate_read_key.?;
    pair.handshakes[0].bytes[pair.handshakes[0].length - 1] ^= 1;
    const decoded_invalid = try packet.decode(pair.handshakes[0].slice(), &pair.nodes[1].local_record.node_id, &pair.scratch.associated_data);
    const invalid = pair.nodes[1].receiveHandshake(&decoded_invalid, pair.nodes[1].liveChallenge(pair.peer(0), 4).?, 4, &pair.scratch);
    try std.testing.expectEqual(types.RejectReason.invalid_handshake, invalid.rejected);
    try std.testing.expectEqual(@as(usize, 1), pair.nodes[1].sessions.challenges.items.len);
    try std.testing.expectEqual(current_key, pair.nodes[1].sessions.get(pair.peer(0)).?.value.read_key);
    try std.testing.expectEqual(alternate_key, pair.nodes[1].sessions.get(pair.peer(0)).?.alternate_read_key.?);
    pair.handshakes[0].bytes[pair.handshakes[0].length - 1] ^= 1;
    try pair.advance(0, 1, 5);
    try std.testing.expectEqual(@as(usize, 0), pair.nodes[1].sessions.challenges.items.len);
    try pair.advance(0, 2, 6);
    try pair.advance(1, 1, 7);
    try pair.advance(1, 2, 8);
    try std.testing.expect(pair.nodes[0].liveChallenge(pair.peer(1), 9) == null);
}

test "forged delayed packets cannot refresh either session generation" {
    for ([_]bool{ false, true }) |deliver_valid| {
        var pair: Pair = undefined;
        try pair.init();
        defer pair.deinit();
        try pair.advance(0, 0, 2);
        try pair.advance(1, 0, 3);
        try pair.advance(0, 1, 4);
        try pair.advance(1, 1, 5);
        const current_key = pair.nodes[0].sessions.get(pair.peer(1)).?.value.read_key;
        const alternate_key = pair.nodes[0].sessions.get(pair.peer(1)).?.alternate_read_key.?;
        const deadline_before = pair.nodes[0].sessions.nextDeadlineMs();
        pair.replies[0].bytes[pair.replies[0].length - 1] ^= 1;
        const decoded_forged = try packet.decode(pair.replies[0].slice(), &pair.nodes[0].local_record.node_id, &pair.scratch.associated_data);
        try std.testing.expect(pair.nodes[0].openOrdinary(&decoded_forged, pair.peer(1).address, 100, &pair.scratch) == null);
        try std.testing.expectEqual(deadline_before, pair.nodes[0].sessions.nextDeadlineMs());
        if (deliver_valid) {
            pair.replies[0].bytes[pair.replies[0].length - 1] ^= 1;
            try pair.advance(0, 2, 100);
        }
        const expires_ms: u64 = if (deliver_valid) 1_100 else 1_005;
        pair.nodes[0].sessions.expireSessions(expires_ms - 1);
        try std.testing.expectEqual(current_key, pair.nodes[0].sessions.get(pair.peer(1)).?.value.read_key);
        try std.testing.expectEqual(alternate_key, pair.nodes[0].sessions.get(pair.peer(1)).?.alternate_read_key.?);
        pair.nodes[0].sessions.expireSessions(expires_ms);
        try std.testing.expect(!pair.nodes[0].sessions.hasSession(pair.peer(1)));
    }
}
