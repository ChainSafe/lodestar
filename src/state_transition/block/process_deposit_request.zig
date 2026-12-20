const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const types = @import("consensus_types");
const DepositRequest = types.electra.DepositRequest.Type;
const PendingDeposit = types.electra.PendingDeposit.Type;
const c = @import("constants");
const std = @import("std");
const izar = @import("../utils/izar.zig");
const preregistration = @import("../utils/preregistration.zig");

pub fn processDepositRequest(comptime fork: ForkSeq, state: *BeaconState(fork), deposit_request: *const DepositRequest) !void {
    // Izar processes deposit requests in `processDepositRequestIzar`
    if (comptime fork.gte(.izar)) return error.InvalidAtFork;
    if (comptime fork == .electra) {
        const deposit_requests_start_index = try state.depositRequestsStartIndex();
        if (deposit_requests_start_index == c.UNSET_DEPOSIT_REQUESTS_START_INDEX) {
            try state.setDepositRequestsStartIndex(deposit_request.index);
        }
    }

    const pending_deposit = PendingDeposit{
        .pubkey = deposit_request.pubkey,
        .withdrawal_credentials = deposit_request.withdrawal_credentials,
        .amount = deposit_request.amount,
        .signature = deposit_request.signature,
        .slot = try state.slot(),
    };

    var pending_deposits = try state.pendingDeposits();
    try pending_deposits.pushValue(&pending_deposit);
}

/// [Modified in Izar:EIP8205:EIP8530] A deposit request that names a BLS public key is ignored, nobody could sign for
/// the validator (deposits that were pending at the upgrade are refunded instead). A preregistered key takes deposits
/// only with the withdrawal credentials and VRF root it was preregistered with, and the first one consumes it.
pub fn processDepositRequestIzar(allocator: std.mem.Allocator, state: *BeaconState(.izar), deposit_request: *const DepositRequest) !void {
    if (izar.isLegacyPubkey(&deposit_request.pubkey)) return;
    const pubkey = izar.computeDepositPubkey(&deposit_request.pubkey, &deposit_request.withdrawal_credentials);
    if (try preregistration.find(.validator, allocator, state, &pubkey)) |found| {
        if (!std.mem.eql(u8, &deposit_request.withdrawal_credentials, &found.withdrawal_credentials)) return;
        if (!std.mem.eql(u8, deposit_request.signature[0..found.vrf_root.len], &found.vrf_root)) return;
        try preregistration.remove(.validator, allocator, state, &pubkey);
    }

    const pending_deposit = PendingDeposit{
        .pubkey = deposit_request.pubkey,
        .withdrawal_credentials = deposit_request.withdrawal_credentials,
        .amount = deposit_request.amount,
        .signature = deposit_request.signature,
        .slot = try state.slot(),
    };
    var pending_deposits = try state.pendingDeposits();
    try pending_deposits.pushValue(&pending_deposit);
}
