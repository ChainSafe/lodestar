const std = @import("std");
const Shake256 = std.crypto.hash.sha3.Shake256;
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

fn shakeLegacy(input: anytype, domain: LegacyDomain) [40]u8 {
    var out: [40]u8 = undefined;
    Shake256.hash(input ++ [_]u8{@backingInt(domain)}, &out, .{});
    return out;
}

/// XMSS public key that a deposit naming `pubkey` is for. A deposit made for a BLS public key creates a validator or
/// builder that nobody can sign for, which is exited at once to refund the withdrawal credentials
pub fn computeDepositPubkey(pubkey: *const BLSPubkey, withdrawal_credentials: *const [32]u8) XmssPubkey {
    if (!isLegacyPubkey(pubkey)) return pubkey[8..48].*;
    return shakeLegacy(pubkey ++ withdrawal_credentials.*, .deposit_pubkey);
}

pub fn computeDepositVrfRoot(pubkey: *const BLSPubkey, signature: *const [96]u8) VrfRoot {
    return if (isLegacyPubkey(pubkey)) computeLegacyVrfRoot(pubkey) else signature[0..40].*;
}

/// XMSS public key of a validator or builder without a registration. Nobody can sign with it
pub fn computeLegacyXmssPubkey(pubkey: *const BLSPubkey) XmssPubkey {
    return shakeLegacy(pubkey, .xmss_pubkey);
}

pub fn computeLegacyVrfRoot(pubkey: *const BLSPubkey) VrfRoot {
    return shakeLegacy(pubkey, .vrf_root);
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
    try validators.getValue(undefined, @intCast(index), &validator);
    return if (std.mem.eql(u8, &validator.pubkey, pubkey)) index else null;
}
