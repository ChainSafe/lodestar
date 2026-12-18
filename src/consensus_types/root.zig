const std = @import("std");
const testing = std.testing;

pub const primitive = @import("primitive.zig");
pub const phase0 = @import("phase0.zig");
pub const altair = @import("altair.zig");
pub const bellatrix = @import("bellatrix.zig");
pub const capella = @import("capella.zig");
pub const deneb = @import("deneb.zig");
pub const electra = @import("electra.zig");
pub const fulu = @import("fulu.zig");
pub const gloas = @import("gloas.zig");
pub const heze = @import("heze.zig");
pub const izar = @import("izar.zig");

test {
    testing.refAllDecls(primitive);
    testing.refAllDecls(phase0);
    testing.refAllDecls(altair);
    testing.refAllDecls(bellatrix);
    testing.refAllDecls(capella);
    testing.refAllDecls(deneb);
    testing.refAllDecls(electra);
    testing.refAllDecls(fulu);
    testing.refAllDecls(gloas);
    testing.refAllDecls(heze);
    testing.refAllDecls(izar);
}
