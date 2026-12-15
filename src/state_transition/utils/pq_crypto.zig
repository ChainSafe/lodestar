//! Temporary stand-in for the `xmss` module until the leanXMSS bridge is linked.
const c = @import("constants");

pub fn verify(
    pubkey: *const [c.XMSS_PUBKEY_SIZE]u8,
    message: *const [c.XMSS_MESSAGE_SIZE]u8,
    signature: *const [c.XMSS_SIGNATURE_SIZE]u8,
) bool {
    _ = pubkey;
    _ = message;
    _ = signature;
    return false;
}
