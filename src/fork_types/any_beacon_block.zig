const std = @import("std");

const ForkSeq = @import("config").ForkSeq;
const ct = @import("consensus_types");
const Slot = ct.primitive.Slot.Type;
const ValidatorIndex = ct.primitive.ValidatorIndex.Type;
const Root = ct.primitive.Root.Type;
const BlockType = @import("./block_type.zig").BlockType;
const AnyExecutionPayload = @import("./any_execution_payload.zig").AnyExecutionPayload;
const BeaconBlock = @import("./beacon_block.zig").BeaconBlock;

fn deserializeSignedBlock(
    comptime SignedBlock: type,
    allocator: std.mem.Allocator,
    bytes: []const u8,
) !*SignedBlock.Type {
    const signed_block = try allocator.create(SignedBlock.Type);
    errdefer allocator.destroy(signed_block);

    signed_block.* = SignedBlock.default_value;
    errdefer SignedBlock.value.deinit(allocator, signed_block);

    try SignedBlock.bytes.toValue(allocator, bytes, signed_block);
    return signed_block;
}

pub const AnySignedBeaconBlock = union(enum) {
    phase0: *ct.phase0.SignedBeaconBlock.Type,
    altair: *ct.altair.SignedBeaconBlock.Type,
    full_bellatrix: *ct.bellatrix.SignedBeaconBlock.Type,
    blinded_bellatrix: *ct.bellatrix.SignedBlindedBeaconBlock.Type,
    full_capella: *ct.capella.SignedBeaconBlock.Type,
    blinded_capella: *ct.capella.SignedBlindedBeaconBlock.Type,
    full_deneb: *ct.deneb.SignedBeaconBlock.Type,
    blinded_deneb: *ct.deneb.SignedBlindedBeaconBlock.Type,
    full_electra: *ct.electra.SignedBeaconBlock.Type,
    blinded_electra: *ct.electra.SignedBlindedBeaconBlock.Type,
    full_fulu: *ct.fulu.SignedBeaconBlock.Type,
    blinded_fulu: *ct.fulu.SignedBlindedBeaconBlock.Type,
    full_gloas: *ct.gloas.SignedBeaconBlock.Type,
    full_heze: *ct.heze.SignedBeaconBlock.Type,
    full_izar: *ct.izar.SignedBeaconBlock.Type,

    pub fn deserialize(allocator: std.mem.Allocator, block_type: BlockType, fork_seq: ForkSeq, bytes: []const u8) !AnySignedBeaconBlock {
        switch (fork_seq) {
            .phase0 => {
                if (block_type != .full) return error.InvalidBlockTypeForFork;
                const signed_block = try deserializeSignedBlock(
                    ct.phase0.SignedBeaconBlock,
                    allocator,
                    bytes,
                );
                return .{ .phase0 = signed_block };
            },
            .altair => {
                if (block_type != .full) return error.InvalidBlockTypeForFork;
                const signed_block = try deserializeSignedBlock(
                    ct.altair.SignedBeaconBlock,
                    allocator,
                    bytes,
                );
                return .{ .altair = signed_block };
            },
            .bellatrix => {
                if (block_type == .full) {
                    const signed_block = try deserializeSignedBlock(
                        ct.bellatrix.SignedBeaconBlock,
                        allocator,
                        bytes,
                    );
                    return .{ .full_bellatrix = signed_block };
                } else {
                    const signed_block = try deserializeSignedBlock(
                        ct.bellatrix.SignedBlindedBeaconBlock,
                        allocator,
                        bytes,
                    );
                    return .{ .blinded_bellatrix = signed_block };
                }
            },
            .capella => {
                if (block_type == .full) {
                    const signed_block = try deserializeSignedBlock(
                        ct.capella.SignedBeaconBlock,
                        allocator,
                        bytes,
                    );
                    return .{ .full_capella = signed_block };
                } else {
                    const signed_block = try deserializeSignedBlock(
                        ct.capella.SignedBlindedBeaconBlock,
                        allocator,
                        bytes,
                    );
                    return .{ .blinded_capella = signed_block };
                }
            },
            .deneb => {
                if (block_type == .full) {
                    const signed_block = try deserializeSignedBlock(
                        ct.deneb.SignedBeaconBlock,
                        allocator,
                        bytes,
                    );
                    return .{ .full_deneb = signed_block };
                } else {
                    const signed_block = try deserializeSignedBlock(
                        ct.deneb.SignedBlindedBeaconBlock,
                        allocator,
                        bytes,
                    );
                    return .{ .blinded_deneb = signed_block };
                }
            },
            .electra => {
                if (block_type == .full) {
                    const signed_block = try deserializeSignedBlock(
                        ct.electra.SignedBeaconBlock,
                        allocator,
                        bytes,
                    );
                    return .{ .full_electra = signed_block };
                } else {
                    const signed_block = try deserializeSignedBlock(
                        ct.electra.SignedBlindedBeaconBlock,
                        allocator,
                        bytes,
                    );
                    return .{ .blinded_electra = signed_block };
                }
            },
            .fulu => {
                if (block_type == .full) {
                    const signed_block = try deserializeSignedBlock(
                        ct.fulu.SignedBeaconBlock,
                        allocator,
                        bytes,
                    );
                    return .{ .full_fulu = signed_block };
                } else {
                    const signed_block = try deserializeSignedBlock(
                        ct.fulu.SignedBlindedBeaconBlock,
                        allocator,
                        bytes,
                    );
                    return .{ .blinded_fulu = signed_block };
                }
            },
            .gloas => {
                if (block_type != .full) return error.InvalidBlockTypeForFork;
                const signed_block = try deserializeSignedBlock(
                    ct.gloas.SignedBeaconBlock,
                    allocator,
                    bytes,
                );
                return .{ .full_gloas = signed_block };
            },
            .heze => {
                if (block_type != .full) return error.InvalidBlockTypeForFork;
                const signed_block = try deserializeSignedBlock(
                    ct.heze.SignedBeaconBlock,
                    allocator,
                    bytes,
                );
                return .{ .full_heze = signed_block };
            },
            .izar => {
                if (block_type != .full) return error.InvalidBlockTypeForFork;
                const signed_block = try deserializeSignedBlock(
                    ct.izar.SignedBeaconBlock,
                    allocator,
                    bytes,
                );
                return .{ .full_izar = signed_block };
            },
        }
    }

    pub fn deinit(self: AnySignedBeaconBlock, allocator: std.mem.Allocator) void {
        switch (self) {
            .phase0 => |signed_block| {
                ct.phase0.SignedBeaconBlock.value.deinit(allocator, signed_block);
                allocator.destroy(signed_block);
            },
            .altair => |signed_block| {
                ct.altair.SignedBeaconBlock.value.deinit(allocator, signed_block);
                allocator.destroy(signed_block);
            },
            .full_bellatrix => |signed_block| {
                ct.bellatrix.SignedBeaconBlock.value.deinit(allocator, signed_block);
                allocator.destroy(signed_block);
            },
            .blinded_bellatrix => |signed_block| {
                ct.bellatrix.SignedBlindedBeaconBlock.value.deinit(allocator, signed_block);
                allocator.destroy(signed_block);
            },
            .full_capella => |signed_block| {
                ct.capella.SignedBeaconBlock.value.deinit(allocator, signed_block);
                allocator.destroy(signed_block);
            },
            .blinded_capella => |signed_block| {
                ct.capella.SignedBlindedBeaconBlock.value.deinit(allocator, signed_block);
                allocator.destroy(signed_block);
            },
            .full_deneb => |signed_block| {
                ct.deneb.SignedBeaconBlock.value.deinit(allocator, signed_block);
                allocator.destroy(signed_block);
            },
            .blinded_deneb => |signed_block| {
                ct.deneb.SignedBlindedBeaconBlock.value.deinit(allocator, signed_block);
                allocator.destroy(signed_block);
            },
            .full_electra => |signed_block| {
                ct.electra.SignedBeaconBlock.value.deinit(allocator, signed_block);
                allocator.destroy(signed_block);
            },
            .blinded_electra => |signed_block| {
                ct.electra.SignedBlindedBeaconBlock.value.deinit(allocator, signed_block);
                allocator.destroy(signed_block);
            },
            .full_fulu => |signed_block| {
                ct.fulu.SignedBeaconBlock.value.deinit(allocator, signed_block);
                allocator.destroy(signed_block);
            },
            .blinded_fulu => |signed_block| {
                ct.fulu.SignedBlindedBeaconBlock.value.deinit(allocator, signed_block);
                allocator.destroy(signed_block);
            },
            .full_gloas => |signed_block| {
                ct.gloas.SignedBeaconBlock.value.deinit(allocator, signed_block);
                allocator.destroy(signed_block);
            },
            .full_heze => |signed_block| {
                ct.heze.SignedBeaconBlock.value.deinit(allocator, signed_block);
                allocator.destroy(signed_block);
            },
            .full_izar => |signed_block| {
                ct.izar.SignedBeaconBlock.value.deinit(allocator, signed_block);
                allocator.destroy(signed_block);
            },
        }
    }

    pub fn serialize(self: AnySignedBeaconBlock, allocator: std.mem.Allocator) ![]u8 {
        switch (self) {
            .phase0 => |signed_block| {
                const out = try allocator.alloc(u8, ct.phase0.SignedBeaconBlock.value.serializedSize(signed_block));
                errdefer allocator.free(out);
                _ = ct.phase0.SignedBeaconBlock.value.toBytes(signed_block, out);
                return out;
            },
            .altair => |signed_block| {
                const out = try allocator.alloc(u8, ct.altair.SignedBeaconBlock.value.serializedSize(signed_block));
                errdefer allocator.free(out);
                _ = ct.altair.SignedBeaconBlock.value.toBytes(signed_block, out);
                return out;
            },
            .full_bellatrix => |signed_block| {
                const out = try allocator.alloc(u8, ct.bellatrix.SignedBeaconBlock.value.serializedSize(signed_block));
                errdefer allocator.free(out);
                _ = ct.bellatrix.SignedBeaconBlock.value.toBytes(signed_block, out);
                return out;
            },
            .blinded_bellatrix => |signed_block| {
                const out = try allocator.alloc(u8, ct.bellatrix.SignedBlindedBeaconBlock.value.serializedSize(signed_block));
                errdefer allocator.free(out);
                _ = ct.bellatrix.SignedBlindedBeaconBlock.value.toBytes(signed_block, out);
                return out;
            },
            .full_capella => |signed_block| {
                const out = try allocator.alloc(u8, ct.capella.SignedBeaconBlock.value.serializedSize(signed_block));
                errdefer allocator.free(out);
                _ = ct.capella.SignedBeaconBlock.value.toBytes(signed_block, out);
                return out;
            },
            .blinded_capella => |signed_block| {
                const out = try allocator.alloc(u8, ct.capella.SignedBlindedBeaconBlock.value.serializedSize(signed_block));
                errdefer allocator.free(out);
                _ = ct.capella.SignedBlindedBeaconBlock.value.toBytes(signed_block, out);
                return out;
            },
            .full_deneb => |signed_block| {
                const out = try allocator.alloc(u8, ct.deneb.SignedBeaconBlock.value.serializedSize(signed_block));
                errdefer allocator.free(out);
                _ = ct.deneb.SignedBeaconBlock.value.toBytes(signed_block, out);
                return out;
            },
            .blinded_deneb => |signed_block| {
                const out = try allocator.alloc(u8, ct.deneb.SignedBlindedBeaconBlock.value.serializedSize(signed_block));
                errdefer allocator.free(out);
                _ = ct.deneb.SignedBlindedBeaconBlock.value.toBytes(signed_block, out);
                return out;
            },
            .full_electra => |signed_block| {
                const out = try allocator.alloc(u8, ct.electra.SignedBeaconBlock.value.serializedSize(signed_block));
                errdefer allocator.free(out);
                _ = ct.electra.SignedBeaconBlock.value.toBytes(signed_block, out);
                return out;
            },
            .blinded_electra => |signed_block| {
                const out = try allocator.alloc(u8, ct.electra.SignedBlindedBeaconBlock.value.serializedSize(signed_block));
                errdefer allocator.free(out);
                _ = ct.electra.SignedBlindedBeaconBlock.value.toBytes(signed_block, out);
                return out;
            },
            .full_fulu => |signed_block| {
                const out = try allocator.alloc(u8, ct.fulu.SignedBeaconBlock.value.serializedSize(signed_block));
                errdefer allocator.free(out);
                _ = ct.fulu.SignedBeaconBlock.value.toBytes(signed_block, out);
                return out;
            },
            .blinded_fulu => |signed_block| {
                const out = try allocator.alloc(u8, ct.fulu.SignedBlindedBeaconBlock.value.serializedSize(signed_block));
                errdefer allocator.free(out);
                _ = ct.fulu.SignedBlindedBeaconBlock.value.toBytes(signed_block, out);
                return out;
            },
            .full_gloas => |signed_block| {
                const out = try allocator.alloc(u8, ct.gloas.SignedBeaconBlock.value.serializedSize(signed_block));
                errdefer allocator.free(out);
                _ = ct.gloas.SignedBeaconBlock.value.toBytes(signed_block, out);
                return out;
            },
            .full_heze => |signed_block| {
                const out = try allocator.alloc(u8, ct.heze.SignedBeaconBlock.value.serializedSize(signed_block));
                errdefer allocator.free(out);
                _ = ct.heze.SignedBeaconBlock.value.toBytes(signed_block, out);
                return out;
            },
            .full_izar => |signed_block| {
                const out = try allocator.alloc(u8, ct.izar.SignedBeaconBlock.value.serializedSize(signed_block));
                errdefer allocator.free(out);
                _ = ct.izar.SignedBeaconBlock.value.toBytes(signed_block, out);
                return out;
            },
        }
    }

    pub fn beaconBlock(self: *const AnySignedBeaconBlock) AnyBeaconBlock {
        return switch (std.meta.activeTag(self.*)) {
            inline else => |t| {
                return @unionInit(
                    AnyBeaconBlock,
                    @tagName(t),
                    &@field(self, @tagName(t)).message,
                );
            },
        };
    }

    /// The BLS signature of the block. Izar blocks carry an XMSS signature instead.
    pub fn signature(self: *const AnySignedBeaconBlock) !*const ct.primitive.BLSSignature.Type {
        return switch (self.*) {
            .full_izar => error.InvalidAtFork,
            inline else => |block| &block.signature,
        };
    }
};

pub const AnyBeaconBlock = union(enum) {
    phase0: *ct.phase0.BeaconBlock.Type,
    altair: *ct.altair.BeaconBlock.Type,
    full_bellatrix: *ct.bellatrix.BeaconBlock.Type,
    blinded_bellatrix: *ct.bellatrix.BlindedBeaconBlock.Type,
    full_capella: *ct.capella.BeaconBlock.Type,
    blinded_capella: *ct.capella.BlindedBeaconBlock.Type,
    full_deneb: *ct.deneb.BeaconBlock.Type,
    blinded_deneb: *ct.deneb.BlindedBeaconBlock.Type,
    full_electra: *ct.electra.BeaconBlock.Type,
    blinded_electra: *ct.electra.BlindedBeaconBlock.Type,
    full_fulu: *ct.fulu.BeaconBlock.Type,
    blinded_fulu: *ct.fulu.BlindedBeaconBlock.Type,
    full_gloas: *ct.gloas.BeaconBlock.Type,
    full_heze: *ct.heze.BeaconBlock.Type,
    full_izar: *ct.izar.BeaconBlock.Type,

    pub fn blockType(self: *const AnyBeaconBlock) BlockType {
        return switch (self.*) {
            .phase0, .altair, .full_bellatrix, .full_capella, .full_deneb, .full_electra, .full_fulu, .full_gloas, .full_heze, .full_izar => .full,
            .blinded_bellatrix, .blinded_capella, .blinded_deneb, .blinded_electra, .blinded_fulu => .blinded,
        };
    }

    pub fn forkSeq(self: *const AnyBeaconBlock) ForkSeq {
        return switch (self.*) {
            .phase0 => .phase0,
            .altair => .altair,
            .full_bellatrix, .blinded_bellatrix => .bellatrix,
            .full_capella, .blinded_capella => .capella,
            .full_deneb, .blinded_deneb => .deneb,
            .full_electra, .blinded_electra => .electra,
            .full_fulu, .blinded_fulu => .fulu,
            .full_gloas => .gloas,
            .full_heze => .heze,
            .full_izar => .izar,
        };
    }

    pub fn castToFork(
        self: *const AnyBeaconBlock,
        comptime block_type: BlockType,
        comptime fork: ForkSeq,
    ) *const BeaconBlock(block_type, fork) {
        return switch (fork) {
            .phase0 => if (block_type == .full)
                @ptrCast(self.phase0)
            else
                @compileError("phase0 doesn't have blinded blocks"),
            .altair => if (block_type == .full)
                @ptrCast(self.altair)
            else
                @compileError("altair doesn't have blinded blocks"),
            .bellatrix => if (block_type == .full)
                @ptrCast(self.full_bellatrix)
            else
                @ptrCast(self.blinded_bellatrix),
            .capella => if (block_type == .full)
                @ptrCast(self.full_capella)
            else
                @ptrCast(self.blinded_capella),
            .deneb => if (block_type == .full)
                @ptrCast(self.full_deneb)
            else
                @ptrCast(self.blinded_deneb),
            .electra => if (block_type == .full)
                @ptrCast(self.full_electra)
            else
                @ptrCast(self.blinded_electra),
            .fulu => if (block_type == .full)
                @ptrCast(self.full_fulu)
            else
                @ptrCast(self.blinded_fulu),
            .gloas => if (block_type == .full)
                @ptrCast(self.full_gloas)
            else
                @compileError("gloas doesn't have blinded blocks (ePBS)"),
            .heze => if (block_type == .full)
                @ptrCast(self.full_heze)
            else
                @compileError("heze doesn't have blinded blocks (ePBS)"),
            .izar => if (block_type == .full)
                @ptrCast(self.full_izar)
            else
                @compileError("izar doesn't have blinded blocks (ePBS)"),
        };
    }

    pub fn hashTreeRoot(self: *const AnyBeaconBlock, out: *[32]u8) !void {
        switch (self.*) {
            .phase0 => |block| try ct.phase0.BeaconBlock.value.hashTreeRoot(block, out),
            .altair => |block| try ct.altair.BeaconBlock.value.hashTreeRoot(block, out),
            .full_bellatrix => |block| try ct.bellatrix.BeaconBlock.value.hashTreeRoot(block, out),
            .blinded_bellatrix => |block| try ct.bellatrix.BlindedBeaconBlock.value.hashTreeRoot(block, out),
            .full_capella => |block| try ct.capella.BeaconBlock.value.hashTreeRoot(block, out),
            .blinded_capella => |block| try ct.capella.BlindedBeaconBlock.value.hashTreeRoot(block, out),
            .full_deneb => |block| try ct.deneb.BeaconBlock.value.hashTreeRoot(block, out),
            .blinded_deneb => |block| try ct.deneb.BlindedBeaconBlock.value.hashTreeRoot(block, out),
            .full_electra => |block| try ct.electra.BeaconBlock.value.hashTreeRoot(block, out),
            .blinded_electra => |block| try ct.electra.BlindedBeaconBlock.value.hashTreeRoot(block, out),
            .full_fulu => |block| try ct.fulu.BeaconBlock.value.hashTreeRoot(block, out),
            .blinded_fulu => |block| try ct.fulu.BlindedBeaconBlock.value.hashTreeRoot(block, out),
            .full_gloas => |block| try ct.gloas.BeaconBlock.value.hashTreeRoot(block, out),
            .full_heze => |block| try ct.heze.BeaconBlock.value.hashTreeRoot(block, out),
            .full_izar => |block| try ct.izar.BeaconBlock.value.hashTreeRoot(block, out),
        }
    }

    pub fn slot(self: *const AnyBeaconBlock) Slot {
        return switch (self.*) {
            inline else => |block| block.slot,
        };
    }

    pub fn proposerIndex(self: *const AnyBeaconBlock) ValidatorIndex {
        return switch (self.*) {
            inline else => |block| block.proposer_index,
        };
    }

    pub fn parentRoot(self: *const AnyBeaconBlock) *const Root {
        return switch (self.*) {
            inline else => |block| &block.parent_root,
        };
    }

    pub fn stateRoot(self: *const AnyBeaconBlock) *const Root {
        return switch (self.*) {
            inline else => |block| &block.state_root,
        };
    }

    pub fn beaconBlockBody(self: *const AnyBeaconBlock) AnyBeaconBlockBody {
        return switch (std.meta.activeTag(self.*)) {
            inline else => |t| {
                return @unionInit(
                    AnyBeaconBlockBody,
                    @tagName(t),
                    &@field(self, @tagName(t)).body,
                );
            },
        };
    }
};

pub const AnyBeaconBlockBody = union(enum) {
    phase0: *ct.phase0.BeaconBlockBody.Type,
    altair: *ct.altair.BeaconBlockBody.Type,
    full_bellatrix: *ct.bellatrix.BeaconBlockBody.Type,
    blinded_bellatrix: *ct.bellatrix.BlindedBeaconBlockBody.Type,
    full_capella: *ct.capella.BeaconBlockBody.Type,
    blinded_capella: *ct.capella.BlindedBeaconBlockBody.Type,
    full_deneb: *ct.deneb.BeaconBlockBody.Type,
    blinded_deneb: *ct.deneb.BlindedBeaconBlockBody.Type,
    full_electra: *ct.electra.BeaconBlockBody.Type,
    blinded_electra: *ct.electra.BlindedBeaconBlockBody.Type,
    full_fulu: *ct.fulu.BeaconBlockBody.Type,
    blinded_fulu: *ct.fulu.BlindedBeaconBlockBody.Type,
    full_gloas: *ct.gloas.BeaconBlockBody.Type,
    full_heze: *ct.heze.BeaconBlockBody.Type,
    full_izar: *ct.izar.BeaconBlockBody.Type,

    // bellatrix fields
    pub fn executionPayload(self: *const AnyBeaconBlockBody) !AnyExecutionPayload {
        return switch (self.*) {
            .phase0, .altair => return error.InvalidFork,
            .full_bellatrix => |body| .{ .bellatrix = body.execution_payload },
            .full_capella => |body| .{ .capella = body.execution_payload },
            .full_deneb => |body| .{ .deneb = body.execution_payload },
            .full_electra => |body| .{ .deneb = body.execution_payload },
            .full_fulu => |body| .{ .deneb = body.execution_payload },
            else => return error.InvalidBlockType,
        };
    }

    // gloas fields (ePBS)
    pub fn signedExecutionPayloadBidBlockHash(self: *const AnyBeaconBlockBody) !*const [32]u8 {
        return switch (self.*) {
            inline .full_gloas, .full_heze, .full_izar => |body| &body.signed_execution_payload_bid.message.block_hash,
            else => error.InvalidFork,
        };
    }

    pub fn signedExecutionPayloadBidParentBlockHash(self: *const AnyBeaconBlockBody) !*const [32]u8 {
        return switch (self.*) {
            inline .full_gloas, .full_heze, .full_izar => |body| &body.signed_execution_payload_bid.message.parent_block_hash,
            else => error.InvalidFork,
        };
    }
};

test {
    _ = @import("any_beacon_block_test.zig");
}
