const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const BeaconConfig = @import("config").BeaconConfig;
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const ForkTypes = @import("fork_types").ForkTypes;

const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const preset = @import("preset").preset;
const c = @import("constants");
const bls = @import("bls");
const getRandaoMix = @import("../utils/seed.zig").getRandaoMix;
const computeEpochAtSlot = @import("../utils/epoch.zig").computeEpochAtSlot;
const gloas_utils = @import("../utils/gloas.zig");
const isActiveBuilder = gloas_utils.isActiveBuilder;
const verify = @import("../utils/bls.zig").verify;
const getExecutionPayloadBidSigningRoot = @import("../signature_sets/execution_payload_bid.zig").getExecutionPayloadBidSigningRoot;
const getBlockRootAtSlot = @import("../utils/block_root.zig").getBlockRootAtSlot;
const pq = @import("../utils/pq.zig");

pub fn processExecutionPayloadBid(
    comptime fork: ForkSeq,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    state: *BeaconState(fork),
    signed_bid: *const ForkTypes(fork).SignedExecutionPayloadBid.Type,
    verify_signature: bool,
    diag: ?*Diagnostics,
) !void {
    const bid = &signed_bid.message;
    const builder_index = bid.builder_index;
    const amount = bid.value;
    errdefer Diagnostics.fallback(diag, "operation=process_execution_payload_bid builder_index={d} bid_slot={d}", .{ builder_index, bid.slot });
    const state_slot = try state.slot();
    const current_epoch = computeEpochAtSlot(state_slot);
    const max_blobs_per_block = config.getMaxBlobsPerBlock(current_epoch);
    if (bid.blob_kzg_commitments.items.len > max_blobs_per_block) {
        try Diagnostics.fail(
            diag,
            error.TooManyBlobCommitments,
            "limit={d} actual={d}",
            .{ max_blobs_per_block, bid.blob_kzg_commitments.items.len },
        );
    }

    if (builder_index == c.BUILDER_INDEX_SELF_BUILD) {
        if (amount != 0) {
            try Diagnostics.fail(diag, error.SelfBuildNonZeroAmount, "expected=0 actual={d}", .{amount});
        }
        // [Modified in PQ:EIP8530] From Izar a self-build carries the empty XMSS signature
        const empty_signature = if (comptime fork.gte(.izar)) @as([c.XMSS_SIGNATURE_SIZE]u8, @splat(0)) else c.G2_POINT_AT_INFINITY;
        if (!std.mem.eql(u8, &signed_bid.signature, &empty_signature)) {
            try Diagnostics.fail(
                diag,
                error.SelfBuildNonZeroSignature,
                "slot={d} expected=point_at_infinity",
                .{bid.slot},
            );
        }
    } else {
        var builders = try state.inner.getReadonly("builders");
        var builder: ForkTypes(fork).Builder.Type = undefined;
        try builders.getValue(builder_index, &builder);

        const finalized_epoch = try state.finalizedEpoch();
        if (!isActiveBuilder(fork, &builder, finalized_epoch)) {
            try Diagnostics.fail(
                diag,
                error.BuilderNotActive,
                "builder_index={d} deposit_epoch={d} finalized_epoch={d} withdrawable_epoch={d}",
                .{ builder_index, builder.deposit_epoch, finalized_epoch, builder.withdrawable_epoch },
            );
        }
        if (builder.version != c.PAYLOAD_BUILDER_VERSION) {
            try Diagnostics.fail(
                diag,
                error.InvalidBuilderVersion,
                "builder_index={d} expected={d} actual={d}",
                .{ builder_index, c.PAYLOAD_BUILDER_VERSION, builder.version },
            );
        }

        const pending_balance = try gloas_utils.getPendingBalanceToWithdrawForBuilder(fork, state, builder_index);
        if (!gloas_utils.isBidCovered(builder.balance, pending_balance, amount)) {
            try Diagnostics.fail(
                diag,
                error.BuilderInsufficientBalance,
                "builder_index={d} balance={d} pending_withdrawals={d} minimum_deposit={d} bid={d}",
                .{ builder_index, builder.balance, pending_balance, preset.MIN_DEPOSIT_AMOUNT, amount },
            );
        }

        if (verify_signature) {
            const is_valid = if (comptime fork.gte(.izar))
                // TODO Izar: verify XMSS signatures
                return error.XmssSignatureNotSupported
            else
                try verifyExecutionPayloadBidSignature(fork, config, &builder.pubkey, signed_bid);
            if (!is_valid) {
                try Diagnostics.fail(
                    diag,
                    error.InvalidBidSignature,
                    "builder_index={d} slot={d}",
                    .{ builder_index, bid.slot },
                );
            }
        }
    }

    if (bid.slot != state_slot) {
        try Diagnostics.fail(diag, error.BidSlotMismatch, "expected={d} actual={d}", .{ state_slot, bid.slot });
    }
    if (state_slot <= c.GENESIS_SLOT) {
        try Diagnostics.fail(diag, error.ExecutionPayloadBidAtGenesis, "slot={d}", .{state_slot});
    }

    const latest_block_hash = try state.inner.getFieldRoot("latest_block_hash");
    if (!std.mem.eql(u8, &bid.parent_block_hash, latest_block_hash)) {
        try Diagnostics.fail(
            diag,
            error.BidParentBlockHashMismatch,
            "expected=0x{x} actual=0x{x}",
            .{ latest_block_hash, &bid.parent_block_hash },
        );
    }

    if (std.mem.eql(u8, &bid.block_hash, &bid.parent_block_hash)) {
        try Diagnostics.fail(
            diag,
            error.BidBlockHashEqualsParent,
            "parent_hash=0x{x}",
            .{&bid.parent_block_hash},
        );
    }

    const parent_block_root = try getBlockRootAtSlot(fork, state, state_slot - 1, diag);
    if (!std.mem.eql(u8, &bid.parent_block_root, parent_block_root)) {
        try Diagnostics.fail(
            diag,
            error.BidParentBlockRootMismatch,
            "expected=0x{x} actual=0x{x}",
            .{ parent_block_root, &bid.parent_block_root },
        );
    }

    const state_randao = try getRandaoMix(fork, state, current_epoch);
    if (!std.mem.eql(u8, &bid.prev_randao, state_randao)) {
        try Diagnostics.fail(
            diag,
            error.BidPrevRandaoMismatch,
            "expected=0x{x} actual=0x{x}",
            .{ state_randao, &bid.prev_randao },
        );
    }

    if (amount > 0) {
        const pending_payment = ForkTypes(fork).BuilderPendingPayment.Type{
            .weight = 0,
            .withdrawal = .{
                .fee_recipient = bid.fee_recipient,
                .amount = amount,
                .builder_index = builder_index,
            },
            .proposer_index = try epoch_cache.getBeaconProposer(state_slot, diag),
        };
        var builder_pending_payments = try state.inner.get("builder_pending_payments");
        const payment_index = preset.SLOTS_PER_EPOCH + (bid.slot % preset.SLOTS_PER_EPOCH);
        try builder_pending_payments.setValue(payment_index, &pending_payment);
    }

    try state.inner.setValue("latest_execution_payload_bid", bid);
}

fn verifyExecutionPayloadBidSignature(
    comptime fork: ForkSeq,
    config: *const BeaconConfig,
    pubkey: *const @FieldType(ForkTypes(fork).Builder.Type, "pubkey"),
    signed_bid: *const ForkTypes(fork).SignedExecutionPayloadBid.Type,
) !bool {
    const signing_root = try getExecutionPayloadBidSigningRoot(fork, config, &signed_bid.message);
    if (comptime fork.gte(.izar)) return pq.xmssVerify(pubkey, &signing_root, &signed_bid.signature);

    const public_key = bls.PublicKey.uncompress(pubkey) catch return false;
    const signature = bls.Signature.uncompress(&signed_bid.signature) catch return false;
    verify(&signing_root, &public_key, &signature, .{ .sig_groupcheck = true, .pk_validate = true }) catch return false;
    return true;
}

test {
    _ = @import("process_execution_payload_bid_test.zig");
}
