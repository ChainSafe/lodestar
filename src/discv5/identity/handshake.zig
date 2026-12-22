//! The v4 handshake derives session keys with HKDF and proves the static key with a signature
//! bound to one challenge, following the discv5 wire spec:
//! https://github.com/ethereum/devp2p/blob/master/discv5/discv5-wire.md

const std = @import("std");
const crypto = @import("crypto.zig");
const types = @import("../types.zig");
const constants = @import("../wire/constants.zig");

const HkdfSha256 = std.crypto.kdf.hkdf.HkdfSha256;
const Sha256 = std.crypto.hash.sha2.Sha256;
const agreement_label = "discovery v5 key agreement";
const proof_label = "discovery v5 identity proof";

pub const Error = crypto.Error;

pub const Keys = struct {
    initiator: [16]u8,
    recipient: [16]u8,
};

/// Runs HKDF-SHA256 with the challenge data as salt and both node IDs as info. The `initiator`
/// key belongs to whichever side answered the WHOAREYOU.
pub fn deriveKeys(
    local_key: *const crypto.KeyPair,
    remote_public_key: *const [33]u8,
    initiator_id: *const types.NodeId,
    recipient_id: *const types.NodeId,
    challenge_data: *const [constants.whoareyou_packet_size]u8,
) Error!Keys {
    var shared_secret = try crypto.ecdh(remote_public_key, local_key);
    defer std.crypto.secureZero(u8, &shared_secret);
    var pseudo_random_key = HkdfSha256.extract(challenge_data, &shared_secret);
    defer std.crypto.secureZero(u8, &pseudo_random_key);

    var info: [agreement_label.len + 64]u8 = undefined;
    @memcpy(info[0..agreement_label.len], agreement_label);
    @memcpy(info[agreement_label.len..][0..32], initiator_id);
    @memcpy(info[agreement_label.len + 32 ..], recipient_id);
    var expanded: [32]u8 = undefined;
    defer std.crypto.secureZero(u8, &expanded);
    HkdfSha256.expand(&expanded, &info, pseudo_random_key);
    return .{
        .initiator = expanded[0..16].*,
        .recipient = expanded[16..32].*,
    };
}

/// Signs the challenge, the ephemeral key, and the recipient ID together, so a proof cannot be
/// replayed to another node or reused for another challenge.
pub fn signProof(
    static_key: *const crypto.KeyPair,
    challenge_data: *const [constants.whoareyou_packet_size]u8,
    ephemeral_public_key: *const [33]u8,
    recipient_id: *const types.NodeId,
) Error![64]u8 {
    const digest = proofDigest(challenge_data, ephemeral_public_key, recipient_id);
    return crypto.sign(&digest, static_key);
}

pub fn verifyProof(
    signature: *const [64]u8,
    static_public_key: *const [33]u8,
    challenge_data: *const [constants.whoareyou_packet_size]u8,
    ephemeral_public_key: *const [33]u8,
    recipient_id: *const types.NodeId,
) Error!void {
    const digest = proofDigest(challenge_data, ephemeral_public_key, recipient_id);
    _ = try crypto.verify(&digest, signature, static_public_key);
}

fn proofDigest(
    challenge_data: *const [constants.whoareyou_packet_size]u8,
    ephemeral_public_key: *const [33]u8,
    recipient_id: *const types.NodeId,
) [32]u8 {
    var hasher = Sha256.init(.{});
    hasher.update(proof_label);
    hasher.update(challenge_data);
    hasher.update(ephemeral_public_key);
    hasher.update(recipient_id);
    return hasher.finalResult();
}

comptime {
    std.debug.assert(agreement_label.len == 26);
    std.debug.assert(proof_label.len == 27);
    std.debug.assert(@sizeOf(Keys) == 32);
}

test {
    _ = @import("handshake_test.zig");
}
