pub const properties = @import("bounded_array.zig").properties ++
    @import("persistent_merkle_tree/node_state.zig").properties ++
    @import("persistent_merkle_tree/free_slot_bitmap.zig").properties ++
    @import("persistent_merkle_tree/node_pool.zig").properties;
