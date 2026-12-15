import {type PubkeyCache} from "@lodestar/native/pubkeys";
import {xmssVerify, xmssVerifyBatch} from "@lodestar/native/xmss";
import {XMSS_DEPOSIT_PREFIX_LENGTH, XMSS_MESSAGE_SIZE} from "@lodestar/params";
import {IndexedSignatureSet} from "@lodestar/state-transition";
import {Root, ValidatorIndex} from "@lodestar/types";

/** [New in PQ:EIP8530] The message leanXMSS signs: the signing root followed by zero bytes */
export function xmssMessage(signingRoot: Root): Uint8Array {
  const message = new Uint8Array(XMSS_MESSAGE_SIZE);
  message.set(signingRoot);
  return message;
}

/** The leanXMSS public key of a validator, kept by the pubkey cache in its deposit form behind a zero prefix */
export function getXmssPubkey(pubkeyCache: PubkeyCache, index: ValidatorIndex): Uint8Array | null {
  const pubkey = pubkeyCache.getPubkeyBytes(index);
  return pubkey ? pubkey.subarray(XMSS_DEPOSIT_PREFIX_LENGTH) : null;
}

export function verifyXmssSignatureSet(pubkeyCache: PubkeyCache, set: IndexedSignatureSet): boolean {
  const pubkey = getXmssPubkey(pubkeyCache, set.index);
  return pubkey !== null && xmssVerify(pubkey, xmssMessage(set.signingRoot), set.signature);
}

export async function verifyXmssSignatureSets(pubkeyCache: PubkeyCache, sets: IndexedSignatureSet[]): Promise<boolean> {
  const xmssSets = [];
  for (const set of sets) {
    const pubkey = getXmssPubkey(pubkeyCache, set.index);
    if (pubkey === null) return false;
    xmssSets.push({publicKey: pubkey, message: xmssMessage(set.signingRoot), signature: set.signature});
  }
  return xmssVerifyBatch(xmssSets);
}
