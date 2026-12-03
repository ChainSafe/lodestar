const std = @import("std");
const ChainConfig = @import("ChainConfig.zig");

test "Heze fork defaults and network versions" {
    const b = @import("hex").hexToBytesComptime;
    inline for (.{
        .{ @import("networks/mainnet.zig"), b(4, "0x08000000") },
        .{ @import("networks/minimal.zig"), b(4, "0x08000001") },
        .{ @import("networks/gnosis.zig"), b(4, "0x08000064") },
        .{ @import("networks/hoodi.zig"), b(4, "0x90000910") },
        .{ @import("networks/sepolia.zig"), b(4, "0x90000077") },
        .{ @import("networks/chiado.zig"), b(4, "0x0800006f") },
    }) |case| {
        const chain = case[0].chain_config;
        try std.testing.expectEqual(std.math.maxInt(u64), chain.HEZE_FORK_EPOCH);
        try std.testing.expectEqualSlices(u8, &case[1], &chain.HEZE_FORK_VERSION);
    }
}

test "merge preserves defaults and overrides fork epochs and versions independently" {
    const chain = @import("networks/mainnet.zig").chain_config;

    const altair = chain.merge(.{ .ALTAIR_FORK_EPOCH = chain.ALTAIR_FORK_EPOCH + 1000 });
    try std.testing.expectEqual(chain.ALTAIR_FORK_EPOCH + 1000, altair.ALTAIR_FORK_EPOCH);

    const unchanged = chain.merge(.{});
    try std.testing.expectEqual(chain.HEZE_FORK_EPOCH, unchanged.HEZE_FORK_EPOCH);
    try std.testing.expectEqualSlices(u8, &chain.HEZE_FORK_VERSION, &unchanged.HEZE_FORK_VERSION);

    const overrides: ChainConfig.OptionalChainConfig = .{ .HEZE_FORK_EPOCH = 3 };
    const with_epoch = chain.merge(overrides);
    try std.testing.expectEqual(3, with_epoch.HEZE_FORK_EPOCH);
    try std.testing.expectEqual(chain.SLOT_DURATION_MS, with_epoch.SLOT_DURATION_MS);
    try std.testing.expectEqual(chain.SECONDS_PER_SLOT, with_epoch.SECONDS_PER_SLOT);

    const version = [_]u8{ 0xaa, 0xbb, 0xcc, 0xdd };
    const with_version = chain.merge(.{ .HEZE_FORK_VERSION = version });
    try std.testing.expectEqualSlices(u8, &version, &with_version.HEZE_FORK_VERSION);
    try std.testing.expectEqual(chain.HEZE_FORK_EPOCH, with_version.HEZE_FORK_EPOCH);
    try std.testing.expectEqualSlices(u8, &chain.GLOAS_FORK_VERSION, &with_version.GLOAS_FORK_VERSION);
}
