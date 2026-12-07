//! Beacon chain fork choice (LMD-GHOST with Casper FFG filtering), written against
//! consensus-specs v1.7.0-beta.5 `specs/*/fork-choice.md`, plus the fast confirmation
//! rule from `specs/*/fast-confirmation.md`.
//!
//! `Store` mirrors the spec `Store` without storing beacon states: the caller
//! holds the states and passes extracted inputs (post-state checkpoints,
//! indexed attestations, committees) via handler arguments and
//! `StateProvider`. Spec helpers keep their names in camelCase for easier
//! comparison with the spec.

const std = @import("std");

pub const store = @import("store.zig");
pub const head = @import("head.zig");
pub const proposer_head = @import("proposer_head.zig");
pub const distinct_votes = @import("distinct_votes.zig");
pub const fast_confirmation = @import("fast_confirmation.zig");

pub const Store = store.Store;
pub const Error = store.Error;
pub const ForkChoiceNode = store.ForkChoiceNode;
pub const ExecutionStatus = store.ExecutionStatus;
pub const PayloadStatus = store.PayloadStatus;
pub const BlockIndex = store.BlockIndex;
pub const Checkpoint = store.Checkpoint;
pub const LatestMessage = store.LatestMessage;
pub const VoteId = distinct_votes.VoteId;
pub const JustifiedBalances = store.JustifiedBalances;
pub const StateProvider = store.StateProvider;
pub const AnchorAncestor = store.AnchorAncestor;
pub const MAX_ANCHOR_ANCESTORS = store.MAX_ANCHOR_ANCESTORS;
pub const BalanceSource = store.BalanceSource;
pub const FastConfirmation = fast_confirmation.FastConfirmation;
pub const ViableHead = head.ViableHead;
pub const PtcVote = store.PtcVote;

test {
    std.testing.refAllDecls(@This());
}
