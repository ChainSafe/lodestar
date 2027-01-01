const std = @import("std");
const Protocol = @import("protocol.zig").Protocol;
const reqresp = @import("reqresp/protocol.zig");
const ForkSeq = @import("config").ForkSeq;
const Version = @import("gossipsub/protocol.zig").Version;

pub const protocol_count = Protocol.count;

pub const Set = struct {
    bits: std.bit_set.Integer(protocol_count) = .empty,

    pub fn insert(self: *Set, protocol: Protocol) void {
        self.bits.set(protocol.index());
    }

    pub fn contains(self: Set, protocol: Protocol) bool {
        return self.bits.isSet(protocol.index());
    }
};

pub const Directional = struct { receive: Set, request: Set };

/// Produces the implemented host subset. Phase0 block v1 is not implemented.
/// Metadata3 serving requires a real configured local custody count even before Fulu.
pub fn forFork(fork: ForkSeq, serve_light_clients: bool) Directional {
    var common: Set = .{};
    for (std.enums.values(Version)) |version| common.insert(.{ .meshsub = version });
    for ([_]reqresp.Protocol{ .ping_v1, .goodbye_v1, .metadata_v3, .blocks_by_range_v2, .blocks_by_root_v2 }) |protocol| common.insert(.{ .reqresp = protocol });
    if (fork.lt(.altair)) common.insert(.{ .reqresp = .metadata_v1 });
    if (fork.lt(.fulu)) {
        common.insert(.{ .reqresp = .status_v1 });
        common.insert(.{ .reqresp = .metadata_v2 });
    } else {
        for ([_]reqresp.Protocol{ .status_v2, .blocks_by_head_v1, .data_column_sidecars_by_range_v1, .data_column_sidecars_by_root_v1 }) |protocol| common.insert(.{ .reqresp = protocol });
    }
    if (fork.gte(.gloas)) {
        common.insert(.{ .reqresp = .execution_payload_envelopes_by_range_v1 });
        common.insert(.{ .reqresp = .execution_payload_envelopes_by_root_v1 });
    }
    var active: Directional = .{ .receive = common, .request = common };
    // Control applies the established peer's fixed revalidation deadline to old Status bytes.
    if (fork.gte(.fulu)) active.receive.insert(.{ .reqresp = .status_v1 });
    if (fork.gte(.altair)) for ([_]reqresp.Protocol{ .light_client_bootstrap_v1, .light_client_updates_by_range_v1, .light_client_finality_update_v1, .light_client_optimistic_update_v1 }) |protocol| {
        active.request.insert(.{ .reqresp = protocol });
        if (serve_light_clients) active.receive.insert(.{ .reqresp = protocol });
    };
    return active;
}

/// Compose with forFork for full-host startup and local updates when Identify is configured.
pub fn withIdentify(active: Directional) Directional {
    var result = active;
    result.receive.insert(.identify);
    result.request.insert(.identify);
    return result;
}

test {
    _ = @import("capabilities_test.zig");
}
