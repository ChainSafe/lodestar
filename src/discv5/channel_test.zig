const std = @import("std");
const Channel = @import("Channel.zig");
const SessionStore = @import("SessionStore.zig");
const admission = @import("Admission.zig");
const crypto = @import("identity/crypto.zig");
const enr = @import("identity/enr.zig");
const test_support = @import("test_support.zig");
const types = @import("types.zig");
const constants = @import("wire/constants.zig");
const message = @import("wire/message.zig");
const packet = @import("wire/packet.zig");

const challengeEntropy = test_support.challengeEntropy;
const channelConfig = test_support.channelConfig;
const handshakeEntropy = test_support.handshakeEntropy;
const keyPair = test_support.keyPair;
const loopback = test_support.loopback;
const sealEntropy = test_support.sealEntropy;

test "cold packet is challenged and the handshake delivers the sender record" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    const plaintext = "ping";
    const length = try pair.challengeAndHandshake(plaintext, null, 1);
    const handshake_packet = try packet.decode(
        pair.a_to_b[0..length],
        &pair.record_b.node_id,
        &pair.scratch.packet_decode,
    );
    try std.testing.expect(handshake_packet.form.handshake.enr != null);

    const inbound = pair.node_b.receive(
        pair.a_to_b[0..length],
        pair.address_a,
        2,
        &pair.scratch,
    );
    try std.testing.expect(inbound == .authenticated);
    try std.testing.expectEqualSlices(u8, plaintext, inbound.authenticated.plaintext);
    try std.testing.expectEqualSlices(u8, &.{ 0, 0, 0, 1, 0x31, 0x31, 0x31, 0x31, 0x31, 0x31, 0x31, 0x31 }, &inbound.authenticated.nonce);
    try std.testing.expectEqual(pair.record_a.node_id, inbound.authenticated.record.?.node_id);
    try std.testing.expect(pair.node_a.hasSession(pair.peerB()));
    try std.testing.expect(pair.node_b.hasSession(pair.peerA()));
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.challengeCount());

    const entropy = sealEntropy(0x40);
    const reply = try pair.node_b.sealEstablished(&pair.b_to_a, pair.peerA(), "pong", &entropy, 3);
    const answered = pair.node_a.receive(
        pair.b_to_a[0..reply.packet_length],
        pair.address_b,
        3,
        &pair.scratch,
    );
    try std.testing.expect(answered == .authenticated);
    try std.testing.expectEqualSlices(u8, "pong", answered.authenticated.plaintext);
    try std.testing.expectEqualSlices(u8, &.{ 0, 0, 0, 1, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42 }, &answered.authenticated.nonce);
    try std.testing.expect(answered.authenticated.record == null);
}

test "handshake omits the local record when the challenger already knows it" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    const length = try pair.challengeAndHandshake("ping", pair.identityA(), 1);
    const handshake_packet = try packet.decode(
        pair.a_to_b[0..length],
        &pair.record_b.node_id,
        &pair.scratch.packet_decode,
    );
    try std.testing.expect(handshake_packet.form.handshake.enr == null);

    const inbound = pair.node_b.receive(
        pair.a_to_b[0..length],
        pair.address_a,
        2,
        &pair.scratch,
    );
    try std.testing.expect(inbound == .authenticated);
    try std.testing.expect(inbound.authenticated.record == null);
    try std.testing.expect(pair.node_b.hasSession(pair.peerA()));
}

test "handshake without a record needs an identity captured at challenge time" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    const who = try pair.challenge("ping", null, 1);
    const entropy = handshakeEntropy(0x30);
    const handshake = try pair.node_a.answerChallenge(&pair.a_to_b, .{
        .peer = pair.peerB(),
        .remote_public_key = &pair.record_b.public_key,
        .plaintext = "ping",
        .challenge_data = &who.challenge_data,
        .enr_sequence = pair.record_a.sequence,
        .entropy = &entropy,
        .now_ms = 1,
    });
    const inbound = pair.node_b.receive(
        pair.a_to_b[0..handshake.packet_length],
        pair.address_a,
        2,
        &pair.scratch,
    );
    try std.testing.expectEqual(types.RejectReason.invalid_handshake, inbound.rejected);
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.sessionCount());
    try std.testing.expectEqual(@as(usize, 1), pair.node_b.sessions.challengeCount());
    const retry = try pair.node_a.answerChallenge(&pair.a_to_b, .{
        .peer = pair.peerB(),
        .remote_public_key = &pair.record_b.public_key,
        .plaintext = "ping",
        .challenge_data = &who.challenge_data,
        .enr_sequence = who.enr_sequence,
        .entropy = &entropy,
        .now_ms = 3,
    });
    const recovered = pair.node_b.receive(pair.a_to_b[0..retry.packet_length], pair.address_a, 3, &pair.scratch);
    try std.testing.expect(recovered == .authenticated);
    try std.testing.expectEqualStrings("ping", recovered.authenticated.plaintext);
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.challengeCount());
}

test "corrupted handshake tag retains its challenge for a genuine retry" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    const length = try pair.challengeAndHandshake("ping", null, 1);
    pair.a_to_b[length - 1] ^= 1;
    const corrupted = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 2, &pair.scratch);
    try std.testing.expectEqual(types.RejectReason.invalid_handshake, corrupted.rejected);
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.sessionCount());
    try std.testing.expectEqual(@as(usize, 1), pair.node_b.sessions.challengeCount());

    pair.a_to_b[length - 1] ^= 1;
    const inbound = pair.node_b.receive(
        pair.a_to_b[0..length],
        pair.address_a,
        3,
        &pair.scratch,
    );
    try std.testing.expect(inbound == .authenticated);
    try std.testing.expectEqualStrings("ping", inbound.authenticated.plaintext);
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.challengeCount());
}

test "forged handshake proofs leave the final attempt for the genuine packet" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    const length = try pair.challengeAndHandshake("ping", pair.identityA(), 1);
    const signature_offset = constants.masking_iv_size + constants.static_header_size + constants.handshake_authdata_head_size;
    pair.a_to_b[signature_offset] ^= 1;
    for ([_]u64{ 2, 3 }) |now_ms| {
        const invalid = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, now_ms, &pair.scratch);
        try std.testing.expectEqual(types.RejectReason.invalid_handshake, invalid.rejected);
        try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.sessionCount());
        try std.testing.expectEqual(@as(usize, 1), pair.node_b.sessions.challengeCount());
    }
    pair.a_to_b[signature_offset] ^= 1;
    const received = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 4, &pair.scratch);
    try std.testing.expect(received == .authenticated);
    try std.testing.expectEqualStrings("ping", received.authenticated.plaintext);
    try std.testing.expect(pair.node_b.hasSession(pair.peerA()));
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.challengeCount());
}

test "challenge verification stops after three failed proof record or tag attempts" {
    const header_offset = constants.masking_iv_size + constants.static_header_size;
    const signature_offset = header_offset + constants.handshake_authdata_head_size;
    const record_signature_offset = header_offset + constants.handshake_authdata_size_min + 10;
    for ([_]enum { proof, record, tag }{ .proof, .record, .tag }) |failure| {
        var pair: Pair = undefined;
        try pair.init();
        defer pair.deinit();

        const length = try pair.challengeAndHandshake("ping", null, 1);
        const offset = switch (failure) {
            .proof => signature_offset,
            .record => record_signature_offset,
            .tag => length - 1,
        };
        pair.a_to_b[offset] ^= 1;
        for (0..3) |attempt| {
            const now_ms = attempt + 2;
            const charged = handshakeCharge(&pair);
            const invalid = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, now_ms, &pair.scratch);
            try std.testing.expectEqual(
                if (failure == .record) types.RejectReason.invalid_record else types.RejectReason.invalid_handshake,
                invalid.rejected,
            );
            try std.testing.expectEqual(@max(charged, now_ms) + admission.source_quota.interval_ms, handshakeCharge(&pair));
            try std.testing.expectEqual(@as(usize, if (attempt < 2) 1 else 0), pair.node_b.sessions.challengeCount());
            try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.sessionCount());
        }
        const charged = handshakeCharge(&pair);
        pair.a_to_b[offset] ^= 1;
        for (0..8) |_| {
            const exhausted = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 5, &pair.scratch);
            try std.testing.expectEqual(types.RejectReason.unexpected_handshake, exhausted.rejected);
        }
        try std.testing.expectEqual(charged, handshakeCharge(&pair));
        try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.sessionCount());
    }
}

test "failed handshake retries and challenge resends keep the original expiry" {
    for ([_]bool{ false, true }) |expire_tick| {
        var pair: Pair = undefined;
        try pair.init();
        defer pair.deinit();
        const length = try pair.challengeAndHandshake("ping", null, 1);
        var original: [constants.whoareyou_packet_size]u8 = undefined;
        @memcpy(&original, pair.b_to_a[0..original.len]);
        pair.a_to_b[length - 1] ^= 1;
        const invalid = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 99, &pair.scratch);
        try std.testing.expectEqual(types.RejectReason.invalid_handshake, invalid.rejected);
        try std.testing.expectEqual(@as(?u64, 101), pair.node_b.nextDeadlineMs());
        const resent = try pair.node_b.challenge(
            &pair.b_to_a,
            pair.peerA(),
            &(@as([constants.nonce_size]u8, @splat(0x99))),
            pair.identityA(),
            .open,
            &challengeEntropy(0x50),
            100,
        );
        try std.testing.expectEqualSlices(u8, original[0..resent], pair.b_to_a[0..resent]);
        try std.testing.expectEqual(@as(usize, 0), pair.node_b.expire(100).challenges);
        try std.testing.expectEqual(@as(?u64, 101), pair.node_b.nextDeadlineMs());
        if (expire_tick) try std.testing.expectEqual(@as(usize, 1), pair.node_b.expire(101).challenges);
        pair.a_to_b[length - 1] ^= 1;
        const charged = handshakeCharge(&pair);
        const expired = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 101, &pair.scratch);
        try std.testing.expectEqual(types.RejectReason.unexpected_handshake, expired.rejected);
        try std.testing.expectEqual(charged, handshakeCharge(&pair));
        try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.challengeCount());
        try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.sessionCount());
    }
}

test "successful handshake consumes all remaining retries before replay" {
    for (0..3) |failed_attempts| {
        var pair: Pair = undefined;
        try pair.init();
        defer pair.deinit();
        const length = try pair.challengeAndHandshake("ping", null, 1);
        pair.a_to_b[length - 1] ^= 1;
        for (0..failed_attempts) |attempt| {
            const invalid = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, attempt + 2, &pair.scratch);
            try std.testing.expectEqual(types.RejectReason.invalid_handshake, invalid.rejected);
        }
        pair.a_to_b[length - 1] ^= 1;
        const received = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 4, &pair.scratch);
        try std.testing.expect(received == .authenticated);
        try std.testing.expectEqualStrings("ping", received.authenticated.plaintext);
        const charged = handshakeCharge(&pair);
        for (0..8) |_| {
            const replay = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 5, &pair.scratch);
            try std.testing.expectEqual(@as(std.meta.Tag(Channel.Inbound), .rejected), std.meta.activeTag(replay));
            try std.testing.expectEqual(types.RejectReason.unexpected_handshake, replay.rejected);
        }
        try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.challengeCount());
        try std.testing.expectEqual(charged, handshakeCharge(&pair));
    }
}

test "challenge retry budget is bound to the original node and address" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const length = try pair.challengeAndHandshake("ping", pair.identityA(), 1);
    const source_offset = constants.masking_iv_size + constants.static_header_size;
    const charged = handshakeCharge(&pair);
    for ([_]enum { ip, port, node }{ .ip, .port, .node }) |mismatch| {
        var from = pair.address_a;
        switch (mismatch) {
            .ip => from.ip4.octets[3] += 1,
            .port => from.ip4.port += 1,
            .node => pair.a_to_b[source_offset] ^= 1,
        }
        for (0..4) |_| {
            const unexpected = pair.node_b.receive(pair.a_to_b[0..length], from, 2, &pair.scratch);
            try std.testing.expectEqual(@as(std.meta.Tag(Channel.Inbound), .rejected), std.meta.activeTag(unexpected));
            try std.testing.expectEqual(types.RejectReason.unexpected_handshake, unexpected.rejected);
        }
        if (mismatch == .node) pair.a_to_b[source_offset] ^= 1;
    }
    try std.testing.expectEqual(charged, handshakeCharge(&pair));
    pair.a_to_b[length - 1] ^= 1;
    for ([_]u64{ 3, 4 }) |now_ms| {
        const invalid = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, now_ms, &pair.scratch);
        try std.testing.expectEqual(types.RejectReason.invalid_handshake, invalid.rejected);
    }
    pair.a_to_b[length - 1] ^= 1;
    const received = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 5, &pair.scratch);
    try std.testing.expect(received == .authenticated);
    try std.testing.expectEqualStrings("ping", received.authenticated.plaintext);
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.challengeCount());
}

test "resending a challenge cannot replenish its verification budget" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const length = try pair.challengeAndHandshake("ping", null, 1);
    pair.a_to_b[length - 1] ^= 1;
    for ([_]u64{ 2, 3, 4 }) |now_ms| {
        const invalid = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, now_ms, &pair.scratch);
        try std.testing.expectEqual(types.RejectReason.invalid_handshake, invalid.rejected);
        if (now_ms < 4) {
            _ = try pair.node_b.challenge(
                &pair.b_to_a,
                pair.peerA(),
                &(@as([constants.nonce_size]u8, @splat(0x99))),
                pair.identityA(),
                .open,
                &challengeEntropy(0x50),
                now_ms,
            );
        }
    }
    pair.a_to_b[length - 1] ^= 1;
    const exhausted = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 5, &pair.scratch);
    try std.testing.expectEqual(@as(std.meta.Tag(Channel.Inbound), .rejected), std.meta.activeTag(exhausted));
    try std.testing.expectEqual(types.RejectReason.unexpected_handshake, exhausted.rejected);
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.challengeCount());
}

/// When the source's handshake credit next replenishes; a verification attempt advances it.
fn handshakeCharge(pair: *const Pair) u64 {
    var group = pair.address_a;
    group.ip4.port = 0;
    return pair.node_b.admission.sources.get(group).?.buckets[@backingInt(admission.Stage.handshake)].charged_until_ms;
}

test "challenge admission shares source credit across ports and node identities" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    var peer = pair.peerA();
    const nonce = @as([constants.nonce_size]u8, @splat(0x12));
    const entropy = challengeEntropy(0x20);
    for (0..admission.source_quota.burst) |i| {
        peer.node_id[0] = @intCast(i);
        peer.address.ip4.port = @intCast(9_000 + i);
        _ = try pair.node_b.challenge(&pair.b_to_a, peer, &nonce, null, .open, &entropy, 0);
    }
    peer.node_id[0] += 1;
    peer.address.ip4.port += 1;
    try std.testing.expectError(error.AdmissionLimited, pair.node_b.challenge(&pair.b_to_a, peer, &nonce, null, .open, &entropy, 249));
    _ = try pair.node_b.challenge(&pair.b_to_a, peer, &nonce, null, .open, &entropy, 250);
    try std.testing.expectEqual(@as(usize, channelConfig().challenge_capacity), pair.node_b.sessions.challengeCount());
}

test "throttled handshake retains its original deadline and can recover after refill" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    for (0..admission.source_quota.burst) |_|
        try std.testing.expect(pair.node_b.admission.allow(.handshake, &pair.address_a, 0));
    const length = try pair.challengeAndHandshake("ping", null, 200);
    for ([_]u64{ 200, 220, 230, 249 }) |now_ms| {
        const limited = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, now_ms, &pair.scratch);
        try std.testing.expectEqual(types.RejectReason.admission_limited, limited.rejected);
        try std.testing.expectEqual(@as(?u64, 300), pair.node_b.nextDeadlineMs());
        try std.testing.expectEqual(@as(usize, 1), pair.node_b.sessions.challengeCount());
        try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.sessionCount());
    }
    const recovered = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 250, &pair.scratch);
    try std.testing.expect(recovered == .authenticated);
    try std.testing.expectEqualSlices(u8, "ping", recovered.authenticated.plaintext);
}

test "throttled challenge expires without a timer tick and cannot regain verification credit" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    for (0..admission.source_quota.burst) |_|
        try std.testing.expect(pair.node_b.admission.allow(.handshake, &pair.address_a, 0));
    const length = try pair.challengeAndHandshake("ping", null, 1);
    const charged = handshakeCharge(&pair);
    const limited = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 100, &pair.scratch);
    try std.testing.expectEqual(types.RejectReason.admission_limited, limited.rejected);
    try std.testing.expectEqual(@as(?u64, 101), pair.node_b.nextDeadlineMs());
    for ([_]u64{ 101, 250 }) |now_ms| {
        const expired = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, now_ms, &pair.scratch);
        try std.testing.expectEqual(types.RejectReason.unexpected_handshake, expired.rejected);
    }
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.challengeCount());
    try std.testing.expectEqual(charged, handshakeCharge(&pair));
}

test "established packets work while both discovery admission stages are exhausted" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    const length = try pair.challengeAndHandshake("ping", null, 1);
    const inbound = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 2, &pair.scratch);
    try std.testing.expect(inbound == .authenticated);
    for (0..admission.source_quota.burst - 1) |_| {
        try std.testing.expect(pair.node_b.admission.allowChallenge(.open, &pair.address_a, 2));
        try std.testing.expect(pair.node_b.admission.allow(.handshake, &pair.address_a, 2));
    }
    try std.testing.expect(!pair.node_b.admission.allowChallenge(.open, &pair.address_a, 3));
    try std.testing.expect(!pair.node_b.admission.allow(.handshake, &pair.address_a, 3));
    const sealed = try pair.node_a.sealEstablished(&pair.a_to_b, pair.peerB(), "still connected", &sealEntropy(0x40), 4);
    const received = pair.node_b.receive(pair.a_to_b[0..sealed.packet_length], pair.address_a, 4, &pair.scratch);
    try std.testing.expect(received == .authenticated);
    try std.testing.expectEqualSlices(u8, "still connected", received.authenticated.plaintext);
}

test "session preflight leaves handshake work gated and a miss does not retry AEAD" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const length = try pair.challengeAndHandshake("ping", null, 1);
    const credit = pair.node_b.admission.global;
    try std.testing.expect(pair.node_b.receiveEstablished(pair.a_to_b[0..length], pair.address_a, 2, &pair.scratch) == null);
    try std.testing.expectEqualDeep(credit, pair.node_b.admission.global);
    try std.testing.expectEqual(@as(u8, 3), pair.node_b.sessions.getChallenge(pair.peerA()).?.attempts_remaining);
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.sessionCount());
    const handshake = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 2, &pair.scratch);
    try std.testing.expect(handshake == .authenticated);
    const sealed = try pair.node_a.sealEstablished(&pair.a_to_b, pair.peerB(), "ordinary", &sealEntropy(0x40), 3);
    pair.a_to_b[sealed.packet_length - 1] ^= 1;
    try std.testing.expect(pair.node_b.receiveEstablished(pair.a_to_b[0..sealed.packet_length], pair.address_a, 3, &pair.scratch) == null);
    try std.testing.expect(pair.node_b.admission.allow(.packet, &pair.address_a, 3));
    @memset(&pair.scratch.packet_decrypt.plaintext, 0xbb);
    const missed = pair.node_b.receiveAfterSessionMiss(pair.a_to_b[0..sealed.packet_length], pair.address_a, 3, &pair.scratch);
    try std.testing.expect(missed == .unauthenticated);
    try std.testing.expectEqualDeep(pair.peerA(), missed.unauthenticated.peer);
    try std.testing.expectEqual(sealed.nonce, missed.unauthenticated.request_nonce);
    try std.testing.expect(std.mem.allEqual(u8, &pair.scratch.packet_decrypt.plaintext, 0xbb));
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.challengeCount());
    // Direct Channel.receive still owns complete decoding/authentication, not cached misses.
    pair.a_to_b[sealed.packet_length - 1] ^= 1;
    const direct = pair.node_b.receive(pair.a_to_b[0..sealed.packet_length], pair.address_a, 4, &pair.scratch);
    try std.testing.expect(direct == .authenticated);
    try std.testing.expectEqualStrings("ordinary", direct.authenticated.plaintext);
}

test "a packet without a session has the same length whatever the request" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    const short = try pair.node_a.seal(&pair.a_to_b, pair.peerB(), "ping", &sealEntropy(0x10), 1);
    const long = try pair.node_a.seal(&pair.a_to_b, pair.peerB(), &@as([200]u8, @splat(1)), &sealEntropy(0x20), 1);
    try std.testing.expectEqual(@as(u16, constants.ordinary_packet_overhead + 28), short.packet_length);
    try std.testing.expectEqual(short.packet_length, long.packet_length);
}

test "a pending challenge is resent unchanged without admission credit" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    const entropy = sealEntropy(0x10);
    const sealed = try pair.node_a.seal(&pair.a_to_b, pair.peerB(), "ping", &entropy, 1);
    const inbound = pair.node_b.receive(
        pair.a_to_b[0..sealed.packet_length],
        pair.address_a,
        1,
        &pair.scratch,
    );
    const unauthenticated = inbound.unauthenticated;
    const first_length = try pair.node_b.challenge(
        &pair.b_to_a,
        unauthenticated.peer,
        &unauthenticated.request_nonce,
        null,
        .open,
        &challengeEntropy(0x20),
        1,
    );
    var first: [constants.whoareyou_packet_size]u8 = undefined;
    @memcpy(&first, pair.b_to_a[0..first_length]);
    const challenge_stage = @backingInt(admission.Stage.challenge);
    const charged_until_ms = pair.node_b.admission.global[challenge_stage].charged_until_ms;

    const other_nonce = @as([constants.nonce_size]u8, @splat(0x99));
    @memset(&pair.b_to_a, 0);
    const resent_length = try pair.node_b.challenge(
        &pair.b_to_a,
        unauthenticated.peer,
        &other_nonce,
        null,
        .open,
        &challengeEntropy(0x30),
        2,
    );
    try std.testing.expectEqualSlices(u8, &first, pair.b_to_a[0..resent_length]);
    try std.testing.expectEqual(charged_until_ms, pair.node_b.admission.global[challenge_stage].charged_until_ms);
    try std.testing.expectEqual(@as(usize, 1), pair.node_b.sessions.challengeCount());
}

test "handshake rejects a request that cannot fit beside the local record" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    const plaintext = @as([1_100]u8, @splat(0x55));
    const who = try pair.challenge(&plaintext, null, 1);
    const entropy = handshakeEntropy(0x30);
    try std.testing.expectError(
        error.RequestTooLargeForHandshake,
        pair.node_a.answerChallenge(
            &pair.a_to_b,
            .{
                .peer = pair.peerB(),
                .remote_public_key = &pair.record_b.public_key,
                .plaintext = &plaintext,
                .challenge_data = &who.challenge_data,
                .enr_sequence = who.enr_sequence,
                .entropy = &entropy,
                .now_ms = 1,
            },
        ),
    );
    try std.testing.expect(!pair.node_a.hasSession(pair.peerB()));
}

test "established seal requires a session" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    const entropy = sealEntropy(0x10);
    try std.testing.expectError(
        error.MissingSession,
        pair.node_a.sealEstablished(&pair.a_to_b, pair.peerB(), "ping", &entropy, 1),
    );
}

test "expire removes stale challenges and idle sessions" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    _ = try pair.challenge("ping", null, 1);
    try std.testing.expectEqual(@as(usize, 1), pair.node_b.sessions.challengeCount());
    const challenges = pair.node_b.expire(1 + channelConfig().challenge_timeout_ms);
    try std.testing.expectEqual(@as(usize, 1), challenges.challenges);
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.challengeCount());

    const length = try pair.challengeAndHandshake("ping", null, 200);
    _ = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 200, &pair.scratch);
    try std.testing.expect(pair.node_b.hasSession(pair.peerA()));
    const sessions = pair.node_b.expire(200 + channelConfig().session_idle_timeout_ms);
    try std.testing.expectEqual(@as(usize, 1), sessions.sessions);
    try std.testing.expect(!pair.node_b.hasSession(pair.peerA()));
}

test "channel rejects a foreign local record and zero timeouts" {
    const key_a = try keyPair(0x11);
    const key_b = try keyPair(0x22);
    const record_b = try enr.Record.initTrusted(&key_b, 1, loopback(2, 9_002));
    var invalid: Channel = undefined;
    try std.testing.expectError(
        error.InvalidLocalRecord,
        invalid.init(std.testing.allocator, key_a, record_b, channelConfig()),
    );
    var config = channelConfig();
    config.session_idle_timeout_ms = 0;
    try std.testing.expectError(
        error.InvalidTimeout,
        invalid.init(std.testing.allocator, key_b, record_b, config),
    );
}

test "channel initialization releases every partially allocated resource" {
    try std.testing.checkAllAllocationFailures(std.testing.allocator, allocateChannel, .{});
}

fn allocateChannel(allocator: std.mem.Allocator) !void {
    const key = try keyPair(0x11);
    const record = try enr.Record.initTrusted(&key, 1, loopback(1, 9_001));
    var channel: Channel = undefined;
    try channel.init(allocator, key, record, channelConfig());
    defer channel.deinit(allocator);
}

const Pair = struct {
    address_a: types.Address,
    address_b: types.Address,
    record_a: enr.Record,
    record_b: enr.Record,
    node_a: Channel,
    node_b: Channel,
    scratch: Channel.Scratch,
    a_to_b: [constants.packet_size_max]u8,
    b_to_a: [constants.packet_size_max]u8,

    fn init(self: *Pair) !void {
        try self.initSequence(1);
    }

    fn initSequence(self: *Pair, sequence: u64) !void {
        self.address_a = loopback(1, 9_001);
        self.address_b = loopback(2, 9_002);
        const key_a = try keyPair(0x11);
        const key_b = try keyPair(0x22);
        self.record_a = try enr.Record.initTrusted(&key_a, sequence, self.address_a);
        self.record_b = try enr.Record.initTrusted(&key_b, 1, self.address_b);
        try self.node_a.init(std.testing.allocator, key_a, self.record_a, channelConfig());
        errdefer self.node_a.deinit(std.testing.allocator);
        try self.node_b.init(std.testing.allocator, key_b, self.record_b, channelConfig());
        self.scratch = .{};
    }

    fn deinit(self: *Pair) void {
        self.node_b.deinit(std.testing.allocator);
        self.node_a.deinit(std.testing.allocator);
    }

    fn peerA(self: *const Pair) types.Endpoint {
        return .{ .node_id = self.record_a.node_id, .address = self.address_a };
    }

    fn peerB(self: *const Pair) types.Endpoint {
        return .{ .node_id = self.record_b.node_id, .address = self.address_b };
    }

    fn identityA(self: *const Pair) Channel.KnownIdentity {
        return .{ .sequence = self.record_a.sequence, .public_key = self.record_a.public_key };
    }

    /// A sends a cold packet and B challenges it. Returns the WHOAREYOU as A decoded it.
    fn challenge(
        self: *Pair,
        plaintext: []const u8,
        known: ?Channel.KnownIdentity,
        now_ms: u64,
    ) !Channel.Whoareyou {
        const seal_entropy = sealEntropy(0x10);
        const sealed = try self.node_a.seal(
            &self.a_to_b,
            self.peerB(),
            plaintext,
            &seal_entropy,
            now_ms,
        );
        const inbound = self.node_b.receive(
            self.a_to_b[0..sealed.packet_length],
            self.address_a,
            now_ms,
            &self.scratch,
        );
        try std.testing.expect(inbound == .unauthenticated);
        try std.testing.expectEqual(sealed.nonce, inbound.unauthenticated.request_nonce);
        const challenge_entropy = challengeEntropy(0x20);
        const length = try self.node_b.challenge(
            &self.b_to_a,
            inbound.unauthenticated.peer,
            &inbound.unauthenticated.request_nonce,
            known,
            .open,
            &challenge_entropy,
            now_ms,
        );
        try std.testing.expectEqual(@as(u16, constants.whoareyou_packet_size), length);
        const who = self.node_a.receive(
            self.b_to_a[0..length],
            self.address_b,
            now_ms,
            &self.scratch,
        );
        try std.testing.expect(who == .whoareyou);
        try std.testing.expectEqual(sealed.nonce, who.whoareyou.request_nonce);
        return who.whoareyou;
    }

    /// Runs `challenge` and answers it. Returns the handshake packet length in `a_to_b`.
    fn challengeAndHandshake(
        self: *Pair,
        plaintext: []const u8,
        known: ?Channel.KnownIdentity,
        now_ms: u64,
    ) !u16 {
        const who = try self.challenge(plaintext, known, now_ms);
        const entropy = handshakeEntropy(0x30);
        const handshake = try self.node_a.answerChallenge(&self.a_to_b, .{
            .peer = self.peerB(),
            .remote_public_key = &self.record_b.public_key,
            .plaintext = plaintext,
            .challenge_data = &who.challenge_data,
            .enr_sequence = who.enr_sequence,
            .entropy = &entropy,
            .now_ms = now_ms,
        });
        try std.testing.expectEqual(Channel.handshakeNonce(&entropy), handshake.nonce);
        return handshake.packet_length;
    }
};

test "channel exposes the next challenge or idle session deadline" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    try std.testing.expect(pair.node_b.nextDeadlineMs() == null);
    _ = try pair.challenge("ping", null, 1);
    try std.testing.expectEqual(@as(?u64, 101), pair.node_b.nextDeadlineMs());
    _ = pair.node_b.expire(101);
    try std.testing.expect(pair.node_b.nextDeadlineMs() == null);
    const length = try pair.challengeAndHandshake("ping", null, 200);
    _ = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 200, &pair.scratch);
    try std.testing.expectEqual(@as(?u64, 1_200), pair.node_b.nextDeadlineMs());
    _ = try pair.node_b.sealEstablished(&pair.b_to_a, pair.peerA(), "pong", &sealEntropy(0x50), 300);
    try std.testing.expectEqual(@as(?u64, 1_200), pair.node_b.nextDeadlineMs());
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.expire(1_200).sessions);
    try std.testing.expectEqual(@as(?u64, 1_300), pair.node_b.nextDeadlineMs());
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.expire(1_299).sessions);
    try std.testing.expectEqual(@as(usize, 1), pair.node_b.expire(1_300).sessions);
    try std.testing.expect(pair.node_b.nextDeadlineMs() == null);
}

test "local record updates require a newer authenticated value from the local key" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const updated = try enr.Record.initTrusted(&try keyPair(0x11), 2, loopback(3, 9_003));
    try pair.node_a.updateLocalRecord(&updated);
    try std.testing.expectEqualSlices(u8, updated.slice(), pair.node_a.local_record.slice());
    try std.testing.expectError(error.StaleLocalRecord, pair.node_a.updateLocalRecord(&pair.record_a));
    try std.testing.expectError(error.StaleLocalRecord, pair.node_a.updateLocalRecord(&updated));
    try std.testing.expectError(error.InvalidLocalRecord, pair.node_a.updateLocalRecord(&pair.record_b));
    var corrupted = try enr.Record.initTrusted(&try keyPair(0x11), 3, pair.address_a);
    corrupted.bytes[10] ^= 1;
    try std.testing.expectError(error.InvalidSignature, enr.Record.init(corrupted.slice()));
    corrupted.length = constants.enr_size_max + 1;
    try std.testing.expectError(error.InvalidLocalRecord, pair.node_a.updateLocalRecord(&corrupted));
    try std.testing.expectEqualSlices(u8, updated.slice(), pair.node_a.local_record.slice());

    const length = try pair.challengeAndHandshake("ping", pair.identityA(), 1);
    const inbound = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 2, &pair.scratch);
    try std.testing.expect(inbound == .authenticated);
    try std.testing.expectEqual(@as(u64, 2), inbound.authenticated.record.?.sequence);
    try std.testing.expectEqual(updated.endpoint(), inbound.authenticated.record.?.endpoint());
}

test "sequence zero handshake includes identity for unknown and known zero challengers" {
    for ([_]bool{ false, true }) |known| {
        var pair: Pair = undefined;
        try pair.initSequence(0);
        defer pair.deinit();
        const length = try pair.challengeAndHandshake("ping", if (known) pair.identityA() else null, 1);
        const decoded = try packet.decode(pair.a_to_b[0..length], &pair.record_b.node_id, &pair.scratch.packet_decode);
        const record = try enr.Record.init(decoded.form.handshake.enr.?);
        try std.testing.expectEqual(@as(u64, 0), record.sequence);
        const inbound = pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 2, &pair.scratch);
        try std.testing.expect(inbound == .authenticated);
        try std.testing.expectEqualStrings("ping", inbound.authenticated.plaintext);
        try std.testing.expect(pair.node_b.hasSession(pair.peerA()));
        try std.testing.expectEqual(!known, inbound.authenticated.record != null);
    }
}

test "stale handshake ENR still requires a valid signature before known identity fallback" {
    for ([_]bool{ false, true }) |corrupt| {
        var pair: Pair = undefined;
        try pair.init();
        defer pair.deinit();
        var known = pair.identityA();
        known.sequence += 1;
        const who = try pair.challenge("ping", known, 1);
        // Construct a hostile sender's packet with a stale, optionally invalid ENR.
        if (corrupt) pair.node_a.local_record.bytes[10] ^= 1;
        const sealed = try pair.node_a.answerChallenge(&pair.a_to_b, .{
            .peer = pair.peerB(),
            .remote_public_key = &pair.record_b.public_key,
            .plaintext = "ping",
            .challenge_data = &who.challenge_data,
            .enr_sequence = 0,
            .entropy = &handshakeEntropy(0x30),
            .now_ms = 1,
        });
        const inbound = pair.node_b.receive(pair.a_to_b[0..sealed.packet_length], pair.address_a, 2, &pair.scratch);
        if (corrupt) {
            try std.testing.expectEqual(types.RejectReason.invalid_record, inbound.rejected);
            try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.sessionCount());
            try std.testing.expectEqual(@as(usize, 1), pair.node_b.sessions.challengeCount());
            pair.node_a.local_record.bytes[10] ^= 1;
            const retry = try pair.node_a.answerChallenge(&pair.a_to_b, .{
                .peer = pair.peerB(),
                .remote_public_key = &pair.record_b.public_key,
                .plaintext = "ping",
                .challenge_data = &who.challenge_data,
                .enr_sequence = 0,
                .entropy = &handshakeEntropy(0x40),
                .now_ms = 3,
            });
            const recovered = pair.node_b.receive(pair.a_to_b[0..retry.packet_length], pair.address_a, 3, &pair.scratch);
            try std.testing.expect(recovered == .authenticated);
            try std.testing.expectEqualStrings("ping", recovered.authenticated.plaintext);
            try std.testing.expect(recovered.authenticated.record == null);
        } else {
            try std.testing.expect(inbound == .authenticated);
            try std.testing.expect(inbound.authenticated.record == null);
        }
        try std.testing.expectEqual(@as(usize, 0), pair.node_b.sessions.challengeCount());
    }
}

test "official ordinary PING vector authenticates through an installed session" {
    // Vectors from go-ethereum p2p/discover/v5wire/testdata.
    const raw = hexBytes(
        95,
        "00000000000000000000000000000000088b3d4342774649325f313964a39e55" ++
            "ea96c005ad52be8c7560413a7008f16c9e6d2f43bbea8814a546b7409ce783d3" ++
            "4c4f53245d08dab84102ed931f66d1492acb308fa1c6715b9d139b81acbdcc",
    );
    var node: VectorNode = undefined;
    try node.init();
    defer node.deinit();
    const session = SessionStore.Session{ .read_key = @as([16]u8, @splat(0)), .write_key = @as([16]u8, @splat(1)) };
    node.channel.sessions.install(vector_peer_a, &session, 0);
    const inbound = node.channel.receive(&raw, vector_peer_a.address, 1, &node.scratch);
    try expectVectorPing(inbound, 2);
    try std.testing.expect(inbound.authenticated.record == null);
    try std.testing.expectEqual(@as([constants.nonce_size]u8, @splat(0xff)), inbound.authenticated.nonce);
}

test "official WHOAREYOU vector yields its challenge data and sequence" {
    // Vectors from go-ethereum p2p/discover/v5wire/testdata.
    const raw = hexBytes(
        63,
        "00000000000000000000000000000000088b3d434277464933a1ccc59f5967ad" ++
            "1d6035f15e528627dde75cd68292f9e6c27d6b66c8100a873fcbaed4e16b8d",
    );
    var node: VectorNode = undefined;
    try node.init();
    defer node.deinit();
    const inbound = node.channel.receive(&raw, vector_peer_a.address, 1, &node.scratch);
    try std.testing.expect(inbound == .whoareyou);
    try std.testing.expectEqual(vectorChallengeData(0), inbound.whoareyou.challenge_data);
    try std.testing.expectEqual(hexBytes(12, "0102030405060708090a0b0c"), inbound.whoareyou.request_nonce);
    try std.testing.expectEqual(@as(u64, 0), inbound.whoareyou.enr_sequence);
}

test "official handshake vector with ENR authenticates an unknown sender" {
    // Vectors from go-ethereum p2p/discover/v5wire/testdata.
    const raw = hexBytes(
        321,
        "00000000000000000000000000000000088b3d4342774649305f313964a39e55" ++
            "ea96c005ad539c8c7560413a7008f16c9e6d2f43bbea8814a546b7409ce783d3" ++
            "4c4f53245d08da4bb23698868350aaad22e3ab8dd034f548a1c43cd246be9856" ++
            "2fafa0a1fa86d8e7a3b95ae78cc2b988ded6a5b59eb83ad58097252188b902b2" ++
            "1481e30e5e285f19735796706adff216ab862a9186875f9494150c4ae06fa4d1" ++
            "f0396c93f215fa4ef524e0ed04c3c21e39b1868e1ca8105e585ec17315e755e6" ++
            "cfc4dd6cb7fd8e1a1f55e49b4b5eb024221482105346f3c82b15fdaae36a3bb1" ++
            "2a494683b4a3c7f2ae41306252fed84785e2bbff3b022812d0882f06978df84a" ++
            "80d443972213342d04b9048fc3b1d5fcb1df0f822152eced6da4d3f6df27e70e" ++
            "4539717307a0208cd208d65093ccab5aa596a34d7511401987662d8cf62b1394" ++
            "71",
    );
    var node: VectorNode = undefined;
    try node.init();
    defer node.deinit();
    try node.issueChallenge(null, vectorChallengeData(0));
    const inbound = node.channel.receive(&raw, vector_peer_a.address, 1, &node.scratch);
    try expectVectorPing(inbound, 1);
    const record = inbound.authenticated.record.?;
    try std.testing.expectEqual(vector_id_a, record.node_id);
    try std.testing.expectEqual(@as(u64, 1), record.sequence);
    try std.testing.expect(node.channel.hasSession(vector_peer_a));
    try std.testing.expectEqual(@as(usize, 0), node.channel.sessions.challengeCount());
}

test "official handshake vector without ENR authenticates against the known identity" {
    // Vectors from go-ethereum p2p/discover/v5wire/testdata.
    const raw = vectorHandshakeWithoutRecord();
    var node: VectorNode = undefined;
    try node.init();
    defer node.deinit();
    const key_a = try crypto.keyPairFromSecret(&vector_key_a);
    const known: Channel.KnownIdentity = .{ .sequence = 1, .public_key = crypto.compressedPublicKey(&key_a) };
    try node.issueChallenge(known, vectorChallengeData(1));
    const inbound = node.channel.receive(&raw, vector_peer_a.address, 1, &node.scratch);
    try expectVectorPing(inbound, 1);
    try std.testing.expect(inbound.authenticated.record == null);
    try std.testing.expect(node.channel.hasSession(vector_peer_a));
    try std.testing.expectEqual(@as(usize, 0), node.channel.sessions.challengeCount());
}

test "official handshake vector without ENR is rejected when no identity is known" {
    // Vectors from go-ethereum p2p/discover/v5wire/testdata.
    const raw = vectorHandshakeWithoutRecord();
    var node: VectorNode = undefined;
    try node.init();
    defer node.deinit();
    const challenge_data = vectorChallengeData(1);
    try std.testing.expect(node.channel.sessions.putChallenge(vector_peer_a, &challenge_data, null, 0));
    const inbound = node.channel.receive(&raw, vector_peer_a.address, 1, &node.scratch);
    try std.testing.expectEqual(types.RejectReason.invalid_handshake, inbound.rejected);
    try std.testing.expectEqual(@as(usize, 0), node.channel.sessions.sessionCount());
}

const vector_key_a = hexBytes(32, "eef77acb6c6a6eebc5b363a475ac583ec7eccdb42b6481424c60f59aa326547f");
const vector_key_b = hexBytes(32, "66fb62bfbd66b9177a138c1e5cddbe4f7c30c343e94e68df8769459cb1cde628");
const vector_id_a = hexBytes(32, "aaaa8419e9f49d0083561b48287df592939a8d19947d8c0ef88f2a4856a69fbb");
const vector_id_b = hexBytes(32, "bbbb9d047f0488c0b5a93c1c3f2d8bafc7c8ff337024a55434a0d0555de64db9");
const vector_peer_a: types.Endpoint = .{ .node_id = vector_id_a, .address = loopback(1, 30_303) };

const VectorNode = struct {
    channel: Channel,
    scratch: Channel.Scratch,

    fn init(self: *VectorNode) !void {
        const key_a = try crypto.keyPairFromSecret(&vector_key_a);
        const record_a = try enr.Record.initTrusted(&key_a, 1, vector_peer_a.address);
        try std.testing.expectEqual(vector_id_a, record_a.node_id);
        const key_b = try crypto.keyPairFromSecret(&vector_key_b);
        const record_b = try enr.Record.initTrusted(&key_b, 1, loopback(2, 30_303));
        try std.testing.expectEqual(vector_id_b, record_b.node_id);
        try self.channel.init(std.testing.allocator, key_b, record_b, channelConfig());
        self.scratch = .{};
    }

    fn deinit(self: *VectorNode) void {
        self.channel.deinit(std.testing.allocator);
    }

    fn issueChallenge(
        self: *VectorNode,
        known: ?Channel.KnownIdentity,
        expected: [constants.whoareyou_packet_size]u8,
    ) !void {
        var out: [constants.whoareyou_packet_size]u8 = undefined;
        const entropy: Channel.ChallengeEntropy = .{
            .masking_iv = @as([16]u8, @splat(0)),
            .id_nonce = hexBytes(16, "0102030405060708090a0b0c0d0e0f10"),
        };
        const nonce = hexBytes(12, "0102030405060708090a0b0c");
        _ = try self.channel.challenge(&out, vector_peer_a, &nonce, known, .open, &entropy, 0);
        try std.testing.expectEqual(expected, self.channel.sessions.getChallenge(vector_peer_a).?.data);
    }
};

fn vectorChallengeData(sequence: u8) [constants.whoareyou_packet_size]u8 {
    var data = hexBytes(
        constants.whoareyou_packet_size,
        "000000000000000000000000000000006469736376350001010102030405060708090a0b0c00180102030405060708090a0b0c0d0e0f10" ++
            "0000000000000000",
    );
    data[constants.whoareyou_packet_size - 1] = sequence;
    return data;
}

fn vectorHandshakeWithoutRecord() [194]u8 {
    return hexBytes(
        194,
        "00000000000000000000000000000000088b3d4342774649305f313964a39e55" ++
            "ea96c005ad521d8c7560413a7008f16c9e6d2f43bbea8814a546b7409ce783d3" ++
            "4c4f53245d08da4bb252012b2cba3f4f374a90a75cff91f142fa9be3e0a5f3ef" ++
            "268ccb9065aeecfd67a999e7fdc137e062b2ec4a0eb92947f0d9a74bfbf44dfb" ++
            "a776b21301f8b65efd5796706adff216ab862a9186875f9494150c4ae06fa4d1" ++
            "f0396c93f215fa4ef524f1eadf5f0f4126b79336671cbcf7a885b1f8bd2a5d83" ++
            "9cf8",
    );
}

fn expectVectorPing(inbound: Channel.Inbound, sequence: u64) !void {
    try std.testing.expect(inbound == .authenticated);
    try std.testing.expectEqual(vector_peer_a, inbound.authenticated.peer);
    var scratch: message.DecodeScratch = .{};
    const decoded = try message.Message.decode(inbound.authenticated.plaintext, &scratch);
    try std.testing.expect(decoded == .ping);
    try std.testing.expectEqualSlices(u8, &.{ 0, 0, 0, 1 }, decoded.ping.request_id.slice());
    try std.testing.expectEqual(sequence, decoded.ping.enr_sequence);
}

fn hexBytes(comptime length: usize, comptime encoded: []const u8) [length]u8 {
    var result: [length]u8 = undefined;
    _ = std.fmt.hexToBytes(&result, encoded) catch unreachable;
    return result;
}
