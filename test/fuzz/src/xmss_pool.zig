//! Layout of the file `tools/write_xmss_pool.zig` writes at build time and
//! `fuzz_xmss_verify.zig` embeds: leanXMSS keys whose every chain value is known,
//! digests ground for them, and signatures from this repository's signer.

pub const Hash = [20]u8;
pub const Message = [40]u8;
pub const chain_count = 80;
pub const max_digit = 3;
pub const tree_height = 32;
pub const target_sum = 160;

/// Bytes between the public key and the message in a digest input.
pub const frame = [2]u8{ 0, 18 } ++ "leanXMSS:160-v1\x00\x00\x00".*;

/// `key message signature`.
pub const Record = [40 + 40 + 2264]u8;

/// One leaf under a path of arbitrary siblings. Verification cannot tell it
/// from a key with more leaves, and it can sit at any leaf index.
pub const Key = extern struct {
    parameter: Hash,
    root: Hash,
    /// Big-endian.
    leaf_index: [4]u8,
    /// `chains[i][j]` is chain `i` after `j` steps.
    chains: [chain_count][max_digit + 1]Hash,
    path: [tree_height]Hash,
};

/// A message and randomizer whose digest under the key's parameter and leaf
/// index and under `root` has a chosen digit sum.
pub const Digest = extern struct {
    key: u8,
    kind: Kind,
    /// The key's root, except for `.wrong_root`.
    root: Hash,
    message: Message,
    randomizer: Hash,
    digest: Hash,

    pub const Kind = enum(u8) {
        /// Digit sum 160: the signature opened from the key's chains verifies.
        valid,
        sum_159,
        sum_161,
        /// Digit sum 162 or more. Hashing while fuzzing does not get there: a random
        /// digest has a sum near 120.
        sum_above,
        /// Digit sum 160 under a root one bit away from the key's.
        wrong_root,
    };
};

/// Per key: four valid digests, the first two for one message, then one of each other kind.
pub const digest_kinds = [_]Digest.Kind{
    .valid, .valid, .valid, .valid, .sum_159, .sum_161, .sum_above, .wrong_root,
};

pub const key_count = 48;
pub const signed_count = 8;
pub const vector_count = 10;

pub const Pool = extern struct {
    keys: [key_count]Key,
    digests: [key_count][digest_kinds.len]Digest,
    /// Valid records from `lean_xmss.SigningTree`, for keys of 1, 4 and 1024 leaves.
    signed: [signed_count]Record,
    /// The specification's test vectors, accepted and rejected.
    vectors: [vector_count]Record,
};

/// Digit `i` selects the opened step of chain `i`. The most significant digit comes first.
pub fn digit(digest: *const Hash, i: usize) u2 {
    return @truncate(digest[i / 4] >> @intCast(6 - 2 * (i % 4)));
}

comptime {
    const assert = @import("std").debug.assert;
    assert(@alignOf(Pool) == 1);
    assert(@sizeOf(Key) == 7084);
    assert(@sizeOf(Digest) == 102);
}
