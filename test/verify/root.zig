pub const properties = @import("bounded_array.zig").properties ++
    @import("persistent_merkle_tree/node_state.zig").properties ++
    @import("persistent_merkle_tree/free_slot_bitmap.zig").properties ++
    @import("persistent_merkle_tree/node_pool.zig").properties ++
    @import("ssz/tree_view.zig").properties ++
    @import("ssz/packed.zig").properties ++
    @import("state_transition/gloas.zig").properties ++
    @import("state_transition/finality.zig").properties ++
    @import("state_transition/attester_slashing.zig").properties ++
    @import("fork_choice/distinct_votes.zig").properties ++
    @import("fork_choice/vote_weights.zig").properties ++
    @import("fork_choice/store.zig").properties ++
    @import("fork_choice/gloas_head.zig").properties;
