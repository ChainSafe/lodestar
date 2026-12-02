//! The wire profile of segmented groups: which descriptors are taken, and
//! how long a body may be. The one place it is decided. `interop` is what
//! the node runs: what the Rust blueprint takes, so that its publishers and
//! the devnets' are read. Where it departs from the pinned specification
//! (seacast-lite.md 1, `valid_descriptor`), the field says so.

const max_bitmap_bits = @import("../bitmap.zig").max_bitmap_bits;

/// The size a publisher cuts a body at, uncompressed (`UNIT`).
pub const unit: usize = 16 * 1024;

/// The most chunks of a coded group, data and parity (`MAX_CHUNKS`).
pub const max_chunks: u32 = 256;

/// `MAX_SEGMENT_SIZE`.
pub const max_segment_size: u32 = 2 * unit;

pub const version_plain: u8 = 1;
pub const version_coded: u8 = 2;
pub const encoding_raw: u8 = 0;
pub const encoding_snappy: u8 = 1;

pub const Rules = struct {
    /// Whether a version has one encoding: coded with snappy, plain with
    /// raw.
    encoding_by_version: bool,
    /// The most chunks of a plain group.
    max_plain_chunks: u32,
};

/// The specification's own (seacast-lite.md 1): `d.version == 2` goes with
/// `d.encoding == 1`, `d.version == 1` with `d.encoding == 0`, and
/// `MAX_PLAIN_CHUNKS = 8192`. Not run: a predicate to tell the departures by.
pub const spec: Rules = .{ .encoding_by_version = true, .max_plain_chunks = 8192 };

/// What the node takes. Two departures from `spec`:
///
/// - Either encoding goes with either version, against `valid_descriptor`'s
///   pairing: the blueprint's rule (seacast-codec segment.rs:184).
/// - A plain group has at most the indices a bitmap names, 1,024, against
///   `MAX_PLAIN_CHUNKS = 8192` (seacast-lite.md 1 and 8.3): the blueprint's
///   bitmap (seacast-core bitmap.rs:14). A plain group past it is refused.
pub const interop: Rules = .{ .encoding_by_version = false, .max_plain_chunks = max_bitmap_bits };

/// The longest body, whatever the group's version and encoding: what a
/// publisher cuts at `unit` into the most plain chunks. The specification
/// bounds a group's segmented bytes and no body: a raw plain group of
/// `max_segment_size` chunks would say twice this, and has no body here.
pub const max_body: usize = interop.max_plain_chunks * unit;

comptime {
    const assert = @import("std").debug.assert;
    assert(interop.max_plain_chunks <= spec.max_plain_chunks);
    assert(max_body == 16 * 1024 * 1024);
}
