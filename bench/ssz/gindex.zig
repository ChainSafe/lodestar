const std = @import("std");
const zbench = @import("zbench");

const Gindex = @import("persistent_merkle_tree").Gindex;

const Path = struct {
    gindex: Gindex,
    pub fn run(self: *Path, allocator: std.mem.Allocator) void {
        _ = allocator;
        var path = self.gindex.toPath();
        var path_len = self.gindex.pathLen();
        while (path_len > 0) {
            path_len -= 1;
            std.mem.doNotOptimizeAway(path.left());
            path.next();
        }
    }
};

pub fn main(init: std.process.Init) !void {
    const allocator = std.heap.page_allocator;
    const io = init.io;
    var bench = zbench.Benchmark.init(allocator, .{});
    defer bench.deinit();

    const gindex: Gindex = @fromBackingInt(0x123456789abcdef0);
    const path = Path{ .gindex = gindex };
    try bench.addParam("gindex - path", &path, .{});

    try bench.run(io, std.Io.File.stdout());
}
