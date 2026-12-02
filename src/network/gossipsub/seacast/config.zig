//! The operator's boot-time choice to run SEACAST on the execution payload
//! segment topic. Absent from the gossip options, nothing of SEACAST exists:
//! no segment topic, no binding, no slab.

const std = @import("std");
const clock = @import("clock");

pub const uplink_bps_min: u64 = 1_000_000;
pub const uplink_bps_max: u64 = 100_000_000_000;

/// What makes a group authentic. `committed`: an installed block's bid commits its
/// descriptor. `devnet_first_seen`: the stand-in for devnets whose bids commit none.
pub const Domain = enum { committed, devnet_first_seen };

pub const Config = struct {
    /// The node's uplink in bits per second (`NodeConfig.uplink_bps`).
    uplink_bps: u64,
    domain: Domain = .committed,
    clock: clock.ClockConfig,
    live_slots: u8 = 2,
    groups_per_slot: u8 = 2,
    deferred_chunks: u16 = 256,
    unverified_chunks: u16 = 32,
    /// What waits for one peer at one time (`CapacityConfig.max_queue_entries_per_peer`),
    /// in each of the node's two lanes. The default holds the widest coded group whole,
    /// whatever the mesh, and what a peer of a mesh of six is pushed of the widest plain
    /// group at `R = 2`, with 64 control items. A push past it is offered instead, once:
    /// the chunk then takes an ask to arrive, and does not arrive from this peer if its
    /// receiver could not yet tell of the group when the offer came.
    queue_entries: u16 = 320,
    /// Whole bodies held at one time: one being published, one being decoded and one
    /// with the application. Two at least: bodies being published never hold the last,
    /// so that a decode has one whatever is published meanwhile.
    body_slots: u8 = 3,
    /// The node's work in one gossipsub turn (`Node.advance`).
    advance_budget: u32 = 256,
    /// Where proofs, level 2 and a publisher's encoding run. `stepped`: on the network
    /// thread, `job_steps` bounded steps a turn, for tests.
    executor: enum { worker, stepped } = .worker,
    job_steps: u16 = 16,
    /// How often the network thread looks for a worker's result.
    job_poll_ms: u16 = 1,
    /// A chunk's proof is checked as a job, off the chunk path.
    defer_proofs: bool = false,
    /// The longest an entry the node gave may take to be whole on the wire before its
    /// peer is disconnected from the node (`seacast.host` "Writes"): half the payload
    /// type's `promise` at most. The stream and the session stay: the stock active-send
    /// timeout alone ends a stream that takes no writes.
    write_timeout_ms: u16 = 200,
    /// The longest the node's timers wait for sessions whose input a turn left unread: an
    /// answer among it may be due (`seacast.host` "Time"). Half the payload type's
    /// `promise` at most; zero holds nothing.
    timer_hold_ms: u16 = 100,

    pub fn validate(self: *const Config) error{InvalidLimits}!void {
        if (self.uplink_bps < uplink_bps_min or self.uplink_bps > uplink_bps_max) return error.InvalidLimits;
        self.clock.validate() catch return error.InvalidLimits;
        if (self.live_slots == 0 or self.live_slots > 8 or self.groups_per_slot == 0 or self.groups_per_slot > 8) return error.InvalidLimits;
        if (self.deferred_chunks == 0 or self.unverified_chunks == 0 or self.body_slots < 2) return error.InvalidLimits;
        if (self.advance_budget < 16 or self.advance_budget > 65_536) return error.InvalidLimits;
        if (self.write_timeout_ms == 0 or self.job_steps == 0 or self.job_poll_ms == 0) return error.InvalidLimits;
        if (self.queue_entries < 64 or self.queue_entries > 4096) return error.InvalidLimits;
    }
};
