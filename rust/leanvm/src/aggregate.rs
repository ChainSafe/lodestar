//! leanVM's aggregation of leanXMSS signatures into proofs, as the C functions
//! `src/leanvm/root.zig` declares. That file states each function's contract and is the only
//! caller.

use std::sync::Once;

use lean_vm::lean_xmss::{LeanXmssPublicKey, LeanXmssSignature};
use lean_vm::{AggregateClaims, AggregateError, AggregateProof, OutputClaims};

use crate::xmss::{Message, PublicKey, Signature};
use crate::{boxed, guard, slice};

// `root.zig` repeats these limits.
const _: () = {
    assert!(lean_vm::MAX_RECURSIONS == 16);
    assert!(lean_vm::MIN_LOG_INV_RATE == 1);
    assert!(lean_vm::MAX_LOG_INV_RATE == 4);
};

const OK: i32 = 0;
const ERR_INVALID_SIGNATURE: i32 = 1;
const ERR_MALFORMED_ENCODING: i32 = 2;
const ERR_INVALID_PROOF: i32 = 3;
const ERR_INVALID_INPUT: i32 = 4;
const ERR_INVALID_CHILD: i32 = 5;
const ERR_PROVE: i32 = 6;
const ERR_PANIC: i32 = 7;

#[repr(C)]
pub struct Claim {
    public_key: PublicKey,
    message: Message,
}

#[repr(C)]
pub struct Signed {
    public_key: PublicKey,
    message: Message,
    signature: Signature,
}

/// A proof with the claims it is for, which leanVM keeps apart.
pub struct Proof {
    claims: AggregateClaims,
    proof: AggregateProof,
}

/// `root.zig` lets a proof be shared across threads.
const _: () = {
    const fn shared<T: Send + Sync>() {}
    shared::<Proof>();
};

type Status = Result<(), i32>;

/// Lets a function body use `?`, and turns a panic into `ERR_PANIC`.
fn status(f: impl FnOnce() -> Status) -> i32 {
    match guard(f) {
        Some(Ok(())) => OK,
        Some(Err(status)) => status,
        None => ERR_PANIC,
    }
}

/// Starts leanVM's thread pool, picks its CPU tier and compiles the aggregation program, once.
/// Every function that proves or verifies runs it first: a leanVM revision may require it.
fn setup() {
    static SETUP: Once = Once::new();
    // One thread per physical core.
    SETUP.call_once(|| lean_vm::setup(0));
}

fn claims_of(claims: &[Claim]) -> AggregateClaims {
    AggregateClaims {
        lean_xmss: claims
            .iter()
            .map(|claim| (LeanXmssPublicKey::from_bytes(&claim.public_key), claim.message))
            .collect(),
        lean_sphincs: Vec::new(),
        da_commitment: None,
    }
}

fn aggregate_status(error: AggregateError) -> i32 {
    match error {
        AggregateError::InvalidInput(_) => ERR_INVALID_INPUT,
        AggregateError::InvalidSignature => ERR_INVALID_SIGNATURE,
        AggregateError::InvalidChild => ERR_INVALID_CHILD,
        AggregateError::ProvingFailed => ERR_PROVE,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn lodestar_leanvm_setup() -> i32 {
    status(|| {
        setup();
        Ok(())
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn lodestar_leanvm_protocol_version() -> u32 {
    lean_vm::PROTOCOL_VERSION
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_leanvm_aggregate(
    children: *const *const Proof,
    children_len: usize,
    signed: *const Signed,
    signed_len: usize,
    declare: *const Claim,
    declare_len: usize,
    has_declare: bool,
    log_inv_rate: u32,
    out_proof: *mut *mut Proof,
) -> i32 {
    status(|| {
        setup();
        // `aggregate` takes a slice of proofs with their claims, not of pointers to them.
        let children: Vec<_> = unsafe { slice(children, children_len) }
            .iter()
            .map(|&child| {
                let child = unsafe { &*child };
                (child.claims.clone(), child.proof.clone())
            })
            .collect();
        let signed = unsafe { slice(signed, signed_len) }
            .iter()
            .map(|signed| {
                (
                    LeanXmssPublicKey::from_bytes(&signed.public_key),
                    signed.message,
                    LeanXmssSignature::from_bytes(&signed.signature),
                )
            })
            .collect();
        let declare = has_declare.then(|| claims_of(unsafe { slice(declare, declare_len) }));
        let output = declare.as_ref().map_or(OutputClaims::All, OutputClaims::Only);
        let (claims, proof) = lean_vm::aggregate(&children, signed, Vec::new(), None, output, log_inv_rate as usize)
            .map_err(aggregate_status)?;
        unsafe { out_proof.write(boxed(Proof { claims, proof })) };
        Ok(())
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_leanvm_proof_from_bytes(
    bytes: *const u8,
    bytes_len: usize,
    claims: *const Claim,
    claims_len: usize,
    out_proof: *mut *mut Proof,
) -> i32 {
    status(|| {
        // Decoding reads the aggregation program's size.
        setup();
        let (bytes, claims) = unsafe { (slice(bytes, bytes_len), slice(claims, claims_len)) };
        let proof = AggregateProof::from_bytes(bytes).ok_or(ERR_MALFORMED_ENCODING)?;
        let claims = claims_of(claims);
        unsafe { out_proof.write(boxed(Proof { claims, proof })) };
        Ok(())
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_leanvm_proof_free(proof: *mut Proof) {
    drop(unsafe { Box::from_raw(proof) });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_leanvm_proof_verify(proof: *const Proof) -> i32 {
    status(|| {
        setup();
        let Proof { claims, proof } = unsafe { &*proof };
        if proof.verify(claims) {
            Ok(())
        } else {
            Err(ERR_INVALID_PROOF)
        }
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_leanvm_proof_to_bytes(
    proof: *const Proof,
    out_bytes: *mut *mut u8,
    out_len: *mut usize,
) {
    let bytes = unsafe { &*proof }.proof.to_bytes().into_boxed_slice();
    unsafe {
        out_len.write(bytes.len());
        out_bytes.write(Box::into_raw(bytes).cast());
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_leanvm_bytes_free(bytes: *mut u8, len: usize) {
    drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(bytes, len)) });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_leanvm_proof_claims_len(proof: *const Proof) -> usize {
    unsafe { &*proof }.claims.lean_xmss.len()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lodestar_leanvm_proof_claims(proof: *const Proof, out_claims: *mut Claim) {
    for (i, (public_key, message)) in unsafe { &*proof }.claims.lean_xmss.iter().enumerate() {
        let claim = Claim {
            public_key: public_key.to_bytes(),
            message: *message,
        };
        unsafe { out_claims.add(i).write(claim) };
    }
}
