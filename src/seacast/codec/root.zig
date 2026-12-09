//! The chunk codec of segmented groups: segmentation, the Reed-Solomon code
//! and the Merkle commitment (seacast-lite.md 1). What a frame is, and what
//! a group belongs to, is the object type's (`eth`).

pub const merkle = @import("merkle.zig");
pub const profile = @import("profile.zig");
pub const reed_solomon = @import("reed_solomon.zig");
pub const segment = @import("segment.zig");
pub const snappy = @import("snappy.zig");

pub const Descriptor = segment.Descriptor;
pub const Group = segment.Group;
pub const Limits = segment.Limits;
pub const Step = segment.Step;
pub const groupId = segment.groupId;

test {
    _ = merkle;
    _ = reed_solomon;
    _ = segment;
    _ = snappy;
}
