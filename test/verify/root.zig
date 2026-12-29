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
    @import("fork_choice/gloas/invalid.zig").properties ++
    @import("fork_choice/gloas/valid.zig").properties ++
    @import("fork_choice/gloas/justified.zig").properties ++
    @import("fork_choice/gloas/invalid_head.zig").properties ++
    @import("fork_choice/gloas/payload_decision.zig").properties ++
    @import("fork_choice/gloas/boost.zig").properties ++
    @import("fork_choice/gloas/votes.zig").properties ++
    @import("fork_choice/gloas/filter.zig").properties;
