const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const BeaconConfig = @import("config").BeaconConfig;
const ForkSeq = @import("config").ForkSeq;
const ForkTypes = @import("fork_types").ForkTypes;
const BeaconState = @import("fork_types").BeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const PqRegistrationPositionsCache = @import("../cache/pq_registration_cache.zig").PqRegistrationPositionsCache;
const ProposerRewards = @import("../cache/state_cache.zig").ProposerRewards;
const SlashingsCache = @import("../cache/slashings_cache.zig").SlashingsCache;
const buildSlashingsCacheIfNeeded = @import("../cache/slashings_cache.zig").buildFromStateIfNeeded;
const types = @import("consensus_types");
const isSlashableValidator = @import("../utils/validator.zig").isSlashableValidator;
const getProposerSlashingSignatureSets = @import("../signature_sets/proposer_slashings.zig").getProposerSlashingSignatureSets;
const verifySignature = @import("../utils/signature_sets.zig").verifySingleSignatureSet;
const slashValidator = @import("./slash_validator.zig").slashValidator;
const c = @import("constants");
const pq = @import("../utils/pq.zig");
const computeSigningRoot = @import("../utils/signing_root.zig").computeSigningRoot;

pub fn processProposerSlashing(
    comptime fork: ForkSeq,
    allocator: std.mem.Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    proposer_rewards: *ProposerRewards,
    slashings_cache: *SlashingsCache,
    pq_registration_positions: *PqRegistrationPositionsCache,
    proposer_slashing: *const ForkTypes(fork).ProposerSlashing.Type,
    verify_signatures: bool,
    diag: ?*Diagnostics,
) !void {
    errdefer Diagnostics.fallback(
        diag,
        "operation=process_proposer_slashing proposer_index={d} slot={d}",
        .{ proposer_slashing.signed_header_1.message.proposer_index, proposer_slashing.signed_header_1.message.slot },
    );
    try buildSlashingsCacheIfNeeded(allocator, state, slashings_cache);
    try assertValidProposerSlashing(fork, io, config, epoch_cache, state, proposer_slashing, verify_signatures, diag);
    const proposer_index = proposer_slashing.signed_header_1.message.proposer_index;
    try slashValidator(fork, config, epoch_cache, state, proposer_rewards, slashings_cache, pq_registration_positions, proposer_index, null, diag);
}

pub fn assertValidProposerSlashing(
    comptime fork: ForkSeq,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    state: *BeaconState(fork),
    proposer_slashing: *const ForkTypes(fork).ProposerSlashing.Type,
    verify_signature: bool,
    diag: ?*Diagnostics,
) !void {
    const header_1 = proposer_slashing.signed_header_1.message;
    const header_2 = proposer_slashing.signed_header_2.message;

    errdefer Diagnostics.fallback(
        diag,
        "operation=validate_proposer_slashing proposer_index={d} slot={d}",
        .{ header_1.proposer_index, header_1.slot },
    );
    // verify header slots match
    if (header_1.slot != header_2.slot) {
        try Diagnostics.fail(
            diag,
            error.InvalidProposerSlashingSlotMismatch,
            "first_slot={d} second_slot={d}",
            .{ header_1.slot, header_2.slot },
        );
    }

    // verify header proposer indices match
    if (header_1.proposer_index != header_2.proposer_index) {
        try Diagnostics.fail(
            diag,
            error.InvalidProposerSlashingProposerIndexMismatch,
            "first_proposer_index={d} second_proposer_index={d}",
            .{ header_1.proposer_index, header_2.proposer_index },
        );
    }

    var validators_view = try state.validators();
    const validators_len = try validators_view.length();
    if (header_1.proposer_index >= validators_len) {
        try Diagnostics.fail(
            diag,
            error.InvalidProposerSlashingProposerIndexOutOfRange,
            "proposer_index={d} validator_count={d}",
            .{ header_1.proposer_index, validators_len },
        );
    }

    // verify headers are different
    if (types.phase0.BeaconBlockHeader.value.equals(&header_1, &header_2)) {
        try Diagnostics.fail(
            diag,
            error.InvalidProposerSlashingHeadersEqual,
            "slot={d} proposer_index={d}",
            .{ header_1.slot, header_1.proposer_index },
        );
    }

    // verify the proposer is slashable
    var proposer_view = try validators_view.get(header_1.proposer_index);
    var proposer: ForkTypes(fork).Validator.Type = undefined;
    try proposer_view.toValue(undefined, &proposer);
    if (!isSlashableValidator(&proposer, epoch_cache.epoch)) {
        try Diagnostics.fail(
            diag,
            error.InvalidProposerSlashingProposerNotSlashable,
            "proposer_index={d} epoch={d} slashed={} activation_epoch={d} withdrawable_epoch={d}",
            .{ header_1.proposer_index, epoch_cache.epoch, proposer.slashed, proposer.activation_epoch, proposer.withdrawable_epoch },
        );
    }

    // verify signatures
    if (comptime fork.gte(.izar)) {
        // [Modified in PQ:EIP8530] Both headers are signed with the proposer's XMSS key
        if (verify_signature) {
            const pubkey = epoch_cache.pubkey_cache.getXmssPubkey(io, header_1.proposer_index) orelse
                try Diagnostics.fail(diag, error.PubkeyNotFound, "proposer_index={d}", .{header_1.proposer_index});
            for ([_]*const ForkTypes(fork).SignedBeaconBlockHeader.Type{ &proposer_slashing.signed_header_1, &proposer_slashing.signed_header_2 }, 0..) |signed_header, index| {
                const domain = try config.getDomain(epoch_cache.epoch, c.DOMAIN_BEACON_PROPOSER, signed_header.message.slot);
                var signing_root: [32]u8 = undefined;
                try computeSigningRoot(types.phase0.BeaconBlockHeader, &signed_header.message, domain, &signing_root);
                if (!pq.xmssVerify(&pubkey, &signing_root, &signed_header.signature)) try Diagnostics.fail(
                    diag,
                    error.InvalidProposerSlashingSignature,
                    "header={d} slot={d} proposer_index={d}",
                    .{ index + 1, header_1.slot, header_1.proposer_index },
                );
            }
        }
    } else if (verify_signature) {
        const signature_sets = try getProposerSlashingSignatureSets(
            io,
            config,
            epoch_cache,
            proposer_slashing,
            diag,
        );
        for (&signature_sets, 0..) |*signature_set, index| {
            errdefer Diagnostics.fallback(
                diag,
                "operation=verify_proposer_slashing header={d} slot={d} proposer_index={d}",
                .{ index + 1, header_1.slot, header_1.proposer_index },
            );
            if (!try verifySignature(signature_set)) {
                try Diagnostics.fail(
                    diag,
                    error.InvalidProposerSlashingSignature,
                    "header={d} slot={d} proposer_index={d}",
                    .{ index + 1, header_1.slot, header_1.proposer_index },
                );
            }
        }
    }
}
