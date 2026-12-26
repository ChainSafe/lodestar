import {isUint8Array} from "node:util/types";
import {
  XMSS_PUBKEY_SIZE,
  XMSS_SIGNATURE_SIZE,
  XMSS_VERIFY_MANY_MAX_SETS,
  type XmssIndexedSignatureSet,
  type XmssSignatureSet,
  xmssVerifyMany,
} from "@lodestar/native/xmss";
import {type ISignatureSet, toXmssSignatureSet} from "@lodestar/state-transition";
import type {Metrics} from "../../metrics/index.js";
import {QueueError, QueueErrorCode} from "../../util/queue/index.js";

export type XmssVerifyOpts = {
  /** Dispatch ahead of queued work, without waiting for the next event loop turn. */
  priority?: boolean;
  verifyOnMainThread?: boolean;
};

export interface IXmssVerifier {
  /**
   * Return one result per set in input order. Malformed requests, missing indices and worker failures reject.
   * Indexed sets use the shared duty key. Slashings require the verifying state's explicit key.
   */
  verifyMany(sets: readonly ISignatureSet[], opts?: XmssVerifyOpts): Promise<boolean[]>;
  canAcceptWork(): boolean;
  close(): Promise<void>;
}

export type NativeSet = XmssIndexedSignatureSet | XmssSignatureSet;
export type WorkerResult = boolean[] | {error: Error; code?: string};

export function snapshotSet(input: ISignatureSet, signature: Uint8Array): NativeSet {
  const set = toXmssSignatureSet(input);
  // Copy just the byte views. Structured cloning a subarray can otherwise copy the entire block.
  if (!isUint8Array(set.signature) || set.signature.length !== XMSS_SIGNATURE_SIZE) {
    throw new RangeError("InvalidSignatureLength");
  }
  signature.set(set.signature);
  set.signature = signature;
  if (set.index !== undefined) {
    if (!Number.isInteger(set.index) || set.index < 0 || set.index > 0xffffffff) {
      throw new RangeError("InvalidUnsignedInteger");
    }
  } else {
    if (!isUint8Array(set.publicKey) || set.publicKey.length !== XMSS_PUBKEY_SIZE) {
      throw new RangeError("InvalidPublicKeyLength");
    }
    set.publicKey = new Uint8Array(set.publicKey);
  }
  return set;
}

export function verifyOnMainThread(sets: readonly ISignatureSet[], metrics: Metrics | null): boolean[] {
  const results: boolean[] = [];
  for (let start = 0; start < sets.length; start += XMSS_VERIFY_MANY_MAX_SETS) {
    const chunk = sets.slice(start, start + XMSS_VERIFY_MANY_MAX_SETS).map(toXmssSignatureSet);
    const timer = metrics?.xmss.verificationDuration.startTimer({thread: "main"});
    try {
      results.push(...xmssVerifyMany(chunk));
    } finally {
      timer?.();
    }
  }
  return results;
}

export class XmssSingleThreadVerifier implements IXmssVerifier {
  private closed = false;
  private readonly metrics: Metrics | null;

  constructor({metrics}: {metrics: Metrics | null}) {
    this.metrics = metrics;
  }

  async verifyMany(sets: readonly ISignatureSet[]): Promise<boolean[]> {
    if (this.closed) throw new QueueError({code: QueueErrorCode.QUEUE_ABORTED});
    return verifyOnMainThread(sets, this.metrics);
  }

  canAcceptWork(): boolean {
    return !this.closed;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}
