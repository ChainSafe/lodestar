const std = @import("std");
const Allocator = std.mem.Allocator;
const preset = @import("preset").preset;
const ct = @import("consensus_types");
const BeaconState = @import("fork_types").BeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const PendingDeposit = ct.electra.PendingDeposit.Type;
const pq = @import("../utils/pq.zig");
const izar = @import("../utils/izar.zig");
const preregistration = @import("../utils/preregistration.zig");

/// [New in PQ:EIP8205] Preregisters `request.pubkey` with its withdrawal credentials and VRF root,
/// unless the preregistrations are full or the key is already preregistered, a validator, or in
/// a pending deposit.
pub fn processValidatorPreregistrationRequest(
    allocator: Allocator,
    io: std.Io,
    epoch_cache: *const EpochCache,
    state: *BeaconState(.izar),
    request: *const ct.izar.ValidatorPreregistrationRequest.Type,
) !void {
    if (try preregistration.count(.validator, state) >= preset.PREREGISTRATIONS_LIMIT) return;
    if (try preregistration.find(.validator, allocator, state, &request.pubkey) != null) return;
    if (try izar.findXmssValidatorIndex(io, epoch_cache, state, &request.pubkey) != null) return;
    if (try isPendingValidator(state, &request.pubkey)) return;

    try preregistration.append(.validator, state, &.{
        .pubkey = request.pubkey,
        .withdrawal_credentials = request.withdrawal_credentials,
        .vrf_root = request.vrf_root,
        .expiry_epoch = epoch_cache.epoch + preset.PREREGISTRATION_EXPIRY_EPOCHS,
    });
}

/// [New in PQ:EIP8205] Preregisters `request.pubkey` with its withdrawal credentials, unless the
/// preregistrations are full or the key is already preregistered or a builder.
pub fn processBuilderPreregistrationRequest(
    allocator: Allocator,
    epoch_cache: *const EpochCache,
    state: *BeaconState(.izar),
    request: *const ct.izar.BuilderPreregistrationRequest.Type,
) !void {
    if (try preregistration.count(.builder, state) >= preset.PREREGISTRATIONS_LIMIT) return;
    if (try preregistration.find(.builder, allocator, state, &request.pubkey) != null) return;

    var builders = try state.inner.get("builders");
    try builders.commit();
    const len = try builders.length();
    var it = builders.iteratorReadonly(0);
    for (0..len) |_| {
        const builder = (try it.nextValue()).?;
        if (std.mem.eql(u8, &builder.pubkey, &request.pubkey)) return;
    }

    try preregistration.append(.builder, state, &.{
        .pubkey = request.pubkey,
        .withdrawal_credentials = request.withdrawal_credentials,
        .expiry_epoch = epoch_cache.epoch + preset.PREREGISTRATION_EXPIRY_EPOCHS,
    });
}

/// [Modified in PQ:EIP8530] `is_pending_validator` for an XMSS key.
fn isPendingValidator(state: *BeaconState(.izar), pubkey: *const pq.XmssPubkey) !bool {
    var pending_deposits = try state.pendingDeposits();
    try pending_deposits.commit();
    const len = try pending_deposits.length();
    var it = pending_deposits.iteratorReadonly(0);
    for (0..len) |_| {
        const deposit = (try it.nextValue()).?;
        const deposit_pubkey = pq.computeValidatorDepositPubkey(&deposit.pubkey, &deposit.withdrawal_credentials);
        if (std.mem.eql(u8, &deposit_pubkey, pubkey)) return true;
    }
    return false;
}
