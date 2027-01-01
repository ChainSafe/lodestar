const std = @import("std");
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const ct = @import("consensus_types");
const ValidatorIndex = ct.primitive.ValidatorIndex.Type;
const BLSPubkey = ct.primitive.BLSPubkey.Type;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;

pub const XmssPubkey = [40]u8;

/// Precedes an XMSS public key in the 48 bytes of a request. No compressed BLS public key starts with it
const xmss_deposit_prefix: [8]u8 = @splat(0);

pub fn padXmssPubkey(xmss_pubkey: *const XmssPubkey) BLSPubkey {
    return xmss_deposit_prefix ++ xmss_pubkey.*;
}

pub fn isLegacyPubkey(pubkey: *const BLSPubkey) bool {
    return !std.mem.startsWith(u8, pubkey, &xmss_deposit_prefix);
}

/// The 48 bytes by which a withdrawal, consolidation or builder exit request of `fork` names the holder of `pubkey`
pub fn requestPubkey(comptime fork: ForkSeq, pubkey: anytype) BLSPubkey {
    return if (comptime fork.gte(.izar)) padXmssPubkey(pubkey) else pubkey.*;
}

/// XMSS public key of a validator or builder without a registration. Nobody can sign with it
pub fn computeLegacyXmssPubkey(pubkey: *const BLSPubkey) XmssPubkey {
    return pubkey[0..40].*;
}

/// The validator of `state` that a request naming `pubkey` is for. From Izar a BLS public key names none. Before Izar
/// only validators that were activated are found, use `EpochCache.getValidatorIndex` for the others.
pub fn findValidatorIndex(
    comptime fork: ForkSeq,
    io: std.Io,
    epoch_cache: *const EpochCache,
    state: *BeaconState(fork),
    pubkey: *const BLSPubkey,
) !?ValidatorIndex {
    if (comptime fork.lt(.izar)) return epoch_cache.getValidatorIndex(io, state, pubkey);
    if (isLegacyPubkey(pubkey)) return null;
    return findXmssValidatorIndex(io, epoch_cache, state, pubkey[8..48]);
}

/// The validator of `state` that holds `pubkey`. The cache holds the indices of all branches, at most one is of `state`
pub fn findXmssValidatorIndex(io: std.Io, epoch_cache: *const EpochCache, state: *BeaconState(.izar), pubkey: *const XmssPubkey) !?ValidatorIndex {
    const validator_count = try state.validatorsCount();
    var validators = try state.validators();
    var validator: ct.izar.Validator.Type = undefined;
    var ordinal: u32 = 0;
    while (epoch_cache.pubkey_cache.getXmss(io, pubkey.*, ordinal)) |index| : (ordinal += 1) {
        if (index >= validator_count) continue;
        try validators.getValue(@intCast(index), &validator);
        if (std.mem.eql(u8, &validator.pubkey, pubkey)) return index;
    }
    return null;
}
