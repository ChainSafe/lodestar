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

const LegacyDomain = enum(u8) { xmss_pubkey = 0, vrf_root = 1 };

pub fn padXmssPubkey(xmss_pubkey: *const XmssPubkey) BLSPubkey {
    return xmss_deposit_prefix ++ xmss_pubkey.*;
}

pub fn isLegacyPubkey(pubkey: *const BLSPubkey) bool {
    return !std.mem.startsWith(u8, pubkey, &xmss_deposit_prefix);
}

fn shakeLegacy(pubkey: *const BLSPubkey, domain: LegacyDomain) [40]u8 {
    var out: [40]u8 = undefined;
    Shake256.hash(pubkey ++ [_]u8{@backingInt(domain)}, &out, .{});
    return out;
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
    const cache = epoch_cache.pubkey_cache;
    const index = (if (comptime fork.gte(.izar)) cache.getXmss(io, pubkey.*) else cache.get(io, pubkey.*)) orelse return null;
    if (index >= try state.validatorsCount()) return null;
    if (comptime fork.gte(.izar)) {
        var validators = try state.validators();
        var validator = try validators.getReadonly(@intCast(index));
        var actual: BLSPubkey = undefined;
        try validator.getValue(undefined, "pubkey", &actual);
        if (!std.mem.eql(u8, &actual, pubkey)) return null;
    }
    return index;
}
