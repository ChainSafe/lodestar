import {type PubkeyCache} from "@lodestar/native/pubkeys";
import {xmssVerify, xmssVerifyBatch} from "@lodestar/native/xmss";
import {
  ForkName,
  XMSS_DEPOSIT_PREFIX_LENGTH,
  XMSS_MESSAGE_SIZE,
  XMSS_PUBKEY_SIZE,
  XMSS_SIGNATURE_SIZE,
  isForkPostIzar,
} from "@lodestar/params";
import {IBeaconStateView, ISignatureSet, SignatureSetType, isStatePostIzar} from "@lodestar/state-transition";
import {Root, ValidatorIndex} from "@lodestar/types";
import {toHex} from "@lodestar/utils";

/** [New in PQ:EIP8530] The message leanXMSS signs: the signing root followed by zero bytes */
export function xmssMessage(signingRoot: Root): Uint8Array {
  const message = new Uint8Array(XMSS_MESSAGE_SIZE);
  message.set(signingRoot);
  return message;
}

/**
 * The leanXMSS public keys of validators from Izar. The native pubkey cache keeps them apart from the BLS keys, which
 * it keeps of every validator that had one, and does not expose them yet, so they are read from Izar states here.
 * A validator's leanXMSS key is set once, at the fork or when it joins, and never changes.
 *
 * TODO pq-devnet-5: read them from the native cache once its binding exposes them
 */
class XmssPubkeyIndex {
  private readonly pubkeys: Uint8Array[] = [];
  private readonly indexByHex = new Map<string, ValidatorIndex>();
  private getState: (() => IBeaconStateView) | null = null;

  /** Where to read the keys of validators not seen yet: the head state, or one dialed into Izar */
  setStateProvider(getState: () => IBeaconStateView): void {
    this.getState = getState;
  }

  get(index: ValidatorIndex): Uint8Array | null {
    if (index >= this.pubkeys.length) this.sync();
    return this.pubkeys[index] ?? null;
  }

  /** The index of a validator by its leanXMSS key, plain or in its 48-byte deposit form */
  getIndex(pubkey: Uint8Array): ValidatorIndex | null {
    const xmssPubkey = pubkey.length === XMSS_PUBKEY_SIZE ? pubkey : toXmssPubkey(pubkey);
    if (xmssPubkey === null) return null;
    const hex = toHex(xmssPubkey);
    if (!this.indexByHex.has(hex)) this.sync();
    return this.indexByHex.get(hex) ?? null;
  }

  private sync(): void {
    const state = this.getState?.();
    if (state !== undefined) this.syncFromState(state);
  }

  /** Learns the keys of the validators of an Izar state not seen yet */
  syncFromState(state: IBeaconStateView): void {
    if (!isStatePostIzar(state)) return;
    for (let index = this.pubkeys.length; index < state.validatorCount; index++) {
      const xmssPubkey = toXmssPubkey(state.getValidator(index).pubkey);
      if (xmssPubkey === null) return;
      this.pubkeys.push(xmssPubkey);
      this.indexByHex.set(toHex(xmssPubkey), index);
    }
  }
}

export const xmssPubkeyIndex = new XmssPubkeyIndex();

/** The leanXMSS key of a public key in its 48-byte deposit form, null for a BLS key */
function toXmssPubkey(pubkey: Uint8Array): Uint8Array | null {
  if (pubkey.length !== XMSS_DEPOSIT_PREFIX_LENGTH + XMSS_PUBKEY_SIZE) return null;
  // A compressed BLS public key starts with its compression flag set, never with zero bytes
  for (let i = 0; i < XMSS_DEPOSIT_PREFIX_LENGTH; i++) {
    if (pubkey[i] !== 0) return null;
  }
  return pubkey.subarray(XMSS_DEPOSIT_PREFIX_LENGTH);
}

/**
 * The leanXMSS public key of a validator: from the pubkey cache, which keeps it in its deposit form on a network
 * that starts at Izar, else from the Izar states of a network that forked into Izar
 */
export function getXmssPubkey(pubkeyCache: PubkeyCache, index: ValidatorIndex): Uint8Array | null {
  const pubkey = pubkeyCache.getPubkeyBytes(index);
  return (pubkey ? toXmssPubkey(pubkey) : null) ?? xmssPubkeyIndex.get(index);
}

/**
 * The 48-byte key that names validator `index` at `fork`: its BLS key, or from Izar its leanXMSS key in deposit form.
 * The pubkey cache has no BLS key of a validator that joined after the fork, nor of any validator on a node started
 * from an Izar state.
 */
export function getValidatorPubkeyAtFork(pubkeyCache: PubkeyCache, fork: ForkName, index: ValidatorIndex): Uint8Array {
  if (!isForkPostIzar(fork)) {
    return pubkeyCache.getPubkeyBytesOrThrow(index);
  }
  const xmssPubkey = getXmssPubkey(pubkeyCache, index);
  if (xmssPubkey === null) {
    throw Error(`No leanXMSS key of validator index ${index}`);
  }
  const pubkey = new Uint8Array(XMSS_DEPOSIT_PREFIX_LENGTH + XMSS_PUBKEY_SIZE);
  pubkey.set(xmssPubkey, XMSS_DEPOSIT_PREFIX_LENGTH);
  return pubkey;
}

/** Whether a validator `index` is known, by its BLS key or, from Izar, its leanXMSS key */
export function hasValidatorPubkey(pubkeyCache: PubkeyCache, index: ValidatorIndex): boolean {
  return index < pubkeyCache.size || getXmssPubkey(pubkeyCache, index) !== null;
}

/**
 * The public key of an indexed set, which names a validator, or of a single set, which carries the key, e.g. of a
 * builder. Null for other sets, an unknown validator and a key or signature of the wrong size.
 */
function getXmssSetPubkey(pubkeyCache: PubkeyCache, set: ISignatureSet): Uint8Array | null {
  if (set.signature.length !== XMSS_SIGNATURE_SIZE) {
    return null;
  }
  const pubkey =
    set.type === SignatureSetType.indexed
      ? getXmssPubkey(pubkeyCache, set.index)
      : set.type === SignatureSetType.single
        ? set.pubkey
        : null;
  return pubkey !== null && pubkey.length === XMSS_PUBKEY_SIZE ? pubkey : null;
}

export function verifyXmssSignatureSet(pubkeyCache: PubkeyCache, set: ISignatureSet): boolean {
  const pubkey = getXmssSetPubkey(pubkeyCache, set);
  return pubkey !== null && xmssVerify(pubkey, xmssMessage(set.signingRoot), set.signature);
}

export async function verifyXmssSignatureSets(pubkeyCache: PubkeyCache, sets: ISignatureSet[]): Promise<boolean> {
  const xmssSets = [];
  for (const set of sets) {
    const pubkey = getXmssSetPubkey(pubkeyCache, set);
    if (pubkey === null) return false;
    xmssSets.push({publicKey: pubkey, message: xmssMessage(set.signingRoot), signature: set.signature});
  }
  return xmssVerifyBatch(xmssSets);
}
