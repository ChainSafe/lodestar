import {createDecipheriv, createHash, pbkdf2, scrypt, timingSafeEqual} from "node:crypto";
import {promisify} from "node:util";
import {PQ_ROLE} from "@lodestar/native/xmss";
import {VRF_VALUE_SIZE, XMSS_PUBKEY_SIZE} from "@lodestar/params";
import {fromHex} from "@lodestar/utils";
import {XmssKeyRange} from "@lodestar/validator";

// https://github.com/ethereum/ERCs/blob/6604c3ba/ERCS/erc-8519.md
const VERSION = 5;
const SCHEME = "leanxmss";
const DECRYPTION_KEY_SIZE = 64;
const ACCOUNT_SEED_SIZE = 32;
const IV_SIZE = 16;
/** Log lifetime of a tree that is not pruned, the default of a keystore without one */
const FULL_LOG_LIFETIME = 32;
/** `m/5326/3600/<chain_id>/<role>/<account>/<generation>` of ERC-8517 */
const ACCOUNT_PATH_REGEX = /^m\/5326\/3600\/(\d+)\/(\d+)\/(\d+)\/(\d+)$/;
const HARDENED_OFFSET = 2 ** 31;
// scrypt takes 128 * n * r bytes, 256 MiB for the parameters of the ERC
const SCRYPT_MAX_MEMORY = 512 * 1024 * 1024;

type Module = {function: string; params: Record<string, unknown>; message: string};
type Crypto = {kdf: Module; checksum: Module; cipher: Module};

/** The keystore of a validator. Its checksum covers all fields but `account`. */
export type Erc8519Keystore = {
  crypto: Crypto;
  chainId: number;
  xmssPubkey: Uint8Array;
  vrfRoot: Uint8Array;
  xmssLogLifetime: number;
  vrfLogLifetime: number;
  /** The ERC-8517 account, undefined if the keystore does not name the path of its seed */
  account?: number;
};

export function parseErc8519Keystore(json: string): Erc8519Keystore {
  const keystore = JSON.parse(json) as Record<string, unknown>;
  if (keystore.version !== VERSION) {
    throw Error(`Keystore version ${keystore.version} is not ${VERSION}`);
  }
  if (keystore.scheme !== SCHEME) {
    throw Error(`Keystore scheme ${keystore.scheme} is not ${SCHEME}`);
  }
  const {chain_id: chainId, role} = keystore;
  if (!isIntegerInRange(chainId, 1, HARDENED_OFFSET - 1)) {
    throw Error(`Invalid keystore chain_id ${chainId}`);
  }
  if (role !== PQ_ROLE.validator) {
    throw Error(`Keystore role ${role} is not ${PQ_ROLE.validator}, the role of a validator`);
  }
  return {
    crypto: keystore.crypto as Crypto,
    chainId,
    xmssPubkey: parsePublicValue(keystore, "pubkey", XMSS_PUBKEY_SIZE),
    vrfRoot: parsePublicValue(keystore, "vrf_root", VRF_VALUE_SIZE),
    xmssLogLifetime: parseLogLifetime(keystore, "xmss_log_lifetime"),
    vrfLogLifetime: parseLogLifetime(keystore, "vrf_log_lifetime"),
    account: parseAccount(keystore.path, chainId),
  };
}

/** The ERC-8517 account seed of `keystore` */
export async function decryptErc8519Keystore(keystore: Erc8519Keystore, password: string): Promise<Uint8Array> {
  const {kdf, checksum, cipher} = keystore.crypto;
  if (checksum.function !== "sha256") {
    throw Error(`Unsupported checksum function ${checksum.function}`);
  }
  if (cipher.function !== "aes-256-ctr") {
    throw Error(`Unsupported cipher function ${cipher.function}`);
  }
  const iv = fromHex(String(cipher.params.iv));
  if (iv.length !== IV_SIZE) {
    throw Error(`Cipher iv of ${iv.length} bytes is not of ${IV_SIZE} bytes`);
  }
  const cipherMessage = fromHex(cipher.message);

  const key = await deriveDecryptionKey(kdf, encodePassword(password));
  const half = DECRYPTION_KEY_SIZE / 2;
  const context = Buffer.alloc(16);
  context.writeUInt32BE(keystore.chainId, 0);
  context.writeUInt32BE(PQ_ROLE.validator, 4);
  context.writeUInt32BE(keystore.xmssLogLifetime, 8);
  context.writeUInt32BE(keystore.vrfLogLifetime, 12);
  const expected = createHash("sha256")
    .update(key.subarray(half))
    .update(iv)
    .update(cipherMessage)
    .update(keystore.xmssPubkey)
    .update(keystore.vrfRoot)
    .update(context)
    .digest();
  const actual = fromHex(checksum.message);
  if (actual.length !== expected.length || !timingSafeEqual(expected, actual)) {
    throw Error("Wrong password or modified keystore");
  }

  const decipher = createDecipheriv("aes-256-ctr", key.subarray(0, half), iv);
  const accountSeed = Buffer.concat([decipher.update(cipherMessage), decipher.final()]);
  if (accountSeed.length !== ACCOUNT_SEED_SIZE) {
    throw Error(`Keystore secret of ${accountSeed.length} bytes is not of ${ACCOUNT_SEED_SIZE} bytes`);
  }
  return accountSeed;
}

/** The leaves or slots of a tree with `logLifetime` */
export function logLifetimeToRange(logLifetime: number): XmssKeyRange {
  return {first: 0, last: 2 ** logLifetime - 1};
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function parsePublicValue(keystore: Record<string, unknown>, field: string, size: number): Uint8Array {
  const value = keystore[field];
  if (typeof value !== "string" || value.length !== 2 * size || !/^[0-9a-f]*$/.test(value)) {
    throw Error(`Keystore ${field} is not ${size} bytes of lowercase hex without 0x prefix`);
  }
  return fromHex(value);
}

function parseLogLifetime(keystore: Record<string, unknown>, field: string): number {
  const value = field in keystore ? keystore[field] : FULL_LOG_LIFETIME;
  if (!isIntegerInRange(value, 0, FULL_LOG_LIFETIME)) {
    throw Error(`Keystore ${field} ${value} is not an integer from 0 to ${FULL_LOG_LIFETIME}`);
  }
  return value;
}

function parseAccount(path: unknown, chainId: number): number | undefined {
  if (path === "") {
    return undefined;
  }
  const [pathChainId, role, account, generation] = (ACCOUNT_PATH_REGEX.exec(String(path)) ?? []).slice(1).map(Number);
  if (
    pathChainId !== chainId ||
    role !== PQ_ROLE.validator ||
    !isIntegerInRange(account, 0, HARDENED_OFFSET - 1) ||
    !isIntegerInRange(generation, 0, HARDENED_OFFSET - 1)
  ) {
    throw Error(`Keystore path ${path} is not m/5326/3600/${chainId}/${PQ_ROLE.validator}/<account>/<generation>`);
  }
  return account;
}

async function deriveDecryptionKey(kdf: Module, password: Buffer): Promise<Buffer> {
  const {dklen, salt} = kdf.params;
  if (dklen !== DECRYPTION_KEY_SIZE) {
    throw Error(`KDF dklen ${dklen} is not ${DECRYPTION_KEY_SIZE}`);
  }
  const saltBytes = fromHex(String(salt));
  switch (kdf.function) {
    case "scrypt": {
      const {n, r, p} = kdf.params;
      if (typeof n !== "number" || typeof r !== "number" || typeof p !== "number") {
        throw Error("Invalid scrypt params");
      }
      return new Promise((resolve, reject) =>
        scrypt(password, saltBytes, DECRYPTION_KEY_SIZE, {N: n, r, p, maxmem: SCRYPT_MAX_MEMORY}, (err, key) =>
          err ? reject(err) : resolve(key)
        )
      );
    }
    case "pbkdf2": {
      const {c, prf} = kdf.params;
      if (prf !== "hmac-sha256" || typeof c !== "number" || c <= 0) {
        throw Error("Invalid pbkdf2 params");
      }
      return promisify(pbkdf2)(password, saltBytes, c, DECRYPTION_KEY_SIZE, "sha256");
    }
    default:
      throw Error(`Unsupported KDF function ${kdf.function}`);
  }
}

/** EIP-2335 password encoding: NFKD, then without the C0, Delete and C1 control codes */
function encodePassword(password: string): Buffer {
  const chars = Array.from(password.normalize("NFKD")).filter((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code > 0x1f && (code < 0x7f || code > 0x9f);
  });
  return Buffer.from(chars.join(""), "utf8");
}
