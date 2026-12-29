import {createDecipheriv, createHash, pbkdf2, scrypt, timingSafeEqual} from "node:crypto";
import {promisify} from "node:util";
import {XMSS_PUBKEY_SIZE} from "@lodestar/params";
import {fromHex} from "@lodestar/utils";

// https://github.com/ethereum/ERCs/blob/c3874cb5/ERCS/erc-8519.md
const VERSION = 5;
const SCHEME = "leanxmss";
const DECRYPTION_KEY_SIZE = 64;
const ACCOUNT_SEED_SIZE = 32;
const IV_SIZE = 16;
// scrypt takes 128 * n * r bytes, 256 MiB for the parameters of the ERC
const SCRYPT_MAX_MEMORY = 512 * 1024 * 1024;

type Module = {function: string; params: Record<string, unknown>; message: string};

export type Erc8519Keystore = {
  crypto: {kdf: Module; checksum: Module; cipher: Module};
  scheme: string;
  pubkey: string;
  path: string;
  version: number;
};

/** A keystore of ERC-8519, which encrypts an ERC-8517 account seed. Its `pubkey` is not covered by the checksum */
export function parseErc8519Keystore(json: string): {keystore: Erc8519Keystore; xmssPubkey: Uint8Array} {
  const keystore = JSON.parse(json) as Erc8519Keystore;
  if (keystore.version !== VERSION) {
    throw Error(`Keystore version ${keystore.version} is not ${VERSION}`);
  }
  if (keystore.scheme !== SCHEME) {
    throw Error(`Keystore scheme ${keystore.scheme} is not ${SCHEME}`);
  }
  if (typeof keystore.pubkey !== "string" || !/^[0-9a-f]*$/.test(keystore.pubkey)) {
    throw Error("Keystore pubkey is not hex without 0x prefix");
  }
  const xmssPubkey = fromHex(keystore.pubkey);
  if (xmssPubkey.length !== XMSS_PUBKEY_SIZE) {
    throw Error(`Keystore pubkey of ${xmssPubkey.length} bytes is not of ${XMSS_PUBKEY_SIZE} bytes`);
  }
  return {keystore, xmssPubkey};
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
  const expected = createHash("sha256").update(key.subarray(half)).update(cipherMessage).digest();
  const actual = fromHex(checksum.message);
  if (actual.length !== expected.length || !timingSafeEqual(expected, actual)) {
    throw Error("Invalid keystore password");
  }

  const decipher = createDecipheriv("aes-256-ctr", key.subarray(0, half), iv);
  const accountSeed = Buffer.concat([decipher.update(cipherMessage), decipher.final()]);
  if (accountSeed.length !== ACCOUNT_SEED_SIZE) {
    throw Error(`Keystore secret of ${accountSeed.length} bytes is not of ${ACCOUNT_SEED_SIZE} bytes`);
  }
  return accountSeed;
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
