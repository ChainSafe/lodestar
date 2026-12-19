//! [leanVM]'s aggregation of leanXMSS signatures into proofs, over the Rust crate in
//! `rust/leanvm`, which `build.zig` links into the `xmss` module: the keys and signatures of
//! `xmss` and the proofs here come from the one leanVM revision that crate pins.
//!
//! `available` is false on a target with no library, where every function that would call it
//! fails with `error.Unavailable` (and `xmss` does not compile).
//!
//! `aggregate` blocks and fans out over leanVM's own thread pool. Everything else runs on the
//! calling thread.
//!
//! [leanVM]: https://github.com/leanEthereum/leanVM

const std = @import("std");
const options = @import("leanvm_options");
const scheme = @import("xmss");
const pool_allocator = @import("allocator.zig");

pub const available: bool = options.leanvm_available;

extern fn lodestar_leanvm_allocator_stats(out: *pool_allocator.Stats) void;

/// The allocator the library calls, which `build.zig` links with it as its own object
pub const rust_allocator = struct {
    pub const Stats = pool_allocator.Stats;

    /// Zero on a target without the library
    pub fn stats() Stats {
        if (!available) return .{};
        var out: Stats = undefined;
        lodestar_leanvm_allocator_stats(&out);
        return out;
    }
};

// `rust/leanvm` asserts these limits against leanVM's.
pub const max_recursions = 16;
pub const min_log_inv_rate = 1;
pub const max_log_inv_rate = 4;

pub const Error = error{
    Unavailable,
    /// A raw signature `aggregate` refused: one that does not verify.
    InvalidSignature,
    /// Bytes that do not decode as a proof.
    MalformedEncoding,
    /// The proof does not prove its claims, or they are not strictly sorted.
    InvalidProof,
    /// A request `aggregate` cannot serve: nothing to publish, a declared claim that no child or
    /// signature backs, declared claims not strictly sorted, more than `max_recursions` children,
    /// or a rate out of range.
    InvalidInput,
    /// A child `aggregate` could not walk.
    InvalidChild,
    /// Proving failed, as it does on an invalid child that passed leanVM's checks, or on too many
    /// claims for one proof.
    Prove,
    /// leanVM panicked.
    Internal,
};

const Status = enum(i32) {
    ok,
    invalid_signature,
    malformed_encoding,
    invalid_proof,
    invalid_input,
    invalid_child,
    prove,
    panic,
    _,
};

fn check(status: Status) Error!void {
    return switch (status) {
        .ok => {},
        .invalid_signature => error.InvalidSignature,
        .malformed_encoding => error.MalformedEncoding,
        .invalid_proof => error.InvalidProof,
        .invalid_input => error.InvalidInput,
        .invalid_child => error.InvalidChild,
        .prove => error.Prove,
        .panic, _ => error.Internal,
    };
}

/// `rust/leanvm/src/aggregate.rs`, which nothing checks these declarations against.
/// A slice's pointer may be anything when its length is zero.
const c = struct {
    extern fn lodestar_leanvm_setup() Status;
    extern fn lodestar_leanvm_protocol_version() u32;
    extern fn lodestar_leanvm_aggregate(
        children: [*]const *const Proof,
        children_len: usize,
        signed: [*]const xmss.Signed,
        signed_len: usize,
        declare: [*]const xmss.Claim,
        declare_len: usize,
        has_declare: bool,
        log_inv_rate: u32,
        out_proof: **Proof,
    ) Status;
    extern fn lodestar_leanvm_proof_from_bytes(
        bytes: [*]const u8,
        bytes_len: usize,
        claims: [*]const xmss.Claim,
        claims_len: usize,
        out_proof: **Proof,
    ) Status;
    extern fn lodestar_leanvm_proof_free(proof: *Proof) void;
    extern fn lodestar_leanvm_proof_verify(proof: *const Proof) Status;
    /// Free `out_bytes` with `lodestar_leanvm_bytes_free`.
    extern fn lodestar_leanvm_proof_to_bytes(proof: *const Proof, out_bytes: *[*]u8, out_len: *usize) void;
    extern fn lodestar_leanvm_bytes_free(bytes: [*]u8, len: usize) void;
    extern fn lodestar_leanvm_proof_claims_len(proof: *const Proof) usize;
    /// `out_claims` holds `lodestar_leanvm_proof_claims_len` claims.
    extern fn lodestar_leanvm_proof_claims(proof: *const Proof, out_claims: [*]xmss.Claim) void;
};

/// Whether this build can call leanVM on the running CPU. The archive is built for the target's
/// baseline CPU, or for this machine's in a native build, and leanVM picks the fastest of its
/// prover's CPU tiers at run time, so it runs wherever the build does. A `-Drust-cpu` of the
/// builder's choosing is taken at its word.
pub fn cpuSupported() bool {
    return available;
}

/// Starts leanVM's thread pool, picks its CPU tier and compiles the aggregation program. Optional:
/// the first `aggregate`, `Proof.fromBytes` or `Proof.verify` runs it otherwise, and pays for it.
pub fn setup() Error!void {
    if (!available) return error.Unavailable;
    try check(c.lodestar_leanvm_setup());
}

/// leanVM's protocol version. Proofs verify only between builds of the same one.
pub fn protocolVersion() Error!u32 {
    if (!available) return error.Unavailable;
    return c.lodestar_leanvm_protocol_version();
}

/// The claims and signatures `aggregate` takes, in the `xmss` module's sizes.
pub const xmss = struct {
    pub const message_len = @sizeOf(Message);
    pub const public_key_size = @sizeOf(PublicKey);
    pub const signature_size = @sizeOf(Signature);

    pub const Message = scheme.Message;
    pub const PublicKey = scheme.PublicKey;
    pub const Signature = scheme.Signature;

    /// `public_key` signed `message`. An aggregate's claims are strictly sorted by `lessThan`,
    /// so they hold no duplicate.
    pub const Claim = extern struct {
        public_key: PublicKey,
        message: Message,

        pub fn lessThan(_: void, a: Claim, b: Claim) bool {
            return std.mem.order(u8, std.mem.asBytes(&a), std.mem.asBytes(&b)) == .lt;
        }
    };

    /// A claim and the signature that backs it.
    pub const Signed = extern struct {
        public_key: PublicKey,
        message: Message,
        signature: Signature,
    };

    comptime {
        std.debug.assert(@sizeOf(Claim) == public_key_size + message_len);
        std.debug.assert(@sizeOf(Signed) == public_key_size + message_len + signature_size);
    }
};

/// An aggregate: a proof that each of its claims is backed by a valid leanXMSS signature, at a
/// leaf index nothing reveals.
///
/// Its claims are strictly sorted by `xmss.Claim.lessThan`. They count claims, not signers: one
/// key may hold a claim per message.
///
/// May be shared across threads. `deinit` must not overlap another call.
pub const Proof = opaque {
    /// Decodes `bytes` as a proof of the claims `expected`, which the wire does not carry: the
    /// receiver supplies what it expects the proof to attest.
    ///
    /// Decoding does NOT verify: call `verify` before believing the claims.
    pub fn fromBytes(bytes: []const u8, expected: []const xmss.Claim) Error!*Proof {
        if (!available) return error.Unavailable;
        var proof: *Proof = undefined;
        try check(c.lodestar_leanvm_proof_from_bytes(bytes.ptr, bytes.len, expected.ptr, expected.len, &proof));
        return proof;
    }

    pub fn deinit(self: *Proof) void {
        if (!available) return;
        c.lodestar_leanvm_proof_free(self);
    }

    /// Fails with `error.InvalidProof`.
    pub fn verify(self: *const Proof) Error!void {
        if (!available) return error.Unavailable;
        try check(c.lodestar_leanvm_proof_verify(self));
    }

    /// The wire encoding, which omits the claims. The caller owns the result.
    pub fn toBytes(self: *const Proof, allocator: std.mem.Allocator) (Error || std.mem.Allocator.Error)![]u8 {
        if (!available) return error.Unavailable;
        var ptr: [*]u8 = undefined;
        var len: usize = 0;
        c.lodestar_leanvm_proof_to_bytes(self, &ptr, &len);
        defer c.lodestar_leanvm_bytes_free(ptr, len);
        return allocator.dupe(u8, ptr[0..len]);
    }

    /// The caller owns the result.
    pub fn claims(self: *const Proof, allocator: std.mem.Allocator) (Error || std.mem.Allocator.Error)![]xmss.Claim {
        if (!available) return error.Unavailable;
        const out = try allocator.alloc(xmss.Claim, c.lodestar_leanvm_proof_claims_len(self));
        c.lodestar_leanvm_proof_claims(self, out.ptr);
        return out;
    }
};

pub const Inputs = struct {
    /// Earlier aggregates, at most `max_recursions`. Borrowed.
    children: []const *const Proof = &.{},
    /// Signed claims, in any order.
    signed: []const xmss.Signed = &.{},
    /// Null publishes every claim of the children and of `signed`. Otherwise exactly these
    /// claims are published, strictly sorted and each backed by a child or by `signed`.
    declare: ?[]const xmss.Claim = null,
};

/// Proves the claims it publishes. `log_inv_rate` is in `min_log_inv_rate..=max_log_inv_rate`:
/// higher is a smaller proof and a slower prover.
///
/// Every signature is verified first: one that does not verify fails with
/// `error.InvalidSignature`. The children are not: an invalid one fails, with
/// `error.InvalidChild` or `error.Prove`, and never yields a proof of a false claim. leanVM runs
/// one call at a time: a second waits for the first.
pub fn aggregate(inputs: Inputs, log_inv_rate: u32) Error!*Proof {
    if (!available) return error.Unavailable;
    const declare = inputs.declare orelse &.{};
    var proof: *Proof = undefined;
    try check(c.lodestar_leanvm_aggregate(
        inputs.children.ptr,
        inputs.children.len,
        inputs.signed.ptr,
        inputs.signed.len,
        declare.ptr,
        declare.len,
        inputs.declare != null,
        log_inv_rate,
        &proof,
    ));
    return proof;
}

test {
    _ = @import("allocator.zig");
    _ = @import("root_test.zig");
}
