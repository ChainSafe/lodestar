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
const izar = @import("../utils/izar.zig");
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
    if (!gloas_utils.isBuilderWithdrawalCredential(&request.withdrawal_credentials)) return;

    const pubkey = if (comptime fork.gte(.izar))
        izar.padXmssPubkey(&izar.computeDepositPubkey(&request.pubkey, &request.withdrawal_credentials))
    else
        request.pubkey;
    if (comptime fork.gte(.izar)) {
        if (try preregistration.find(.builder, state, pubkey[8..48])) |found| {
            if (!std.mem.eql(u8, &found.withdrawal_credentials, &request.withdrawal_credentials)) return;
            try preregistration.remove(.builder, allocator, state, pubkey[8..48]);
        }
    }
    const builder_index = if (indexed) |cache| cache.find(&pubkey) else try findBuilderIndexByPubkey(fork, state, &pubkey);
    if (builder_index) |idx| {
        var builders = try state.inner.get("builders");
        var builder: ForkTypes(fork).Builder.Type = undefined;
        try builders.getValue(idx, &builder);

        if (comptime fork.gte(.izar)) {
            // The derived key is bound to the credentials, but an upgraded builder could hold it under another address
            if (izar.isLegacyPubkey(&request.pubkey) and !std.mem.eql(u8, &builder.execution_address, request.withdrawal_credentials[12..32])) return;
        }

        if (builder.withdrawable_epoch != c.FAR_FUTURE_EPOCH and builder.balance == 0) {
            builder.withdrawable_epoch = computeEpochAtSlot(try state.slot()) + config.chain.MIN_BUILDER_WITHDRAWABILITY_DELAY;
        }

        builder.balance = try std.math.add(u64, builder.balance, request.amount);

        try builders.setValue(idx, &builder);
        return;
    }

    if (comptime fork.lt(.izar)) {
        if (!isValidBuilderDepositSignature(
            config,
            &request.pubkey,
            &request.withdrawal_credentials,
            request.amount,
            request.signature,
        )) {
            return;
        }
    }

    var execution_address: types.primitive.ExecutionAddress.Type = undefined;
    @memcpy(&execution_address, request.withdrawal_credentials[12..32]);

    if (indexed) |cache| {
        try cache.addBuilder(&pubkey, &execution_address, request.amount);
    } else {
        try addBuilderToRegistry(
            fork,
            state,
            &pubkey,
            c.PAYLOAD_BUILDER_VERSION,
            &execution_address,
            request.amount,
            try state.slot(),
        );
    }

    if (comptime fork.gte(.izar)) {
        if (izar.isLegacyPubkey(&request.pubkey)) {
            const index = if (indexed) |cache| cache.find(&pubkey) else try findBuilderIndexByPubkey(fork, state, &pubkey);
            try gloas_utils.initiateBuilderExit(fork, config, state, index.?);
        }
    }
}
