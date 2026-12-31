//! A serialized owner advances bounded protocol state machines. Engines own protocol
//! machinery; transports connect engines to sockets; drivers wait for readiness and
//! advance with fresh time. NetworkCore coordinates discovery, peer policy and Protocols.
//! The binding runtime owns the execution environment and host delivery.
//!
//! Scheduling vocabulary:
//! - Schedule describes immediate work and the earliest deadline. It owns no work.
//! - Turn is one bounded execution opportunity; Pass traverses a defined set of work.
//! - Cycle is a logical maintenance operation that may span turns.
//! - step performs one driver iteration, including waiting; advance uses supplied input
//!   and time; pump services pending work until blocked or limited by its budget.
//!
//! Decisions and configuration:
//! - Intent describes desired state; Demand gives targets; Hints are advisory inputs.
//! - State records execution; Selection names chosen work. A SelectedDial carries a
//!   reservation, so its owner must report the attempt's disposition.
//! - Options are construction inputs, Resolved contains derived settings, and Config
//!   holds enduring configuration. Options may contain required fields.
//! - Layout describes storage sizes and offsets. Plan describes a proposed operation;
//!   Prepared values belong to a preparation/commit contract documented by their owner.
//!
//! Storage and delivery:
//! - Table emphasizes indexed entries; Catalog retains identity knowledge; Registry
//!   tracks live instances; Pool manages reusable capacity; Store retains payloads.
//! - Slot names a reusable position, Entry its contents, and Record a domain value or
//!   bookkeeping object. A generational Handle identifies an incarnation of a slot.
//! - Result is an operation's return value; Outcome its disposition; Progress records
//!   advancement and continuation; Event reports a fact; Completion answers a pending
//!   operation or stage. A completion need not end its enclosing stream or host task.
//!
//! Qualify names at domain boundaries. Protocol and JavaScript terminology keeps its
//! domain meaning, including consensus slots and epochs and Promise settlement.
//!
//! ## Stream protocol lifecycle
//!
//! Each protocol allocates bounded state in `init()`. The negotiator owns each
//! new stream until a protocol handler takes over.
//!
//! ```text
//! .stream_opened           -> Router.transportEvents()   --+
//! identify.Handler.start() -> Router.beginOutbound()     --+--> Negotiator
//! ReqResp.request()        -> Router.beginReqRespTimed() --+        |
//!                                                                   | Router.pump()
//!                                                                   v
//!                                 handler.negotiationResult() <- Outcome
//! ```
//!
//! On handoff, bind the new route with `Engine.bindStream()`, handle any coalesced
//! FIN and consume or copy the leftover bytes. Their borrow ends on cancellation,
//! `Router.releaseOutcomes()` or the next `Router.pump()`, whichever comes first.
//!
//! `StreamHandle.slot` indexes one connection's QUIC stream table. A handoff
//! changes the route stored there while the stream keeps the same slot.
//! Only the current owner interprets `Route.row`.
//!
//! ```text
//! .stream_ready -> Engine.route(stream)
//!                      |
//!                      v
//!     connection.table.entries[stream.slot].route
//!                      |
//!                      +-- owner -> which handler gets streamReady()
//!                      +-- row   -> where it finds the stream's state
//!
//! Example: Identify with two inbound and two outbound entries
//! Route.row       0           1           2            3
//! Handler     inbound[0]  inbound[1]  outbound[0]  outbound[1]
//! ```
//!
//! Look up the route at dispatch time. The engine checks the connection handle
//! and stream ID. In `streamReady()`, check the full stream handle before marking
//! work ready because the handler can reuse an index.
//!
//! The same scheduling rules apply during negotiation and after handoff.
//!
//! ```text
//!      +--- runnable work, I/O readiness or deadline ---+
//!      v                                                |
//! owner.pump() -> advance() -> deliver results -> owner.schedule()
//! ```
//!
//! - Each `pump()` advances ready or due work within a budget. On yield, keep
//!   work ready for the next turn. On blocked I/O, wait for readiness. Retain
//!   results that do not fit in the output buffer without spinning.
//! - `schedule()` reports runnable work and the earliest deadline without advancing
//!   state. Recompute it when state or output capacity changes.
//! - Handle connection closure in `transportEvents()` or `connectionClosed()`.
//! - On shutdown, cancel each handler's streams, then call
//!   `router.negotiator.cancelAll(engine)` to close any streams still
//!   owned by the negotiator before `deinit()` frees their storage.

pub const gossip_processor = @import("gossip_processor/root.zig");
pub const chain = @import("chain.zig");
pub const application_policy = @import("application_policy.zig");
pub const SlotClock = @import("slot_clock.zig").SlotClock;
pub const application_state = @import("application_state.zig");
pub const configuration = @import("configuration.zig");
pub const metrics = @import("metrics/export.zig");
pub const logging = @import("logging.zig");
pub const stream_trace = @import("stream_trace.zig");
pub const xray = @import("xray/probe.zig");
pub const identify = @import("identify/root.zig");
pub const capabilities = @import("capabilities.zig");
pub const peer_manager = @import("peer_manager.zig");
pub const PeerManager = peer_manager.PeerManager;
pub const NetworkCore = @import("network_core.zig").NetworkCore;
pub const driver = @import("driver.zig");
pub const transport_test_support = @import("transport_test_support.zig");
pub const Schedule = types.Schedule;
pub const peers = @import("peers/root.zig");
pub const advertisement = @import("advertisement.zig");
pub const local_state = @import("local_state.zig");
pub const control_wire = @import("control_wire.zig");
pub const constants = @import("constants.zig");
pub const types = @import("types.zig");
pub const time = @import("time.zig");
pub const wire = @import("wire/root.zig");
pub const quic = @import("quic/root.zig");
pub const tls = @import("tls/root.zig");
pub const udp = @import("udp");
pub const protocol = @import("protocol.zig");
pub const Router = @import("router.zig").Router;
pub const Protocols = @import("protocols.zig").Protocols;
pub const stream_io = @import("stream_io.zig");
pub const reqresp = @import("reqresp/root.zig");
pub const gossipsub = @import("gossipsub/root.zig");

pub const Transport = @import("transport.zig").Transport;
pub const Negotiator = @import("negotiate.zig").Negotiator;
pub const Engine = quic.Engine;
pub const ConnectionHandle = types.ConnectionHandle;
pub const StreamHandle = types.StreamHandle;
pub const Event = quic.Engine.Event;
pub const Limits = quic.Engine.Limits;
pub const CloseReason = types.CloseReason;
pub const Now = types.Now;
pub const Address = types.Address;
pub const PeerId = wire.peer_id.PeerId;
pub const Multiaddr = wire.multiaddr.Multiaddr;
pub const KeyPair = wire.keys.KeyPair;

test {
    _ = xray;
    _ = @import("chain.zig");
    _ = gossip_processor;
    _ = peers;
    _ = advertisement;
    _ = local_state;
    _ = control_wire;
    _ = constants;
    _ = types;
    _ = wire;
    _ = quic;
    _ = tls;
    _ = udp;
    _ = Transport;
    _ = Negotiator;
    _ = stream_io;
    _ = reqresp;
    _ = gossipsub;
    _ = @import("wait.zig");
    _ = Router;
    _ = Protocols;
    _ = @import("network_core.zig");
    _ = driver;
    _ = @import("counting_allocator.zig");
    _ = @import("deadline_heap.zig");
    _ = configuration;
    _ = application_policy;
    _ = application_state;
    _ = @import("capabilities.zig");
    _ = identify;
    _ = metrics;
    _ = logging;
    _ = @import("metrics/histogram.zig");
    _ = @import("reqresp/metrics.zig");
}
