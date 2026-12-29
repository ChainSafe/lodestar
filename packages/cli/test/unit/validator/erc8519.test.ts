import {describe, expect, it} from "vitest";
import {XMSS_PUBKEY_SIZE} from "@lodestar/params";
import {toHex} from "@lodestar/utils";
import {decryptErc8519Keystore, parseErc8519Keystore} from "../../../src/cmds/validator/signers/erc8519.js";

// ERC-8519 test vectors (commit c3874cb5) as sigp/lighthouse pq-fast crypto/eth2_keystore/tests/pq.rs has them. The
// checksum does not cover the public key, which is replaced by one of the size of a leanXMSS public key.
const PASSWORD = "𝔱𝔢𝔰𝔱𝔭𝔞𝔰𝔰𝔴𝔬𝔯𝔡🔑";
const ACCOUNT_SEED = "0x78897286a417216b2c8fed7023496767bff03e25ce194c3c8123ab1a93feaed1";
const PUBKEY = "ab".repeat(XMSS_PUBKEY_SIZE);

function keystoreJson(kdf: Record<string, unknown>, checksum: string, cipherMessage: string, pubkey = PUBKEY): string {
  return JSON.stringify({
    crypto: {
      kdf,
      checksum: {function: "sha256", params: {}, message: checksum},
      cipher: {function: "aes-256-ctr", params: {iv: "264daa3f303d7259501c93d997d84fe6"}, message: cipherMessage},
    },
    scheme: "leanxmss",
    pubkey,
    path: "m/5326/3600/1/0/0",
    uuid: "3e1f7a92-6c4d-4b8e-b5a1-9d2c0f6e7b34",
    version: 5,
  });
}

const salt = "d4e56740f876aef8c010b86a40d5f56745a118d0906a34e69aec8c0db1cb8fa3";
const scryptVector = keystoreJson(
  {function: "scrypt", params: {dklen: 64, n: 262144, p: 1, r: 8, salt}, message: ""},
  "beacf7fc11c7cc9d51031d749e111ba5fcbd0d7afc7e4bac9d071b4deb3a1003",
  "418939abcc4966a0a8e8a9963704429ba647c66579fe594b08964fa5dbce5fb2"
);
const pbkdf2Vector = keystoreJson(
  {function: "pbkdf2", params: {dklen: 64, c: 262144, prf: "hmac-sha256", salt}, message: ""},
  "a205b2c54f55e442302f1b9757abdb17e218c19ec0c507c15bcaea08022c0168",
  "8e4864769eed6c16d233a8f0a3ae8b273d0369f9acc79a562d171ab1b132e1b8"
);

describe("validator / signers / ERC-8519 keystores", () => {
  it.each([
    ["scrypt", scryptVector],
    ["pbkdf2", pbkdf2Vector],
  ])("decrypts the %s test vector", async (_, json) => {
    const {keystore, xmssPubkey} = parseErc8519Keystore(json);
    expect(toHex(xmssPubkey)).toBe(`0x${PUBKEY}`);
    expect(toHex(await decryptErc8519Keystore(keystore, PASSWORD))).toBe(ACCOUNT_SEED);
    // NFKD maps the Fraktur letters to ASCII
    expect(toHex(await decryptErc8519Keystore(keystore, "testpassword🔑"))).toBe(ACCOUNT_SEED);
  });

  it("refuses a wrong password", async () => {
    const {keystore} = parseErc8519Keystore(pbkdf2Vector);
    await expect(decryptErc8519Keystore(keystore, "wrong password")).rejects.toThrow("Invalid keystore password");
  });

  it("refuses a public key of another size", () => {
    expect(() => parseErc8519Keystore(pbkdf2Vector.replace(PUBKEY, "ab".repeat(32)))).toThrow("is not of");
  });
});
