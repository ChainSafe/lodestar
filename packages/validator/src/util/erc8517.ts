import {createHmac} from "node:crypto";

// https://github.com/ethereum/ERCs/blob/c431c06599b67dc7cd8385339b930fef0dfad507/ERCS/erc-8517.md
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
 * The account seed at `m/5326/3600/<chainId>/<role>/<account>`, every level hardened. `seed` is the BIP-39 seed of
 * the mnemonic and `chainId` the `DEPOSIT_CHAIN_ID` of the network.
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

// HKDF-Expand with SHA-256 for a single block of output
function hkdfExpand(accountSeed: Uint8Array, info: string): Uint8Array {
  if (accountSeed.length !== KEY_SIZE) {
    throw Error(`ERC-8517 account seed of ${accountSeed.length} bytes is not of ${KEY_SIZE} bytes`);
  }
  return createHmac("sha256", accountSeed).update(info).update(Uint8Array.of(1)).digest();
}

export function deriveXmssSeed(accountSeed: Uint8Array): Uint8Array {
  return hkdfExpand(accountSeed, XMSS_SEED_INFO);
}

export function deriveVrfSeed(accountSeed: Uint8Array): Uint8Array {
  return hkdfExpand(accountSeed, VRF_SEED_INFO);
}
