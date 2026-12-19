/**
 * The aggregation of leanXMSS signatures into leanVM proofs. The keys and signatures are those of
 * `./xmss.js`, from the same leanVM revision.
 *
 * Source: https://github.com/leanEthereum/leanVM
 */

/**
 * False where the addon was built without the leanVM library. Everything else here then throws or
 * rejects with `LeanvmUnavailable`.
 */
export declare const LEANVM_AVAILABLE: boolean;
/** leanVM's protocol version: proofs verify only between builds of the same one. 0 when unavailable. */
export declare const LEANVM_PROTOCOL_VERSION: number;

/** A packed claim: the public key (`XMSS_PUBKEY_SIZE` bytes), then the message it signed (`XMSS_MESSAGE_SIZE`). */
export declare const XMSS_CLAIM_SIZE: number;
/** A packed signed claim: the public key, the message, then the signature (`XMSS_SIGNATURE_SIZE`). */
export declare const XMSS_SIGNED_SIZE: number;
/** The most children one `aggregateXmssSignatures` call takes. */
export declare const XMSS_AGGREGATE_MAX_CHILDREN: 16;
export declare const XMSS_AGGREGATE_MIN_LOG_INV_RATE: 1;
export declare const XMSS_AGGREGATE_MAX_LOG_INV_RATE: 4;

/**
 * What the allocator behind leanVM holds. It serves the large buffers of proving from blocks it
 * keeps after they are freed, so the process stays larger than what is in use.
 */
export interface LeanvmAllocatorStats {
  /** Bytes of blocks in use. */
  liveBytes: number;
  /**
   * Bytes of freed blocks kept for reuse. They count as resident memory, but the operating system
   * may take them back when memory runs short.
   */
  retainedBytes: number;
  /** Allocations served by a kept block, since the process started. */
  reusedBlocks: number;
  /** Allocations that mapped a new block, since the process started. */
  mappedBlocks: number;
  /** Blocks returned to the operating system on free, as too much was already kept. */
  unmappedBlocks: number;
}

/** Works where `LEANVM_AVAILABLE` is false too, with nothing allocated. */
export declare function leanvmAllocatorStats(): LeanvmAllocatorStats;

/**
 * A proof that each of its claims is backed by a valid leanXMSS signature, at a leaf index it does
 * not reveal. `proof` is what goes on the wire, which carries no claims: the receiver supplies the
 * claims it expects.
 */
export interface XmssAggregate {
  proof: Uint8Array;
  /** Packed claims, strictly sorted as bytes, so they hold no duplicate. */
  claims: Uint8Array;
}

/**
 * Starts leanVM and compiles the aggregation program ahead of the first `aggregateXmssSignatures`
 * or `verifyXmssAggregate`, which otherwise pays for it.
 */
export declare function setupXmssAggregation(): Promise<void>;

/**
 * Proves that every claim of the result is backed by a valid leanXMSS signature.
 *
 * - `children`: at most `XMSS_AGGREGATE_MAX_CHILDREN` earlier aggregates.
 * - `signed`: packed signed claims, in any order.
 * - `logInvRate`: in `XMSS_AGGREGATE_MIN_LOG_INV_RATE..=XMSS_AGGREGATE_MAX_LOG_INV_RATE`. Higher
 *   is a smaller proof and a slower prover.
 * - `declare`: when omitted, the result claims everything the children and `signed` do. Otherwise
 *   it claims exactly these packed, strictly sorted claims, each covered by a child or by `signed`.
 *
 * Every signature is verified first: one that does not verify rejects with `InvalidSignature`. The
 * children are not: an invalid one rejects, with `InvalidChild` or `Prove`, and never yields a
 * proof of a false claim. Verify children first to learn which is invalid.
 *
 * Takes seconds and gigabytes, off the JS thread. Aggregations run one at a time.
 *
 * Rejects with `InvalidInput` (nothing to prove, a declared claim nothing covers, a rate out of
 * range), `InvalidSignature`, `InvalidChild` or `Prove`.
 */
export declare function aggregateXmssSignatures(
  children: XmssAggregate[],
  signed: Uint8Array,
  logInvRate: number,
  declare?: Uint8Array
): Promise<XmssAggregate>;

/**
 * Resolves with whether `proof` proves exactly `claims`, off the JS thread. No proof proves claims
 * that are not strictly sorted.
 */
export declare function verifyXmssAggregate(proof: Uint8Array, claims: Uint8Array): Promise<boolean>;
