const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const std = @import("std");
const BeaconConfig = @import("config").BeaconConfig;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const SingleSignatureSet = @import("../utils/signature_sets.zig").SingleSignatureSet;
const c = @import("constants");
const types = @import("consensus_types");
const Root = types.primitive.Root;
const computeBlockSigningRoot = @import("../utils/signing_root.zig").computeBlockSigningRoot;
const computeSigningRoot = @import("../utils/signing_root.zig").computeSigningRoot;
const verifySignatureSet = @import("../utils/signature_sets.zig").verifySingleSignatureSet;
const AnySignedBeaconBlock = @import("fork_types").AnySignedBeaconBlock;
const pq = @import("../utils/pq.zig");

pub fn verifyProposerSignature(
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    signed_block: AnySignedBeaconBlock,
    diag: ?*Diagnostics,
) !bool {
    // [Modified in PQ:EIP8530] Izar blocks are signed with the proposer's XMSS key
    if (signed_block == .full_izar) {
        const block = signed_block.beaconBlock();
        const domain = try config.getDomain(epoch_cache.epoch, c.DOMAIN_BEACON_PROPOSER, block.slot());
        var signing_root: [32]u8 = undefined;
        try computeBlockSigningRoot(block, domain, &signing_root);
        const pubkey = epoch_cache.pubkey_cache.getXmssPubkey(io, block.proposerIndex()) orelse
            try Diagnostics.fail(diag, error.InvalidProposerIndex, "slot={d} proposer_index={d}", .{ block.slot(), block.proposerIndex() });
        return pq.xmssVerify(&pubkey, &signing_root, &signed_block.full_izar.signature);
    }
    const signature_set = try getBlockProposerSignatureSet(
        io,
        config,
        epoch_cache,
        signed_block,
        diag,
    );
    return try verifySignatureSet(&signature_set);
}

pub fn getBlockProposerSignatureSet(
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    signed_block: AnySignedBeaconBlock,
    diag: ?*Diagnostics,
) !SingleSignatureSet {
    const block = signed_block.beaconBlock();
    const domain = try config.getDomain(epoch_cache.epoch, c.DOMAIN_BEACON_PROPOSER, block.slot());
    // var signing_root: Root = undefined;
    var signing_root_buf: [32]u8 = undefined;
    try computeBlockSigningRoot(block, domain, &signing_root_buf);

    // Root.uncompressFromBytes(&signing_root_buf, &signing_root);

    // The proposer index isn't validated until processBlockHeader, so a malicious block could
    // put an out-of-range value here.
    const proposer_index = block.proposerIndex();
    const pubkey = epoch_cache.pubkey_cache.getPubkey(io, proposer_index) orelse
        try Diagnostics.fail(diag, error.InvalidProposerIndex, "slot={d} proposer_index={d}", .{ block.slot(), proposer_index });

    return .{
        .pubkey = pubkey,
        .signing_root = signing_root_buf,
        .signature = (try signed_block.signature()).*,
    };
}

pub fn getBlockHeaderProposerSignatureSet(
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    signed_block_header: *const types.phase0.SignedBeaconBlockHeader.Type,
    diag: ?*Diagnostics,
) !SingleSignatureSet {
    const domain = try config.getDomain(epoch_cache.epoch, c.DOMAIN_BEACON_PROPOSER, signed_block_header.message.slot);
    var signing_root: Root = undefined;
    try computeSigningRoot(types.phase0.SignedBeaconBlockHeader, signed_block_header, domain, &signing_root);

    return .{
        .pubkey = epoch_cache.pubkey_cache.getPubkey(io, signed_block_header.message.proposer_index) orelse
            try Diagnostics.fail(
                diag,
                error.PubkeyNotFound,
                "slot={d} proposer_index={d}",
                .{ signed_block_header.message.slot, signed_block_header.message.proposer_index },
            ),
        .signing_root = signing_root,
        .signature = signed_block_header.signature,
    };
}
