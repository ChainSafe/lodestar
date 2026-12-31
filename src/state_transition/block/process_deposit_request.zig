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

/// `queue_legacy_deposit_refund`: queues the full amount of a deposit made through the deposit contract of before the
/// upgrade to the execution address of its withdrawal credentials. Credentials without one receive no refund.
pub fn queueLegacyDepositRefund(state: *BeaconState(.izar), credentials: *const [32]u8, amount: u64) !void {
    switch (credentials[0]) {
        c.ETH1_ADDRESS_WITHDRAWAL_PREFIX, c.COMPOUNDING_WITHDRAWAL_PREFIX, c.BUILDER_WITHDRAWAL_PREFIX => {},
        else => return,
    }
    const withdrawal: types.izar.BuilderPendingWithdrawal.Type = .{
        .fee_recipient = credentials[12..32].*,
        .amount = amount,
        .builder_index = c.BUILDER_INDEX_DEPOSIT_REFUND,
    };
    var builder_pending_withdrawals = try state.inner.get("builder_pending_withdrawals");
    try builder_pending_withdrawals.pushValue(&withdrawal);
    try state.inner.set("builder_pending_withdrawals", builder_pending_withdrawals);
}

pub fn processValidatorDepositRequest(state: *BeaconState(.izar), request: *const types.izar.ValidatorDepositRequest.Type) !void {
    const pending_deposit: types.izar.PendingValidatorDeposit.Type = .{
        .pubkey = request.pubkey,
        .vrf_root = request.vrf_root,
        .execution_address = request.execution_address,
        .max_effective_balance = request.max_effective_balance,
        .amount = request.amount,
        .slot = try state.slot(),
    };
    var pending_deposits = try state.inner.get("pending_validator_deposits");
    try pending_deposits.pushValue(&pending_deposit);
    try state.inner.set("pending_validator_deposits", pending_deposits);
}
