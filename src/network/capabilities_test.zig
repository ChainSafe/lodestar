const std = @import("std");
const capabilities = @import("capabilities.zig");
const rr = @import("reqresp/protocol.zig");
const ForkSeq = @import("config").ForkSeq;
const protocol_mod = @import("gossipsub/protocol.zig");

test "capabilities fork sets match every implemented host protocol in both directions" {
    const common = [_]rr.Protocol{ .goodbye_v1, .ping_v1, .metadata_v3, .blocks_by_range_v2, .blocks_by_root_v2 };
    const light_client = [_]rr.Protocol{ .light_client_bootstrap_v1, .light_client_updates_by_range_v1, .light_client_finality_update_v1, .light_client_optimistic_update_v1 };
    for ([_]ForkSeq{ .phase0, .altair, .bellatrix, .capella, .deneb, .electra, .fulu, .gloas, .heze }) |fork| {
        for ([_]bool{ false, true }) |serve| {
            const active = capabilities.forFork(fork, serve);
            var expected: capabilities.Set = .{};
            for (common) |protocol| expected.insert(.{ .reqresp = protocol });
            if (fork.lt(.altair)) expected.insert(.{ .reqresp = .metadata_v1 });
            if (fork.lt(.fulu)) {
                expected.insert(.{ .reqresp = .status_v1 });
                expected.insert(.{ .reqresp = .metadata_v2 });
            } else {
                for ([_]rr.Protocol{ .status_v2, .blocks_by_head_v1, .data_column_sidecars_by_range_v1, .data_column_sidecars_by_root_v1 }) |protocol| expected.insert(.{ .reqresp = protocol });
            }
            if (fork.gte(.gloas)) {
                expected.insert(.{ .reqresp = .execution_payload_envelopes_by_range_v1 });
                expected.insert(.{ .reqresp = .execution_payload_envelopes_by_root_v1 });
            }
            for (std.enums.values(protocol_mod.Version)) |version| expected.insert(.{ .meshsub = version });
            var receive = expected;
            var request = expected;
            if (fork.gte(.fulu)) receive.insert(.{ .reqresp = .status_v1 });
            if (fork.gte(.altair)) for (light_client) |protocol| {
                request.insert(.{ .reqresp = protocol });
                if (serve) receive.insert(.{ .reqresp = protocol });
            };
            try std.testing.expectEqual(receive, active.receive);
            try std.testing.expectEqual(request, active.request);
        }
    }
    const fulu = capabilities.forFork(.fulu, true);
    try std.testing.expectEqual(17, fulu.receive.bits.count());
    const active = capabilities.forFork(.fulu, false);
    try std.testing.expect(!active.receive.contains(.{ .reqresp = .light_client_bootstrap_v1 }));
    try std.testing.expect(active.request.contains(.{ .reqresp = .light_client_bootstrap_v1 }));
    try std.testing.expect(active.receive.contains(.{ .reqresp = .status_v2 }));
    try std.testing.expect(active.receive.contains(.{ .reqresp = .status_v1 }));
    try std.testing.expect(!active.request.contains(.{ .reqresp = .status_v1 }));
}
