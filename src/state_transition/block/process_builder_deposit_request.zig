const std = @import("std");
const Allocator = std.mem.Allocator;
const BeaconConfig = @import("config").BeaconConfig;
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const ForkTypes = @import("fork_types").ForkTypes;
const types = @import("consensus_types");
const c = @import("constants");
const computeEpochAtSlot = @import("../utils/epoch.zig").computeEpochAtSlot;
const gloas_utils = @import("../utils/gloas.zig");
const addBuilderToRegistry = gloas_utils.addBuilderToRegistry;
const findBuilderIndexByPubkey = gloas_utils.findBuilderIndexByPubkey;
const isValidBuilderDepositSignature = gloas_utils.isValidBuilderDepositSignature;
const IndexedBuilderState = @import("indexed_builder_state.zig").IndexedBuilderState;
const pq = @import("../utils/pq.zig");
const preregistration = @import("../utils/preregistration.zig");

pub fn processBuilderDepositRequest(
    comptime fork: ForkSeq,
    allocator: Allocator,
    config: *const BeaconConfig,
    state: *BeaconState(fork),
    request: *const ForkTypes(fork).BuilderDepositRequest.Type,
) !void {
    try processBuilderDepositRequestWithIndex(fork, allocator, config, state, request, null);
}

pub fn processBuilderDepositRequestWithIndex(
    comptime fork: ForkSeq,
    allocator: Allocator,
    config: *const BeaconConfig,
    state: *BeaconState(fork),
    request: *const ForkTypes(fork).BuilderDepositRequest.Type,
    indexed: ?*IndexedBuilderState(fork),
) !void {
    if (comptime fork.gte(.izar)) return processBuilderDepositRequestIzar(allocator, config, state, request, indexed);
    if (!gloas_utils.isBuilderWithdrawalCredential(&request.withdrawal_credentials)) return;

    const builder_index = if (indexed) |cache| cache.find(&request.pubkey) else try findBuilderIndexByPubkey(fork, allocator, state, &request.pubkey);
    if (builder_index) |idx| {
        var builders = try state.inner.get("builders");
        var builder: ForkTypes(fork).Builder.Type = undefined;
        try builders.getValue(allocator, idx, &builder);

        if (builder.withdrawable_epoch != c.FAR_FUTURE_EPOCH and builder.balance == 0) {
            builder.withdrawable_epoch = computeEpochAtSlot(try state.slot()) + config.chain.MIN_BUILDER_WITHDRAWABILITY_DELAY;
        }

        builder.balance = try std.math.add(u64, builder.balance, request.amount);

        try builders.setValue(idx, &builder);
        return;
    }

    if (!isValidBuilderDepositSignature(
        config,
        &request.pubkey,
        &request.withdrawal_credentials,
        request.amount,
        request.signature,
    )) {
        return;
    }

    var execution_address: types.primitive.ExecutionAddress.Type = undefined;
    @memcpy(&execution_address, request.withdrawal_credentials[12..32]);

    if (indexed) |cache| return cache.addBuilder(&request.pubkey, &execution_address, request.amount);
    try addBuilderToRegistry(
        fork,
        allocator,
        state,
        &request.pubkey,
        c.PAYLOAD_BUILDER_VERSION,
        &execution_address,
        request.amount,
        try state.slot(),
    );
}

/// [Modified in PQ:EIP8205:EIP8530] A builder deposit names an XMSS key, or a BLS key whose builder
/// is exited at once. It carries no signature: a preregistration binds the key to its withdrawal
/// credentials.
fn processBuilderDepositRequestIzar(
    allocator: Allocator,
    config: *const BeaconConfig,
    state: *BeaconState(.izar),
    request: *const ForkTypes(.izar).BuilderDepositRequest.Type,
    indexed: ?*IndexedBuilderState(.izar),
) !void {
    if (!gloas_utils.isBuilderWithdrawalCredential(&request.withdrawal_credentials)) return;

    const pubkey = pq.computeDepositPubkey(&request.pubkey);
    if (try preregistration.find(.builder, allocator, state, &pubkey)) |found| {
        if (!std.mem.eql(u8, &found.withdrawal_credentials, &request.withdrawal_credentials)) return;
        try preregistration.remove(.builder, allocator, state, &pubkey);
    }

    const builder_index = if (indexed) |cache| cache.find(&pubkey) else try findBuilderIndexByPubkey(.izar, allocator, state, &pubkey);
    if (builder_index) |idx| {
        var builders = try state.inner.get("builders");
        var builder: ForkTypes(.izar).Builder.Type = undefined;
        try builders.getValue(allocator, idx, &builder);
        if (builder.withdrawable_epoch != c.FAR_FUTURE_EPOCH and builder.balance == 0) {
            builder.withdrawable_epoch = computeEpochAtSlot(try state.slot()) + config.chain.MIN_BUILDER_WITHDRAWABILITY_DELAY;
        }
        builder.balance = try std.math.add(u64, builder.balance, request.amount);
        try builders.setValue(idx, &builder);
        return;
    }

    var execution_address: types.primitive.ExecutionAddress.Type = undefined;
    @memcpy(&execution_address, request.withdrawal_credentials[12..32]);
    if (indexed) |cache| {
        try cache.addBuilder(&pubkey, &execution_address, request.amount);
    } else {
        try addBuilderToRegistry(.izar, allocator, state, &pubkey, c.PAYLOAD_BUILDER_VERSION, &execution_address, request.amount, try state.slot());
    }
    if (pq.isLegacyPubkey(&request.pubkey)) {
        const index = (if (indexed) |cache| cache.find(&pubkey) else try findBuilderIndexByPubkey(.izar, allocator, state, &pubkey)) orelse return error.BuilderNotAdded;
        try gloas_utils.initiateBuilderExit(.izar, config, state, index);
    }
}
