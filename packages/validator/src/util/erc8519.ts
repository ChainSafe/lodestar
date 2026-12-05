import {createDecipheriv, createHash, pbkdf2, scrypt, timingSafeEqual} from "node:crypto";
import {promisify} from "node:util";

/**
 * A version 5 keystore: the ERC-8517 account seed of a leanXMSS key, encrypted under a password:
 * https://github.com/ethereum/ERCs/blob/c3874cb53668850bddb0409aa4e27bfcfa0670e9/ERCS/erc-8519.md
 *
 * scrypt or PBKDF2 stretches the password to 64 bytes. The first 32 are the AES-256-CTR key the
 * seed is encrypted under. The last 32 are hashed with the encrypted seed into the checksum, which
 * tells a wrong password before anything is decrypted.
 */

const KEYSTORE_VERSION = 5;
const SCHEME = "leanxmss";
const DERIVED_KEY_SIZE = 64;
const CIPHER_KEY_SIZE = 32;
const ACCOUNT_SEED_SIZE = 32;
const PUBLIC_KEY_SIZE = 32;
const CHECKSUM_SIZE = 32;
const IV_SIZE = 16;

const scryptAsync = promisify<
  Uint8Array,
  Uint8Array,
  number,
  {N: number; r: number; p: number; maxmem: number},
  Buffer
>(scrypt);
const pbkdf2Async = promisify(pbkdf2);

export type Erc8519Account = {
  accountSeed: Uint8Array;
  /**
   * The leanXMSS public key the keystore states. Not checked against the seed: its first half
   * takes the trees of the key to derive, so whoever builds the key has to refuse another.
   */
  publicKey: Uint8Array;
};

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getObject(parent: JsonObject, key: string): JsonObject {
  const value = parent[key];
  if (!isObject(value)) throw Error(`ERC-8519 keystore has no ${key}`);
  return value;
}

function getBytes(parent: JsonObject, key: string, size?: number): Buffer {
  const value = parent[key];
  if (typeof value !== "string" || !/^([0-9a-f]{2})*$/.test(value)) {
    throw Error(`ERC-8519 keystore ${key} is not lowercase hex`);
  }
  if (size !== undefined && value.length !== 2 * size) {
    throw Error(`ERC-8519 keystore ${key} is not of ${size} bytes`);
  }
  return Buffer.from(value, "hex");
}

function getPositiveInteger(parent: JsonObject, key: string): number {
  const value = parent[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw Error(`ERC-8519 keystore ${key} is not a positive integer`);
  }
  return value;
}

// As ERC-2335 has it: NFKD, without the C0, Delete and C1 control codes, in UTF-8
function encodePassword(password: string): Buffer {
  const characters = Array.from(password.normalize("NFKD")).filter((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code > 0x1f && (code < 0x7f || code > 0x9f);
  });
  return Buffer.from(characters.join(""), "utf8");
}

async function deriveKey(kdf: JsonObject, password: Buffer): Promise<Buffer> {
  const params = getObject(kdf, "params");
  if (params.dklen !== DERIVED_KEY_SIZE) {
    throw Error(`ERC-8519 keystore dklen ${String(params.dklen)} is not ${DERIVED_KEY_SIZE}`);
  }
  const salt = getBytes(params, "salt");

  switch (kdf.function) {
    case "scrypt": {
      const n = getPositiveInteger(params, "n");
      const r = getPositiveInteger(params, "r");
      const p = getPositiveInteger(params, "p");
      // What these parameters take, where Node's default refuses those of the ERC's own test case
      return scryptAsync(password, salt, DERIVED_KEY_SIZE, {N: n, r, p, maxmem: 128 * r * (n + p + 2)});
    }
    case "pbkdf2":
      if (params.prf !== "hmac-sha256") {
        throw Error(`ERC-8519 keystore PBKDF2 PRF ${String(params.prf)} is not supported`);
      }
      return pbkdf2Async(password, salt, getPositiveInteger(params, "c"), DERIVED_KEY_SIZE, "sha256");
    default:
      throw Error(`ERC-8519 keystore KDF ${String(kdf.function)} is not supported`);
  }
}

/** Whether `keystoreStr` is a keystore of version 5. One that is not may still be no keystore. */
export function isErc8519Keystore(keystoreStr: string): boolean {
  try {
    const keystore: unknown = JSON.parse(keystoreStr);
    return isObject(keystore) && keystore.version === KEYSTORE_VERSION;
  } catch {
    return false;
  }
}

/**
 * The account of an ERC-8519 keystore. Throws on a keystore of another version or scheme, on a
 * key derivation or cipher the ERC does not name, and on a wrong password.
 */
export async function decryptErc8519Keystore(keystoreStr: string, password: string): Promise<Erc8519Account> {
  const keystore: unknown = JSON.parse(keystoreStr);
  if (!isObject(keystore)) throw Error("ERC-8519 keystore is not a JSON object");
  if (keystore.version !== KEYSTORE_VERSION) {
    throw Error(`Keystore version ${String(keystore.version)} is not ${KEYSTORE_VERSION}, of ERC-8519`);
  }
  if (keystore.scheme !== SCHEME) {
    throw Error(`ERC-8519 keystore scheme ${String(keystore.scheme)} is not supported`);
  }
  const publicKey = getBytes(keystore, "pubkey", PUBLIC_KEY_SIZE);

  const crypto = getObject(keystore, "crypto");
  const checksum = getObject(crypto, "checksum");
  const cipher = getObject(crypto, "cipher");
  if (checksum.function !== "sha256") {
    throw Error(`ERC-8519 keystore checksum ${String(checksum.function)} is not supported`);
  }
  if (cipher.function !== "aes-256-ctr") {
    throw Error(`ERC-8519 keystore cipher ${String(cipher.function)} is not supported`);
  }
  const checksumMessage = getBytes(checksum, "message", CHECKSUM_SIZE);
  const cipherMessage = getBytes(cipher, "message", ACCOUNT_SEED_SIZE);
  const iv = getBytes(getObject(cipher, "params"), "iv", IV_SIZE);

  const derivedKey = await deriveKey(getObject(crypto, "kdf"), encodePassword(password));
  const expectedChecksum = createHash("sha256")
    .update(derivedKey.subarray(CIPHER_KEY_SIZE))
    .update(cipherMessage)
    .digest();
  if (!timingSafeEqual(expectedChecksum, checksumMessage)) {
    throw Error("ERC-8519 keystore password is wrong");
  }

  const decipher = createDecipheriv("aes-256-ctr", derivedKey.subarray(0, CIPHER_KEY_SIZE), iv);
  return {accountSeed: Buffer.concat([decipher.update(cipherMessage), decipher.final()]), publicKey};
}
