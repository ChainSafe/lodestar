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

// Misc
pub const GENESIS_EPOCH = 0;

test {
    testing.refAllDecls(@This());
}
