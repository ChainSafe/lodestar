//! SEACAST: chunked, erasure-coded diffusion of large objects between peers.
//! A sans-io state machine with every table allocated once.

const bitmap = @import("bitmap.zig");
pub const codec = @import("codec/root.zig");
const collections = @import("collections.zig");
pub const eth = @import("eth/root.zig");
const gossip = @import("gossip.zig");
const groups = @import("groups.zig");
pub const host = @import("host.zig");
const message = @import("message.zig");
pub const node = @import("node.zig");
const pull = @import("pull.zig");
const push = @import("push.zig");
const queue = @import("queue.zig");
const relations = @import("relations.zig");
const repair = @import("repair.zig");
const rng = @import("rng.zig");
const state = @import("state.zig");
const timers = @import("timers.zig");
pub const types = @import("types.zig");

pub const FiniteBitmap = bitmap.FiniteBitmap;
pub const max_bitmap_bits = bitmap.max_bitmap_bits;
pub const max_have_bytes = bitmap.max_have_bytes;

pub const InlineVec = collections.InlineVec;
pub const max_entry_control = collections.max_entry_control;

pub const Have = message.Have;
pub const Want = message.Want;

pub const Cancelled = host.Cancelled;
pub const Catalog = host.Catalog;
pub const FrameResult = host.FrameResult;
pub const assertDomain = host.assertDomain;

pub const Node = node.Node;

pub const Bytes32 = types.Bytes32;
pub const Colour = types.Colour;
pub const FamilyId = types.FamilyId;
pub const ForkDigest = types.ForkDigest;
pub const GenerationPeerId = types.GenerationPeerId;
pub const GroupId = types.GroupId;
pub const NodeConfig = types.NodeConfig;
pub const NodeId = types.NodeId;
pub const PeerId = types.PeerId;
pub const PenaltyReason = types.PenaltyReason;
pub const Shape = types.Shape;
pub const Timestamp = types.Timestamp;
pub const TypeId = types.TypeId;
pub const TypeParams = types.TypeParams;
pub const ValidationResult = types.ValidationResult;

test {
    _ = bitmap;
    _ = codec;
    _ = collections;
    _ = eth;
    _ = gossip;
    _ = groups;
    _ = host;
    _ = @import("root_test.zig");
    _ = message;
    _ = node;
    _ = pull;
    _ = push;
    _ = queue;
    _ = relations;
    _ = repair;
    _ = rng;
    _ = @import("sim.zig");
    _ = state;
    _ = @import("test_support.zig");
    _ = timers;
    _ = types;
}
