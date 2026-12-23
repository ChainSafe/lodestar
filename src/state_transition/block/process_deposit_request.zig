const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const types = @import("consensus_types");
const DepositRequest = types.electra.DepositRequest.Type;
const PendingDeposit = types.electra.PendingDeposit.Type;
const c = @import("constants");
const izar = @import("../utils/izar.zig");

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

/// [Modified in PQ:EIP8530] A deposit request that names a BLS public key is ignored, and its
/// amount is not credited.
pub fn processDepositRequestIzar(state: *BeaconState(.izar), deposit_request: *const DepositRequest) !void {
    if (izar.isLegacyPubkey(&deposit_request.pubkey)) return;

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
