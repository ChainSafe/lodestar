//! The wire profile of segmented groups: which descriptors are taken, and how long a body may
//! be. It is what the Rust blueprint takes, so that its publishers and the devnets' are read,
//! and departs from the pinned specification (seacast-lite.md 1, `valid_descriptor`) twice:
//!
//! - Either encoding goes with either version, against the specification's pairing of coded
//!   with snappy and plain with raw (seacast-codec segment.rs:184).
//! - A plain group has at most the indices a bitmap names, 1,024, against
//!   `MAX_PLAIN_CHUNKS = 8192` (seacast-core bitmap.rs:14). A plain group past it is refused.

const max_bitmap_bits = @import("../bitmap.zig").max_bitmap_bits;

/// The size a publisher cuts a body at, uncompressed (`UNIT`).
pub const unit: usize = 16 * 1024;
/// The most chunks of a coded group, data and parity (`MAX_CHUNKS`).
pub const max_chunks: u32 = 256;
pub const max_plain_chunks: u32 = max_bitmap_bits;
pub const max_segment_size: u32 = 2 * unit;

pub const version_plain: u8 = 1;
pub const version_coded: u8 = 2;
pub const encoding_raw: u8 = 0;
pub const encoding_snappy: u8 = 1;

/// The longest body, whatever the group's version and encoding: what a publisher cuts at `unit`
/// into the most plain chunks. The specification bounds a group's segmented bytes and no body:
/// a raw plain group of `max_segment_size` chunks would say twice this, and has no body here.
pub const max_body: usize = max_plain_chunks * unit;

comptime {
    @import("std").debug.assert(max_body == 16 * 1024 * 1024);
}
