const std = @import("std");
const Keccak256 = std.crypto.hash.sha3.Keccak256;
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const ct = @import("consensus_types");
const ValidatorIndex = ct.primitive.ValidatorIndex.Type;
const BLSPubkey = ct.primitive.BLSPubkey.Type;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;

pub const XmssPubkey = [40]u8;
pub const VrfRoot = [40]u8;

/// Precedes an XMSS public key in the 48 bytes of a deposit or request. No compressed BLS public key starts with it
const xmss_deposit_prefix: [8]u8 = @splat(0);

const LegacyDomain = enum(u8) { xmss_pubkey = 0, vrf_root = 1, deposit_pubkey = 2 };

pub fn padXmssPubkey(xmss_pubkey: *const XmssPubkey) BLSPubkey {
    return xmss_deposit_prefix ++ xmss_pubkey.*;
}

pub fn isLegacyPubkey(pubkey: *const BLSPubkey) bool {
    return !std.mem.startsWith(u8, pubkey, &xmss_deposit_prefix);
}

/// The 48 bytes by which a deposit or request of `fork` names the holder of `pubkey`
pub fn requestPubkey(comptime fork: ForkSeq, pubkey: anytype) BLSPubkey {
    return if (comptime fork.gte(.izar)) padXmssPubkey(pubkey) else pubkey.*;
}

/// The digest of `input` and `domain`, followed by 8 zero bytes
fn hashLegacy(input: anytype, domain: LegacyDomain) [40]u8 {
    var out: [40]u8 = @splat(0);
    Keccak256.hash(input ++ [_]u8{@backingInt(domain)}, out[0..32], .{});
    return out;
}

/// XMSS public key of the validator that a deposit naming `pubkey` is for. A deposit made for a BLS public key gets the
/// key that the upgrade gives a validator with that BLS public key, and its validator is exited at once
pub fn computeDepositPubkey(pubkey: *const BLSPubkey) XmssPubkey {
    return if (isLegacyPubkey(pubkey)) computeLegacyXmssPubkey(pubkey) else pubkey[8..48].*;
}

/// XMSS public key that a builder deposit naming `pubkey` is for. A builder deposit made for a BLS public key creates a
/// builder that nobody can sign for, which is exited at once to refund the withdrawal credentials
pub fn computeBuilderDepositPubkey(pubkey: *const BLSPubkey, withdrawal_credentials: *const [32]u8) XmssPubkey {
    if (!isLegacyPubkey(pubkey)) return pubkey[8..48].*;
    return hashLegacy(pubkey ++ withdrawal_credentials.*, .deposit_pubkey);
}

pub fn computeDepositVrfRoot(pubkey: *const BLSPubkey, signature: *const [96]u8) VrfRoot {
    return if (isLegacyPubkey(pubkey)) computeLegacyVrfRoot(pubkey) else signature[0..40].*;
}

/// Whether a derived key can equal `xmss_pubkey`
pub fn isLegacyDigestShape(xmss_pubkey: *const XmssPubkey) bool {
    return std.mem.allEqual(u8, xmss_pubkey[32..], 0);
}

/// XMSS public key of a validator or builder without a registration. Nobody can sign with it
pub fn computeLegacyXmssPubkey(pubkey: *const BLSPubkey) XmssPubkey {
    return hashLegacy(pubkey, .xmss_pubkey);
}

pub fn computeLegacyVrfRoot(pubkey: *const BLSPubkey) VrfRoot {
    return hashLegacy(pubkey, .vrf_root);
}

/// The validator of `state` that a deposit or request naming `pubkey` is for. From Izar a BLS public key names none.
pub fn findValidatorIndex(
    comptime fork: ForkSeq,
    io: std.Io,
    epoch_cache: *const EpochCache,
    state: *BeaconState(fork),
    pubkey: *const BLSPubkey,
) !?ValidatorIndex {
    if (comptime fork.lt(.izar)) {
        const index = epoch_cache.pubkey_cache.get(io, pubkey.*) orelse return null;
        return if (index < try state.validatorsCount()) index else null;
    }
    if (isLegacyPubkey(pubkey)) return null;
    return findXmssValidatorIndex(io, epoch_cache, state, pubkey[8..48]);
}

pub fn findXmssValidatorIndex(io: std.Io, epoch_cache: *const EpochCache, state: *BeaconState(.izar), pubkey: *const XmssPubkey) !?ValidatorIndex {
    const index = epoch_cache.pubkey_cache.getXmss(io, pubkey.*) orelse return null;
    if (index >= try state.validatorsCount()) return null;
    var validators = try state.validators();
    var validator: ct.izar.Validator.Type = undefined;
    try validators.getValue(@intCast(index), &validator);
    return if (std.mem.eql(u8, &validator.pubkey, pubkey)) index else null;
}

test "legacy keys are the keccak256 digest of the BLS public key and a domain, followed by 8 zero bytes" {
    const pubkey: BLSPubkey = @splat(0x99);
    var withdrawal_credentials: [32]u8 = @splat(0);
    withdrawal_credentials[0] = 0x02;
    @memset(withdrawal_credentials[12..], 0x77);
    var expected: [40]u8 = undefined;

    _ = try std.fmt.hexToBytes(&expected, "a66ddf8e36ba30030d547acd5f8fe97d1bdba4a65d579018606e37e2bfc7e43f0000000000000000");
    try std.testing.expectEqualSlices(u8, &expected, &computeLegacyXmssPubkey(&pubkey));
    _ = try std.fmt.hexToBytes(&expected, "307b73d0364ef5d33df6fe78afa02a101f1eff8bca1d9472c7a76e77b135e4190000000000000000");
    try std.testing.expectEqualSlices(u8, &expected, &computeLegacyVrfRoot(&pubkey));
    _ = try std.fmt.hexToBytes(&expected, "bfca1ba361a83c7ced80bc99e1dc680f3c40238f2a8da65875c5079ad9086fc50000000000000000");
    try std.testing.expectEqualSlices(u8, &expected, &computeBuilderDepositPubkey(&pubkey, &withdrawal_credentials));
    try std.testing.expectEqualSlices(u8, &computeLegacyXmssPubkey(&pubkey), &computeDepositPubkey(&pubkey));
}
