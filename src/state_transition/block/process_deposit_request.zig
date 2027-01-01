const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const types = @import("consensus_types");
const DepositRequest = types.electra.DepositRequest.Type;
const PendingDeposit = types.electra.PendingDeposit.Type;
const c = @import("constants");

pub fn processDepositRequest(comptime fork: ForkSeq, state: *BeaconState(fork), deposit_request: *const DepositRequest) !void {
    // Izar refunds deposit requests, see `queueLegacyDepositRefund`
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

/// `queue_legacy_deposit_refund`: queues a withdrawal of the amount of a deposit for a BLS public key to the execution
/// address in its withdrawal credentials. A deposit without one is not refunded.
pub fn queueLegacyDepositRefund(state: *BeaconState(.izar), withdrawal_credentials: *const [32]u8, amount: u64) !void {
    switch (withdrawal_credentials[0]) {
        c.ETH1_ADDRESS_WITHDRAWAL_PREFIX, c.COMPOUNDING_WITHDRAWAL_PREFIX, c.BUILDER_WITHDRAWAL_PREFIX => {},
        else => return,
    }
    var withdrawals = try state.inner.get("builder_pending_withdrawals");
    try withdrawals.pushValue(&.{
        .fee_recipient = withdrawal_credentials[12..32].*,
        .amount = amount,
        .builder_index = c.BUILDER_INDEX_DEPOSIT_REFUND,
    });
}

pub fn processValidatorDepositRequest(state: *BeaconState(.izar), request: *const types.izar.ValidatorDepositRequest.Type) !void {
    var pending_deposits = try state.pendingValidatorDeposits();
    try pending_deposits.pushValue(&.{
        .pubkey = request.pubkey,
        .vrf_root = request.vrf_root,
        .execution_address = request.execution_address,
        .max_effective_balance = request.max_effective_balance,
        .amount = request.amount,
        .slot = try state.slot(),
    });
}
