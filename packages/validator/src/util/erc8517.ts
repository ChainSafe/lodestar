import {createHmac} from "node:crypto";

/**
 * The seeds of a validator's or builder's post-quantum keys, from the seed of a mnemonic:
 * https://github.com/ethereum/ERCs/blob/c431c06599b67dc7cd8385339b930fef0dfad507/ERCS/erc-8517.md
 *
 * The account seed is the key at `m/5326/3600/<chain_id>/<role>/<account>` of a tree of hardened
 * HMAC-SHA512 children. The seed of the leanXMSS key and the seed of the VRF tree are both expanded
 * from it.
 */

const MASTER_KEY_DOMAIN = "Ethereum PQ seed";
const PQ_PURPOSE = 5326;
const COIN_TYPE = 3600;
const HARDENED_OFFSET = 2 ** 31;
const XMSS_SEED_INFO = "leanXMSS key";
const VRF_SEED_INFO = "VRF key";
const MIN_SEED_SIZE = 16;
const MAX_SEED_SIZE = 64;
const KEY_SIZE = 32;

export enum Erc8517Role {
  validator = 0,
  builder = 1,
}

type ExtendedKey = {key: Uint8Array; chainCode: Uint8Array};

function toExtendedKey(hmac: Uint8Array): ExtendedKey {
  return {key: hmac.subarray(0, KEY_SIZE), chainCode: hmac.subarray(KEY_SIZE)};
}

function deriveChild({key, chainCode}: ExtendedKey, index: number): ExtendedKey {
  if (!Number.isInteger(index) || index < 0 || index >= HARDENED_OFFSET) {
    throw Error(`ERC-8517 index ${index} is not in [0, 2^31)`);
  }
  const data = Buffer.alloc(1 + KEY_SIZE + 4);
  data.set(key, 1);
  data.writeUInt32BE(index + HARDENED_OFFSET, 1 + KEY_SIZE);
  return toExtendedKey(createHmac("sha512", chainCode).update(data).digest());
}

/**
 * The account seed of account `account` of `role` on the network of `chainId`, its
 * `DEPOSIT_CHAIN_ID`. `seed` is the BIP-39 seed of the mnemonic.
 *
 * Throws on a seed, chain ID, role or account the ERC has refused: none is reduced into range.
 */
export function deriveAccountSeed(seed: Uint8Array, chainId: number, role: Erc8517Role, account: number): Uint8Array {
  if (seed.length < MIN_SEED_SIZE || seed.length > MAX_SEED_SIZE) {
    throw Error(`ERC-8517 seed of ${seed.length} bytes is not of ${MIN_SEED_SIZE} to ${MAX_SEED_SIZE} bytes`);
  }
  if (!Number.isInteger(chainId) || chainId < 1 || chainId >= HARDENED_OFFSET) {
    throw Error(`ERC-8517 chain ID ${chainId} is not in [1, 2^31)`);
  }
  if (role !== Erc8517Role.validator && role !== Erc8517Role.builder) {
    throw Error(`ERC-8517 role ${role} is not supported`);
  }

  let node = toExtendedKey(createHmac("sha512", MASTER_KEY_DOMAIN).update(seed).digest());
  for (const index of [PQ_PURPOSE, COIN_TYPE, chainId, role, account]) {
    node = deriveChild(node, index);
  }
  return node.key;
}

// The expand step of HKDF with SHA-256, for an output of one block
function hkdfExpand(accountSeed: Uint8Array, info: string): Uint8Array {
  if (accountSeed.length !== KEY_SIZE) {
    throw Error(`ERC-8517 account seed of ${accountSeed.length} bytes is not of ${KEY_SIZE} bytes`);
  }
  return createHmac("sha256", accountSeed).update(info).update(Uint8Array.of(1)).digest();
}

export function deriveXmssSeed(accountSeed: Uint8Array): Uint8Array {
  return hkdfExpand(accountSeed, XMSS_SEED_INFO);
}

/** A builder has no VRF tree, so no use for this seed */
export function deriveVrfSeed(accountSeed: Uint8Array): Uint8Array {
  return hkdfExpand(accountSeed, VRF_SEED_INFO);
}
