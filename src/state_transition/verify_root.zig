//! Verification and fork choice must share one module for these source files.
//! Keep the production package's public API independent of the harness.
pub const attestation = @import("utils/attestation.zig");
pub const gloas = @import("utils/gloas.zig");
pub const withdrawals = @import("block/process_withdrawals.zig");
pub const computeEpochAtSlot = @import("root.zig").computeEpochAtSlot;
pub const computeStartSlotAtEpoch = @import("root.zig").computeStartSlotAtEpoch;
pub const finality = @import("epoch/finality.zig");
