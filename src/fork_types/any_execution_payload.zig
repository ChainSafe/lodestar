const std = @import("std");
const ct = @import("consensus_types");
const Allocator = std.mem.Allocator;
const Root = ct.primitive.Root.Type;

pub const AnyExecutionPayload = union(enum) {
    bellatrix: ct.bellatrix.ExecutionPayload.Type,
    capella: ct.capella.ExecutionPayload.Type,
    deneb: ct.deneb.ExecutionPayload.Type,

    pub fn parentHash(self: *const AnyExecutionPayload) *const Root {
        return switch (self.*) {
            inline else => |*payload| &payload.parent_hash,
        };
    }

    pub fn blockHash(self: *const AnyExecutionPayload) *const Root {
        return switch (self.*) {
            inline else => |*payload| &payload.block_hash,
        };
    }
};

pub const AnyExecutionPayloadHeader = union(enum) {
    bellatrix: ct.bellatrix.ExecutionPayloadHeader.Type,
    capella: ct.capella.ExecutionPayloadHeader.Type,
    deneb: ct.deneb.ExecutionPayloadHeader.Type,

    pub fn deinit(self: *AnyExecutionPayloadHeader, allocator: Allocator) void {
        switch (self.*) {
            .bellatrix => |*header| ct.bellatrix.ExecutionPayloadHeader.value.deinit(allocator, header),
            .capella => |*header| ct.capella.ExecutionPayloadHeader.value.deinit(allocator, header),
            .deneb => |*header| ct.deneb.ExecutionPayloadHeader.value.deinit(allocator, header),
        }
    }

    pub fn blockNumber(self: *const AnyExecutionPayloadHeader) u64 {
        return switch (self.*) {
            inline else => |payload_header| payload_header.block_number,
        };
    }
};
