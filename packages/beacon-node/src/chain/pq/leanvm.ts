import {XMSS_MESSAGE_SIZE, XMSS_PUBKEY_SIZE, XMSS_SIGNATURE_SIZE} from "@lodestar/params";

/**
 * The aggregation of leanXMSS signatures into leanVM proofs, as `@lodestar/native/leanvm` provides it
 * (`bindings/src/leanvm.d.ts`). The module is loaded on first use, so a node without the prover, or a
 * network without Izar, never loads it.
 */

/** A packed claim: the public key, then the message it signed (the signing root padded with zero bytes) */
export const XMSS_CLAIM_SIZE = XMSS_PUBKEY_SIZE + XMSS_MESSAGE_SIZE;
/** A packed signed claim: the public key, the message, then the signature */
export const XMSS_SIGNED_SIZE = XMSS_CLAIM_SIZE + XMSS_SIGNATURE_SIZE;
/** The most children one `aggregateXmssSignatures` call takes */
export const XMSS_AGGREGATE_MAX_CHILDREN = 16;

/**
 * A proof that each of its claims is backed by a valid leanXMSS signature. `proof` is what goes on the
 * wire, the receiver supplies the claims it expects.
 */
export interface XmssAggregate {
  proof: Uint8Array;
  /** Packed claims, strictly sorted as bytes */
  claims: Uint8Array;
}

export interface LeanvmAllocatorStats {
  liveBytes: number;
  retainedBytes: number;
  reusedBlocks: number;
  mappedBlocks: number;
  unmappedBlocks: number;
}

type LeanvmModule = {
  LEANVM_AVAILABLE: boolean;
  XMSS_CLAIM_SIZE: number;
  XMSS_SIGNED_SIZE: number;
  XMSS_AGGREGATE_MAX_CHILDREN: number;
  leanvmAllocatorStats(): LeanvmAllocatorStats;
  setupXmssAggregation(): Promise<void>;
  aggregateXmssSignatures(
    children: XmssAggregate[],
    signed: Uint8Array,
    logInvRate: number,
    declare?: Uint8Array
  ): Promise<XmssAggregate>;
  verifyXmssAggregate(proof: Uint8Array, claims: Uint8Array): Promise<boolean>;
};

// A variable, so that the type check does not need the module before the binding lands in this branch
const LEANVM_MODULE: string = "@lodestar/native/leanvm";

let leanvmPromise: Promise<LeanvmModule> | null = null;
let leanvmLoaded: LeanvmModule | null = null;

function loadLeanvm(): Promise<LeanvmModule> {
  if (leanvmPromise === null) {
    leanvmPromise = (import(LEANVM_MODULE) as Promise<LeanvmModule>).then((leanvm) => {
      if (leanvm.XMSS_CLAIM_SIZE !== XMSS_CLAIM_SIZE || leanvm.XMSS_SIGNED_SIZE !== XMSS_SIGNED_SIZE) {
        throw Error(
          `leanVM claims of ${leanvm.XMSS_CLAIM_SIZE} and signed claims of ${leanvm.XMSS_SIGNED_SIZE} bytes, expected ${XMSS_CLAIM_SIZE} and ${XMSS_SIGNED_SIZE}`
        );
      }
      if (leanvm.XMSS_AGGREGATE_MAX_CHILDREN < XMSS_AGGREGATE_MAX_CHILDREN) {
        throw Error(`leanVM merges at most ${leanvm.XMSS_AGGREGATE_MAX_CHILDREN} children`);
      }
      leanvmLoaded = leanvm;
      return leanvm;
    });
    // Let a failed load be retried
    leanvmPromise.catch(() => {
      leanvmPromise = null;
    });
  }
  return leanvmPromise;
}

/** Loads leanVM and compiles its aggregation program ahead of the first proof */
export async function setupXmssAggregation(): Promise<void> {
  const leanvm = await loadLeanvm();
  if (!leanvm.LEANVM_AVAILABLE) {
    throw Error("leanVM is not available in this build or on this CPU");
  }
  await leanvm.setupXmssAggregation();
}

/** What the allocator behind leanVM holds, null until leanVM is loaded */
export function leanvmAllocatorStats(): LeanvmAllocatorStats | null {
  return leanvmLoaded?.leanvmAllocatorStats() ?? null;
}

/** Proves that every claim of `children` and of the packed signed claims `signed` is backed by a valid signature */
export async function aggregateXmssSignatures(
  children: XmssAggregate[],
  signed: Uint8Array,
  logInvRate: number
): Promise<XmssAggregate> {
  return (await loadLeanvm()).aggregateXmssSignatures(children, signed, logInvRate);
}

/** Whether `proof` proves exactly `claims`, which must be strictly sorted */
export async function verifyXmssAggregate(proof: Uint8Array, claims: Uint8Array): Promise<boolean> {
  return (await loadLeanvm()).verifyXmssAggregate(proof, claims);
}
