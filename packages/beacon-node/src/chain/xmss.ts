import {ProtoBlock} from "@lodestar/fork-choice";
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
import {
  IBeaconStateView,
  ISignatureSet,
  SignatureSetType,
  computeEpochAtSlot,
  createSingleSignatureSetFromComponents,
} from "@lodestar/state-transition";
import {BLSPubkey, Epoch, Root, ValidatorIndex} from "@lodestar/types";
import {IBeaconChain} from "./interface.js";

/** The message leanXMSS signs: the signing root followed by zero bytes */
export function xmssMessage(signingRoot: Root): Uint8Array {
  const message = new Uint8Array(XMSS_MESSAGE_SIZE);
  message.set(signingRoot);
  return message;
}

export function getXmssPubkey(pubkeyCache: PubkeyCache, index: ValidatorIndex): Uint8Array | null {
  return pubkeyCache.getXmssPubkey(index) ?? null;
}

/**
 * The 48-byte key that names validator `index` at `fork`: its BLS key, or from Izar its XMSS key behind eight zero
 * bytes. A node that crossed the fork still has the BLS keys of the validators from before it.
 */
export function getValidatorPubkeyAtFork(pubkeyCache: PubkeyCache, fork: ForkName, index: ValidatorIndex): BLSPubkey {
  if (!isForkPostIzar(fork)) {
    return pubkeyCache.getPubkeyBytesOrThrow(index);
  }
  const xmssPubkey = pubkeyCache.getXmssPubkey(index);
  if (xmssPubkey === undefined) {
    throw Error(`pubkeyCache: no XMSS key of index ${index}`);
  }
  return toDepositFormPubkey(xmssPubkey);
}

/** The 48-byte form of an XMSS key, as in deposits: the key behind eight zero bytes */
export function toDepositFormPubkey(xmssPubkey: Uint8Array): BLSPubkey {
  const pubkey = new Uint8Array(XMSS_DEPOSIT_PREFIX_LENGTH + XMSS_PUBKEY_SIZE);
  pubkey.set(xmssPubkey, XMSS_DEPOSIT_PREFIX_LENGTH);
  return pubkey;
}

/**
 * The set of a slashing checked against `state`, with the signer's key from `state`. A slashing can name an exited
 * validator, whose key can differ between branches until the Izar fork epoch is finalized, while the cache holds the
 * key of the branches where it is active
 */
export function toStateXmssSignatureSet(state: IBeaconStateView, set: ISignatureSet): ISignatureSet {
  if (set.type !== SignatureSetType.indexed || !isForkPostIzar(state.forkName)) {
    return set;
  }
  const pubkey = state.getValidator(set.index).pubkey.subarray(XMSS_DEPOSIT_PREFIX_LENGTH);
  return createSingleSignatureSetFromComponents(pubkey, set.signingRoot, set.signature);
}

/**
 * Whether all branches agree on the XMSS key of each validator. Until the Izar fork epoch is finalized, a validator can
 * have another key, or none, on the branch of a peer, whose slashings can then be invalid on the branch of the head
 */
export function isIzarForkEpochFinalized(chain: IBeaconChain): boolean {
  return chain.forkChoice.getFinalizedCheckpoint().epoch >= chain.config.IZAR_FORK_EPOCH;
}

/** Whether the cache has a key of validator `index`, BLS or, from Izar, XMSS */
export function hasValidatorPubkey(pubkeyCache: PubkeyCache, index: ValidatorIndex): boolean {
  return index < pubkeyCache.size || pubkeyCache.getXmssPubkey(index) !== undefined;
}

/**
 * Whether validator `index` signs with an XMSS key at `fork` but the cache only has its BLS key. The Izar upgrade loads
 * the XMSS keys, and a node that is behind at the fork receives Izar blocks before it runs the upgrade. The upgrade can
 * also exit a validator on one branch only, so the cache has no key of it until the node runs the upgrade of the other.
 * Once the Izar fork epoch is finalized, a validator without a key exited on all branches and cannot sign anymore
 */
export function isXmssPubkeyNotLoaded(chain: IBeaconChain, fork: ForkName, index: ValidatorIndex): boolean {
  const {pubkeyCache} = chain;
  return (
    isForkPostIzar(fork) &&
    index < pubkeyCache.size &&
    pubkeyCache.getXmssPubkey(index) === undefined &&
    !isIzarForkEpochFinalized(chain)
  );
}

/**
 * Whether a message for `epoch` that builds on or votes for `block` needs the Izar upgrade of a block that is not the
 * head. The upgrade is expensive and the sender picks the block, so the signature of the message is verified first.
 * For the head the upgrade comes first: it runs once, and it can replace a key that the upgrade of another block left
 * in the cache
 */
export function needsNonHeadIzarUpgrade(chain: IBeaconChain, epoch: Epoch, block: ProtoBlock): boolean {
  const {IZAR_FORK_EPOCH} = chain.config;
  return (
    epoch >= IZAR_FORK_EPOCH &&
    computeEpochAtSlot(block.slot) < IZAR_FORK_EPOCH &&
    block.blockRoot !== chain.forkChoice.getHead().blockRoot
  );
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
