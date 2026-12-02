//! SEACAST: chunked, erasure-coded diffusion of large objects between peers.
//! A sans-io state machine with every table allocated once.

pub const bitmap = @import("bitmap.zig");
pub const codec = @import("codec/root.zig");
pub const collections = @import("collections.zig");
pub const eth = @import("eth/root.zig");
pub const gossip = @import("gossip.zig");
pub const groups = @import("groups.zig");
pub const host = @import("host.zig");
pub const message = @import("message.zig");
pub const node = @import("node.zig");
pub const pull = @import("pull.zig");
pub const push = @import("push.zig");
pub const queue = @import("queue.zig");
pub const relations = @import("relations.zig");
pub const repair = @import("repair.zig");
pub const rng = @import("rng.zig");
pub const state = @import("state.zig");
pub const timers = @import("timers.zig");
pub const types = @import("types.zig");

pub const Bitmap = bitmap.Bitmap;
pub const FiniteBitmap = bitmap.FiniteBitmap;
pub const bitmap_words = bitmap.bitmap_words;
pub const max_bitmap_bits = bitmap.max_bitmap_bits;
pub const max_have_bytes = bitmap.max_have_bytes;

pub const InlineVec = collections.InlineVec;
pub const PeerSets = collections.PeerSets;
pub const PeerSlab = collections.PeerSlab;
pub const PreallocDeque = collections.PreallocDeque;
pub const PreallocMap = collections.PreallocMap;
pub const PreallocSet = collections.PreallocSet;
pub const PreallocVec = collections.PreallocVec;
pub const SweptVec = collections.SweptVec;
pub const DequeSweep = collections.DequeSweep;
pub const max_probe_len = collections.max_probe_len;
pub const max_chunks = collections.max_chunks;
pub const max_entry_control = collections.max_entry_control;
pub const max_inline_offers = collections.max_inline_offers;
pub const max_inline_peers = collections.max_inline_peers;
pub const max_joined_types = collections.max_joined_types;
pub const max_projected = collections.max_projected;

pub const ChunkMsg = message.ChunkMsg;
pub const Control = message.Control;
pub const Evidence = message.Evidence;
pub const Graft = message.Graft;
pub const Have = message.Have;
pub const Join = message.Join;
pub const Prune = message.Prune;
pub const QueueEntry = message.QueueEntry;
pub const Queued = message.Queued;
pub const Rpc = message.Rpc;
pub const Want = message.Want;

pub const Advance = host.Advance;
pub const Cancelled = host.Cancelled;
pub const Catalog = host.Catalog;
pub const DecodeJob = host.DecodeJob;
pub const Delivery = host.Delivery;
pub const Dispatch = host.Dispatch;
pub const FrameResult = host.FrameResult;
pub const Penalty = host.Penalty;
pub const Unreachable = host.Unreachable;
pub const Unverified = host.Unverified;
pub const assertCatalog = host.assertCatalog;
pub const assertCodec = host.assertCodec;
pub const assertDomain = host.assertDomain;
pub const assertPolicy = host.assertPolicy;

pub const Node = node.Node;
pub const SendQueues = queue.SendQueues;

pub const SplitMix64 = rng.SplitMix64;

pub const Accounts = state.Accounts;
pub const AskPeers = state.AskPeers;
pub const Charge = state.Charge;
pub const DispatchOutcome = state.DispatchOutcome;
pub const GossipHistory = state.GossipHistory;
pub const Group = state.Group;
pub const GroupBits = state.GroupBits;
pub const Groups = state.Groups;
pub const Ledger = state.Ledger;
pub const Owed = state.Owed;
pub const Pairs = state.Pairs;
pub const Peer = state.Peer;
pub const PeerQueue = state.PeerQueue;
pub const PeerSet = state.PeerSet;
pub const Relations = state.Relations;

pub const Timers = timers.Timers;
pub const TimerToken = timers.Token;

pub const AnnounceWidth = types.AnnounceWidth;
pub const Ask = types.Ask;
pub const Bytes32 = types.Bytes32;
pub const CapacityConfig = types.CapacityConfig;
pub const ChunkId = types.ChunkId;
pub const Colour = types.Colour;
pub const Direction = types.Direction;
pub const Duration = types.Duration;
pub const Duty = types.Duty;
pub const FamilyId = types.FamilyId;
pub const ForkDigest = types.ForkDigest;
pub const GenerationPeerId = types.GenerationPeerId;
pub const GroupId = types.GroupId;
pub const GroupIndex = types.GroupIndex;
pub const GroupState = types.GroupState;
pub const GroupToken = types.GroupToken;
pub const HaveEntry = types.HaveEntry;
pub const InterestKind = types.InterestKind;
pub const LinkFloor = types.LinkFloor;
pub const NodeConfig = types.NodeConfig;
pub const NodeId = types.NodeId;
pub const PeerId = types.PeerId;
pub const PenaltyReason = types.PenaltyReason;
pub const PushEntry = types.PushEntry;
pub const RepairStep = types.RepairStep;
pub const RepairVerdict = types.RepairVerdict;
pub const Shape = types.Shape;
pub const SourceOffers = types.SourceOffers;
pub const TimerEvent = types.TimerEvent;
pub const Timestamp = types.Timestamp;
pub const TypeId = types.TypeId;
pub const TypeParams = types.TypeParams;
pub const UplinkClass = types.UplinkClass;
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
