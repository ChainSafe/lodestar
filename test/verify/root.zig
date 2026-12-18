pub const properties = @import("bounded_array.zig").properties ++
    @import("persistent_merkle_tree/node_state.zig").properties ++
    @import("persistent_merkle_tree/free_slot_bitmap.zig").properties ++
    @import("persistent_merkle_tree/node_pool.zig").properties ++
    @import("ssz/tree_view.zig").properties ++
    @import("ssz/packed.zig").properties ++
    @import("state_transition/gloas.zig").properties ++
    @import("state_transition/finality.zig").properties ++
    @import("state_transition/attester_slashing.zig").properties;
