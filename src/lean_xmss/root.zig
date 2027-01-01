//! leanXMSS v0.2, ethereum/lean-xmss-specs 1ae569807d, formal/Scheme/Spec.lean.
//! Upstream advises against production use while the scheme is under audit.
//!
//! Use a fresh seed for each key. A key can sign at indices 0 through
//! 2^b - 1, where b is fixed at key generation. The public key does not
//! encode b, so verification cannot enforce a signer's leaf limit.
//! SigningTree and Subtree do not track leaf use. Callers must durably
//! reserve each leaf before signing, across all signers and restarts.

const params = @import("params.zig");
const layout = @import("layout.zig");
const verification = @import("verify.zig");

pub const Hash = params.Hash;
pub const Seed = params.Seed;
pub const Message = params.Message;
pub const chain_count = params.chain_count;
pub const tree_height = params.tree_height;

pub const PublicKey = layout.PublicKey;
pub const Signature = layout.Signature;
pub const LeafRange = @import("tree.zig").LeafRange;
pub const SigningTree = @import("SigningTree.zig");
pub const Subtree = @import("Subtree.zig");
pub const Verification = verification.Verification;
pub const verify = verification.verify;
pub const verifyMany = verification.verifyMany;

test {
    _ = @import("wots.zig");
    _ = @import("tree.zig");
    _ = @import("SigningTree.zig");
    _ = @import("Subtree.zig");
    _ = @import("root_test.zig");
}
