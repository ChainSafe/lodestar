//! The SEACAST binding's counters as Prometheus families. Written only for a node that
//! runs SEACAST: with the option off none of these families exists.

const std = @import("std");
const seacast = @import("seacast");
const prom = @import("../../metrics/registry.zig");
const timing = @import("../../metrics/timing.zig");
const binding_mod = @import("binding.zig");
const frame_pool = @import("frame_pool.zig");

const Binding = binding_mod.Binding;

pub fn write(binding: *const Binding, w: *prom.Encoder) prom.Error!void {
    const c = &binding.counters;
    try w.scalar(.{ .name = "gossipsub_seacast_chunks_received_total", .kind = .counter, .help = "Messages received on the execution payload segment topic" }, c.chunks_received);
    try w.scalar(.{ .name = "gossipsub_seacast_chunks_kept_total", .kind = .counter, .help = "Received chunks the SEACAST node kept" }, c.chunks_kept);
    const rejected = try w.family(.{ .name = "gossipsub_seacast_chunks_rejected_total", .kind = .counter, .help = "Received chunks not kept: malformed, refused for want of a slot or a peer id, or not wanted by the node", .labels = &.{"reason"} });
    try rejected.sample(.{"malformed"}, c.chunks_malformed);
    try rejected.sample(.{"refused"}, c.chunks_refused);
    try rejected.sample(.{"not_kept"}, c.chunks_received -| c.chunks_kept -| c.chunks_malformed -| c.chunks_refused);
    try w.scalar(.{ .name = "gossipsub_seacast_chunks_sent_total", .kind = .counter, .help = "Chunks written to peers" }, c.chunks_sent);
    const groups = try w.family(.{ .name = "gossipsub_seacast_groups_decoded_total", .kind = .counter, .help = "Groups whose level 2 ran, by result", .labels = &.{"result"} });
    try groups.sample(.{"completed"}, c.decodes_taken);
    try groups.sample(.{"failed"}, c.decodes_failed);
    try groups.sample(.{"stale"}, c.decodes_stale);
    const decode = try w.histograms(.{ .name = "gossipsub_seacast_decode_seconds", .kind = .histogram, .help = "Time from a group's decode job starting to its result reaching the node", .unit = .seconds }, timing.Duration);
    try decode.histogram(.{}, &binding.decode_time);
    const bodies = try w.family(.{ .name = "gossipsub_seacast_bodies_total", .kind = .counter, .help = "Decoded execution payload envelopes by what became of them", .labels = &.{"result"} });
    try bodies.sample(.{"accepted"}, c.bodies_delivered);
    try bodies.sample(.{"rejected"}, c.bodies_rejected);
    try bodies.sample(.{"ignored"}, c.bodies_ignored);
    try bodies.sample(.{"duplicate"}, c.bodies_duplicate);
    try bodies.sample(.{"expired"}, c.bodies_expired);
    try w.scalar(.{ .name = "gossipsub_seacast_bodies_deferred_total", .kind = .counter, .help = "Times a decoded envelope waited because the gossip processor had no room" }, c.bodies_deferred);
    const publishes = try w.family(.{ .name = "gossipsub_seacast_publishes_total", .kind = .counter, .help = "Envelopes this node published, by whether they went out as chunks", .labels = &.{"result"} });
    try publishes.sample(.{"published"}, c.published);
    try publishes.sample(.{"refused"}, c.publishes_refused);
    try w.scalar(.{ .name = "gossipsub_seacast_writes_aborted_total", .kind = .counter, .help = "Entries not written whole, whose peer was disconnected from the SEACAST node" }, c.writes_aborted);
    try w.enums(.{ .name = "gossipsub_seacast_penalties_total", .kind = .counter, .help = "Penalties the SEACAST node raised", .labels = &.{"reason"} }, seacast.PenaltyReason, &c.penalties);
    try w.scalar(.{ .name = "gossipsub_seacast_jobs_cancelled_total", .kind = .counter, .help = "Proof and decode jobs the SEACAST node stopped awaiting" }, c.jobs_cancelled);
    try w.scalar(.{ .name = "gossipsub_seacast_job_waits_total", .kind = .counter, .help = "Turns a job waited for pool slots or for room in the SEACAST node" }, c.job_waits);
    try w.scalar(.{ .name = "gossipsub_seacast_topic_switches_total", .kind = .counter, .help = "Fork digest boundaries at which the segment topic changed" }, c.topic_switches);
    const free = try w.family(.{ .name = "gossipsub_seacast_pool_free_slots_count", .kind = .gauge, .help = "Free slots of the SEACAST frame pool", .labels = &.{"class"} });
    inline for (std.meta.fields(frame_pool.Class)) |class| {
        try free.sample(.{class.name}, binding.pool.freeCount(@enumFromInt(class.value)));
    }
    try w.scalar(.{ .name = "gossipsub_seacast_cancels_outstanding_count", .kind = .gauge, .help = "Cancelled jobs whose end the SEACAST node has not been told" }, binding.node.cancelsOutstanding());
    const record = binding.strikes();
    try w.scalar(.{ .name = "gossipsub_seacast_peer_strikes_count", .kind = .gauge, .help = "Strikes on the records of the connected peers" }, record.strikes);
    try w.scalar(.{ .name = "gossipsub_seacast_unreliable_peers_count", .kind = .gauge, .help = "Connected peers the SEACAST node takes to be unreliable" }, record.unreliable);
    try w.scalar(.{ .name = "gossipsub_seacast_jobs_queued_count", .kind = .gauge, .help = "Jobs in hand or waiting: a proof batch, a decode, or an envelope to encode" }, binding.jobsQueued());
    try w.scalar(.{ .name = "gossipsub_seacast_reserved_bytes", .kind = .gauge, .help = "Memory the SEACAST binding reserved at startup", .unit = .bytes }, binding.allocated_bytes);
}
