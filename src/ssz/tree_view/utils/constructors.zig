const Allocator = @import("std").mem.Allocator;
const Node = @import("persistent_merkle_tree").Node;

pub fn Constructors(comptime View: type) type {
    const ST = View.SszType;
    return struct {
        pub fn fromBytes(allocator: Allocator, pool: *Node.Pool, data: []const u8) !*View {
            return initFromFreshRoot(allocator, pool, try ST.tree.fromBytes(pool, data));
        }

        pub fn fromValue(allocator: Allocator, pool: *Node.Pool, value: *const ST.Type) !*View {
            return initFromFreshRoot(allocator, pool, try ST.tree.fromValue(pool, value));
        }

        fn initFromFreshRoot(allocator: Allocator, pool: *Node.Pool, root: Node.Id) !*View {
            // The new root has no references until the view retains it.
            errdefer pool.unref(root);
            return View.init(allocator, pool, root);
        }
    };
}
