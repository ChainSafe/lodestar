//! The leanXMSS signer records leaf reservations on disk before signing.
//! Use the same history for every signature under a key, including
//! registration. Callers must enforce consensus slashing protection separately.
//!
//! For a new key, call `create`. For a migrated key, call `importLeafHistory`
//! with its complete history. Then call `installTreeCache` and `Signer.open`.
//! On subsequent starts, call `Signer.open` directly.
//!
//! Keep one private directory per key on a local filesystem that supports
//! directory locks, atomic file replacement, exclusive directory rename
//! and directory sync. On macOS, `error.FullSyncUnsupported` means the
//! filesystem lacks the required F_FULLFSYNC support.
//! A crash during creation can leave a `.tmp-*` directory. Only the final
//! key directory holds the active history.
//!
//! The seed can rebuild `tree` but cannot recover leaf history. If `state`
//! is missing or corrupt, stop signing. Never delete the key directory
//! to start over. A stale `state` can pass its checksum and allow leaf reuse.
//!
//! Stop signing before moving a key, transferring history or installing a
//! tree cache. Before restarting the old signer, stop the new one and
//! import its latest history into the old directory.

const Store = @import("Store.zig");

pub const Signer = @import("Signer.zig").Signer;
pub const max_history_ranges = @import("LeafUsage.zig").max_stored_ranges;

/// Initialize empty history for a key that has never signed. Returns
/// `error.PathAlreadyExists` for an existing directory, even an empty one.
/// A failed sync can leave the history in place. Resolve storage errors
/// and inspect the history with `exportLeafHistory` before proceeding.
pub const create = Store.create;

/// The sorted, disjoint ranges include unused leaves from past reservations.
/// Free the returned slice with `allocator`.
pub const exportLeafHistory = Store.exportLeafHistory;

/// Check the source, chain and public key before importing. Import merges
/// inclusive ranges with local history, ignoring order and duplicates.
/// After a failure, do not sign until a retry with the same history succeeds.
///
/// The input and merged history are each limited to `max_history_ranges`.
/// A merged history at that limit must include leaf 0.
pub const importLeafHistory = Store.importLeafHistory;

/// Install or replace the cache for a stopped signer with valid leaf history.
/// The caller retains ownership of `tree` and can free it before opening.
/// A sync error can leave the new cache in place. Retrying is safe.
/// The signer verifies each subtree on first use.
pub const installTreeCache = Store.installTreeCache;

test {
    _ = @import("Signer.zig");
    _ = @import("Store.zig");
    _ = @import("TreeCache.zig");
    _ = @import("LeafUsage.zig");
    _ = @import("leaf_history.zig");
    _ = @import("root_test.zig");
}
