//! The leanXMSS signer records leaf reservations on disk before signing.
//! Use the same history for every signature under a key, including
//! registration. Callers must enforce consensus slashing protection separately.
//!
//! Keep one private directory per key on a local filesystem that supports
//! directory locks, atomic rename and directory sync. The seed can rebuild
//! the tree but cannot recover leaf history. An old `state` file can pass
//! the checksum and still allow leaf reuse.
//!
//! Stop signing before moving a key, transferring history or installing a
//! tree cache. Before restarting the old signer, stop the new one and
//! import its latest history into the old directory.

const Store = @import("Store.zig");

pub const Signer = @import("Signer.zig").Signer;

/// The sorted, disjoint ranges include unused leaves from past reservations.
/// Free the returned slice with `allocator`.
pub const exportLeafHistory = Store.exportLeafHistory;

/// Check the source, chain and public key before importing. Import merges
/// inclusive ranges with local history, ignoring order and duplicates.
/// If an import fails, do not sign until a retry succeeds.
///
/// The input and merged history are each limited to 2^20 + 1 ranges.
/// A merged history at that limit must cover the key's first leaf.
/// If the tree is missing, `installTreeCache` checks this condition.
pub const importLeafHistory = Store.importLeafHistory;

/// Install the missing cache before opening an imported key. Existing caches
/// are never replaced. The signer verifies each subtree on first use.
pub const installTreeCache = Store.installTreeCache;

test {
    _ = @import("Signer.zig");
    _ = @import("Store.zig");
    _ = @import("LeafUsage.zig");
    _ = @import("root_test.zig");
}
