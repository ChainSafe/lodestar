//! Requests from gossip workers to the chain thread, for low volume topics whose checks need the
//! head state. Workers verify the signature first, so only correctly signed messages cost the
//! chain thread anything. The request queue is bounded and never blocks: a worker that finds it
//! full drops the message as gossip IGNORE, and the chain thread answers a bounded batch when it
//! has time, after block import.

const std = @import("std");
const consensus_types = @import("consensus_types");
const BeaconConfig = @import("config").BeaconConfig;
const state_transition = @import("state_transition");
const CachedBeaconState = state_transition.CachedBeaconState;
const VoluntaryExitValidity = state_transition.VoluntaryExitValidity;

const VoluntaryExit = consensus_types.phase0.VoluntaryExit.Type;

pub const ExitRequest = struct {
    /// Index of the reply queue the answer goes to.
    reply_to: u32,
    /// Chosen by the requester to match the reply.
    id: u32,
    exit: VoluntaryExit,
};

pub const ExitReply = struct {
    id: u32,
    exit: VoluntaryExit,
    /// Slot of the head state that answered.
    head_slot: u64,
    validity: VoluntaryExitValidity,
};

pub const ExitRequests = std.Io.Queue(ExitRequest);
pub const ExitReplies = std.Io.Queue(ExitReply);

/// Worker side. Returns false when the queue is full.
pub fn submitExit(requests: *ExitRequests, io: std.Io, request: ExitRequest) error{Closed}!bool {
    return try requests.putUncancelable(io, &.{request}, 0) == 1;
}

/// Chain thread side: answers up to `max` queued requests against `head` and returns how many,
/// without blocking. Every reply queue must have room for all requests its requester can have
/// outstanding. An error leaves requests already taken from the queue unanswered, so the caller
/// must treat it as fatal for the request pipeline.
pub fn serveExits(
    requests: *ExitRequests,
    io: std.Io,
    beacon_config: *const BeaconConfig,
    head: *CachedBeaconState,
    replies: []ExitReplies,
    max: usize,
) !usize {
    const head_slot = try head.state.slot();
    var batch: [32]ExitRequest = undefined;
    var served: usize = 0;
    while (served < max) {
        const n = try requests.getUncancelable(io, batch[0..@min(batch.len, max - served)], 0);
        if (n == 0) break;
        for (batch[0..n]) |request| {
            const signed: consensus_types.phase0.SignedVoluntaryExit.Type = .{ .message = request.exit, .signature = @splat(0) };
            const validity = switch (head.state.forkSeq()) {
                inline else => |f| try state_transition.getVoluntaryExitValidity(
                    f,
                    io,
                    beacon_config,
                    head.epoch_cache,
                    head.state.castToFork(f),
                    &signed,
                    false,
                    null,
                ),
            };
            const reply: ExitReply = .{ .id = request.id, .exit = request.exit, .head_slot = head_slot, .validity = validity };
            const sent = try replies[request.reply_to].putUncancelable(io, &.{reply}, 0);
            std.debug.assert(sent == 1);
        }
        served += n;
    }
    return served;
}
