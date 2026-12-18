//! leanXMSS, ethereum/lean-xmss 5856693ec1, formal/Scheme/Spec.lean.
//! Upstream advises against production use while the scheme is under audit.
//! `SigningTree.generate` builds the full tree specified by leanXMSS.
//! `generatePruned` follows evm/xmss.py for test keys.
//! Signatures use the indexed encoding from ethereum/consensus-specs pq-orbit.
//! Callers must durably reserve each leaf before signing, across all signers
//! and restarts. SigningTree and Subtree do not track leaf use.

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
    _ = @import("SigningTree.zig");
    _ = @import("Subtree.zig");
    _ = @import("root_test.zig");
}
