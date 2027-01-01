const std = @import("std");
const testing = std.testing;
const c = @import("constants");

pub const preset = @import("./preset.zig").preset;
pub const active_preset = @import("./preset.zig").active_preset;
pub const Preset = @import("./preset.zig").Preset;

// 128
pub const NUMBER_OF_COLUMNS = (preset.FIELD_ELEMENTS_PER_BLOB * 2) / preset.FIELD_ELEMENTS_PER_CELL;
pub const BYTES_PER_CELL = preset.FIELD_ELEMENTS_PER_CELL * c.BYTES_PER_FIELD_ELEMENT;
pub const CELLS_PER_EXT_BLOB = preset.FIELD_ELEMENTS_PER_EXT_BLOB / preset.FIELD_ELEMENTS_PER_CELL;

// ssz.fulu.BeaconBlockBody.getPathInfo(['blobKzgCommitments']).gindex
pub const KZG_COMMITMENTS_GINDEX = 27;
pub const KZG_COMMITMENTS_SUBTREE_INDEX = KZG_COMMITMENTS_GINDEX - std.math.pow(usize, 2, preset.KZG_COMMITMENTS_INCLUSION_PROOF_DEPTH);

/// Every validator added during an epoch transition comes from a pending deposit.
pub const MAX_VALIDATORS_ADDED_PER_EPOCH = @max(preset.MAX_PENDING_DEPOSITS_PER_EPOCH, preset.MAX_PENDING_DEPOSITS_PER_EPOCH_IZAR);

// Misc
pub const GENESIS_EPOCH = 0;

test {
    testing.refAllDecls(@This());
}
