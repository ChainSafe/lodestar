import * as leanvm from "@lodestar/native/leanvm";
import {XMSS_MESSAGE_SIZE, XMSS_PUBKEY_SIZE, XMSS_SIGNATURE_SIZE} from "@lodestar/params";

/**
 * The aggregation of leanXMSS signatures into leanVM proofs, from `@lodestar/native/leanvm`. Single signatures and
 * keys are `@lodestar/native/xmss`'s.
 */

export type {LeanvmAllocatorStats, XmssAggregate} from "@lodestar/native/leanvm";
export {aggregateXmssSignatures, verifyXmssAggregate} from "@lodestar/native/leanvm";

/** A packed claim: the public key, then the message it signed (the signing root padded with zero bytes) */
export const XMSS_CLAIM_SIZE = XMSS_PUBKEY_SIZE + XMSS_MESSAGE_SIZE;
/** A packed signed claim: the public key, the message, then the signature */
export const XMSS_SIGNED_SIZE = XMSS_CLAIM_SIZE + XMSS_SIGNATURE_SIZE;
/** The most children one `aggregateXmssSignatures` call takes */
export const XMSS_AGGREGATE_MAX_CHILDREN = leanvm.XMSS_AGGREGATE_MAX_CHILDREN;

/** Loads leanVM and compiles its aggregation program ahead of the first proof */
export async function setupXmssAggregation(): Promise<void> {
  if (!leanvm.LEANVM_AVAILABLE) {
    throw Error("leanVM is not available in this build or on this CPU");
  }
  // The claims built here must be those leanVM reads
  if (leanvm.XMSS_CLAIM_SIZE !== XMSS_CLAIM_SIZE || leanvm.XMSS_SIGNED_SIZE !== XMSS_SIGNED_SIZE) {
    throw Error(
      `leanVM claims of ${leanvm.XMSS_CLAIM_SIZE} and signed claims of ${leanvm.XMSS_SIGNED_SIZE} bytes, expected ${XMSS_CLAIM_SIZE} and ${XMSS_SIGNED_SIZE}`
    );
  }
  await leanvm.setupXmssAggregation();
}

/** What the allocator behind leanVM holds */
export function leanvmAllocatorStats(): leanvm.LeanvmAllocatorStats {
  return leanvm.leanvmAllocatorStats();
}
