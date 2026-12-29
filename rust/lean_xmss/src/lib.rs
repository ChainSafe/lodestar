//! leanVM's leanXMSS signatures, as the C functions `src/xmss/root.zig` declares. That file
//! states each function's contract and is the only caller.

#![allow(clippy::missing_safety_doc)]

use std::panic::{AssertUnwindSafe, catch_unwind};

use lean_xmss::{LeafIndex, LeanXmssExpandedSecretKey, LeanXmssPublicKey, LeanXmssSignature};

/// A decimal `usize` at compile time.
const fn parse_size(digits: &str) -> usize {
    let bytes = digits.as_bytes();
    assert!(!bytes.is_empty());
    let mut value = 0;
    let mut i = 0;
    while i < bytes.len() {
        assert!(bytes[i].is_ascii_digit());
        value = value * 10 + (bytes[i] - b'0') as usize;
        i += 1;
    }
    value
}

// `build.zig` passes the sizes of `src/constants/root.zig`, which `root.zig` passes buffers of: a
// leanVM revision with other sizes does not build until the constants change with it.
const PUBKEY_SIZE: usize = parse_size(env!("LODESTAR_XMSS_PUBKEY_SIZE"));
const MESSAGE_SIZE: usize = parse_size(env!("LODESTAR_XMSS_MESSAGE_SIZE"));
const SIGNATURE_SIZE: usize = parse_size(env!("LODESTAR_XMSS_SIGNATURE_SIZE"));
const SEED_SIZE: usize = 32;

const _: () = {
    assert!(lean_xmss::PUB_KEY_SIZE == PUBKEY_SIZE);
    assert!(lean_xmss::MESSAGE_LEN == MESSAGE_SIZE);
    assert!(lean_xmss::SIG_SIZE == SIGNATURE_SIZE);
    assert!(lean_xmss::SECRET_KEY_LEN == SEED_SIZE);
    assert!(size_of::<LeafIndex>() == 4);
};

type Seed = [u8; SEED_SIZE];
type PublicKey = [u8; PUBKEY_SIZE];
type Message = [u8; MESSAGE_SIZE];
type Signature = [u8; SIGNATURE_SIZE];

const OK: i32 = 0;
const ERR_EMPTY_RANGE: i32 = 1;
const ERR_LEAF_OUT_OF_RANGE: i32 = 2;
const ERR_INVALID_CACHE: i32 = 3;
const ERR_PANIC: i32 = 4;
const ERR_UNSUPPORTED_RANGE: i32 = 5;

pub struct Key(LeanXmssExpandedSecretKey);

/// `root.zig` lets a key be shared across threads.
const _: () = {
    const fn shared<T: Send + Sync>() {}
    shared::<Key>();
};

/// Upstream panics instead of returning an error in a few places, such as a signature for which
/// no randomizer gives an admissible encoding. A panic must not unwind into Zig.
fn guard<T>(f: impl FnOnce() -> T) -> Result<T, i32> {
    catch_unwind(AssertUnwindSafe(f)).map_err(|_| ERR_PANIC)
}

fn boxed(key: LeanXmssExpandedSecretKey) -> *mut Key {
    Box::into_raw(Box::new(Key(key)))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_xmss_key_generate(
    seed: *const Seed,
    first_leaf: LeafIndex,
    last_leaf: LeafIndex,
    out_key: *mut *mut Key,
) -> i32 {
    let seed = unsafe { &*seed };
    if first_leaf > last_leaf {
        return ERR_EMPTY_RANGE;
    }
    // leanVM builds a key over the leaves `0..=2^b - 1` only
    let leaf_count = u64::from(last_leaf) + 1;
    if first_leaf != 0 || !leaf_count.is_power_of_two() {
        return ERR_UNSUPPORTED_RANGE;
    }
    match guard(|| LeanXmssExpandedSecretKey::pruned(seed, leaf_count.trailing_zeros())) {
        Ok(Some(key)) => {
            unsafe { out_key.write(boxed(key)) };
            OK
        }
        Ok(None) => ERR_UNSUPPORTED_RANGE,
        Err(status) => status,
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_xmss_key_from_cache(
    seed: *const Seed,
    public_key: *const PublicKey,
    cache: *const u8,
    cache_len: usize,
    out_key: *mut *mut Key,
) -> i32 {
    let (seed, public_key) = unsafe { (&*seed, LeanXmssPublicKey::from_bytes(&*public_key)) };
    let cache = if cache_len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(cache, cache_len) }
    };
    match guard(|| LeanXmssExpandedSecretKey::from_cache_bytes(seed, &public_key, cache)) {
        Ok(Some(key)) => {
            unsafe { out_key.write(boxed(key)) };
            OK
        }
        Ok(None) => ERR_INVALID_CACHE,
        Err(status) => status,
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_xmss_key_free(key: *mut Key) {
    drop(unsafe { Box::from_raw(key) });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_xmss_key_public_key(key: *const Key, out_public_key: *mut PublicKey) {
    unsafe { out_public_key.write((*key).0.public_key().to_bytes()) };
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_xmss_key_leaf_range(
    key: *const Key,
    out_first_leaf: *mut LeafIndex,
    out_last_leaf: *mut LeafIndex,
) {
    let leaves = unsafe { &*key }.0.leaf_indices();
    unsafe {
        out_first_leaf.write(*leaves.start());
        out_last_leaf.write(*leaves.end());
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_xmss_key_cache_len(key: *const Key) -> usize {
    unsafe { &*key }.0.cache_to_bytes().len()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_xmss_key_cache_write(key: *const Key, out: *mut u8, out_len: usize) -> i32 {
    let bytes = unsafe { &*key }.0.cache_to_bytes();
    if bytes.len() != out_len {
        return ERR_INVALID_CACHE;
    }
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), out, out_len) };
    OK
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_xmss_sign(
    key: *const Key,
    message: *const Message,
    leaf_index: LeafIndex,
    out_signature: *mut Signature,
) -> i32 {
    let (key, message) = unsafe { (&(*key).0, &*message) };
    // Upstream panics on a leaf outside the key's range.
    if !key.leaf_indices().contains(&leaf_index) {
        return ERR_LEAF_OUT_OF_RANGE;
    }
    match guard(|| lean_xmss::sign(key, message, leaf_index).to_bytes()) {
        Ok(signature) => {
            unsafe { out_signature.write(signature) };
            OK
        }
        Err(status) => status,
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_xmss_verify(
    public_key: *const PublicKey,
    message: *const Message,
    signature: *const Signature,
) -> bool {
    let (public_key, message, signature) = unsafe { (&*public_key, &*message, &*signature) };
    guard(|| {
        lean_xmss::verify(
            &LeanXmssPublicKey::from_bytes(public_key),
            message,
            &LeanXmssSignature::from_bytes(signature),
        )
    })
    .unwrap_or(false)
}
