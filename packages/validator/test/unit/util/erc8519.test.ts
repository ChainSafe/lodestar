import {describe, expect, it} from "vitest";
import {toHex} from "@lodestar/utils";
import {decryptErc8519Keystore, isErc8519Keystore} from "../../../src/util/erc8519.js";

// https://github.com/ethereum/ERCs/blob/c3874cb53668850bddb0409aa4e27bfcfa0670e9/ERCS/erc-8519.md#test-cases
const PASSWORD = "𝔱𝔢𝔰𝔱𝔭𝔞𝔰𝔰𝔴𝔬𝔯𝔡🔑";
const ACCOUNT_SEED = "0x78897286a417216b2c8fed7023496767bff03e25ce194c3c8123ab1a93feaed1";
const PUBLIC_KEY = "0x9023e9124c4c6a0af5f47af8c4d042dcb93c2341654d727c3d8ec48199d05b04";

const scryptKeystore = {
  crypto: {
    kdf: {
      function: "scrypt",
      params: {
        dklen: 64,
        n: 262144,
        p: 1,
        r: 8,
        salt: "d4e56740f876aef8c010b86a40d5f56745a118d0906a34e69aec8c0db1cb8fa3",
      },
      message: "",
    },
    checksum: {
      function: "sha256",
      params: {},
      message: "beacf7fc11c7cc9d51031d749e111ba5fcbd0d7afc7e4bac9d071b4deb3a1003",
    },
    cipher: {
      function: "aes-256-ctr",
      params: {iv: "264daa3f303d7259501c93d997d84fe6"},
      message: "418939abcc4966a0a8e8a9963704429ba647c66579fe594b08964fa5dbce5fb2",
    },
  },
  description: "This is a test keystore that uses scrypt to secure the secret.",
  scheme: "leanxmss",
  pubkey: "9023e9124c4c6a0af5f47af8c4d042dcb93c2341654d727c3d8ec48199d05b04",
  path: "m/5326/3600/1/0/0",
  uuid: "8c5b9f4a-2f0e-4b6d-9a3c-1e7d5f2b8a60",
  version: 5,
};

const pbkdf2Keystore = {
  crypto: {
    kdf: {
      function: "pbkdf2",
      params: {
        dklen: 64,
        c: 262144,
        prf: "hmac-sha256",
        salt: "d4e56740f876aef8c010b86a40d5f56745a118d0906a34e69aec8c0db1cb8fa3",
      },
      message: "",
    },
    checksum: {
      function: "sha256",
      params: {},
      message: "a205b2c54f55e442302f1b9757abdb17e218c19ec0c507c15bcaea08022c0168",
    },
    cipher: {
      function: "aes-256-ctr",
      params: {iv: "264daa3f303d7259501c93d997d84fe6"},
      message: "8e4864769eed6c16d233a8f0a3ae8b273d0369f9acc79a562d171ab1b132e1b8",
    },
  },
  description: "This is a test keystore that uses PBKDF2 to secure the secret.",
  scheme: "leanxmss",
  pubkey: "9023e9124c4c6a0af5f47af8c4d042dcb93c2341654d727c3d8ec48199d05b04",
  path: "m/5326/3600/1/0/0",
  uuid: "3e1f7a92-6c4d-4b8e-b5a1-9d2c0f6e7b34",
  version: 5,
};

describe("ERC-8519 keystore", () => {
  it.each([
    ["scrypt", scryptKeystore],
    ["PBKDF2", pbkdf2Keystore],
  ])("decrypts the %s test case to its account seed", async (_kdf, keystore) => {
    const account = await decryptErc8519Keystore(JSON.stringify(keystore), PASSWORD);
    expect(toHex(account.accountSeed)).toBe(ACCOUNT_SEED);
    expect(toHex(account.publicKey)).toBe(PUBLIC_KEY);
  });

  it("drops control codes from a password", async () => {
    const account = await decryptErc8519Keystore(JSON.stringify(pbkdf2Keystore), `\u0007${PASSWORD}\u007f\u0085`);
    expect(toHex(account.accountSeed)).toBe(ACCOUNT_SEED);
  });

  it("refuses a wrong password", async () => {
    await expect(decryptErc8519Keystore(JSON.stringify(pbkdf2Keystore), "testpassword")).rejects.toThrow(
      "password is wrong"
    );
  });

  it("refuses an encrypted seed that is not the one of the checksum", async () => {
    const {crypto} = pbkdf2Keystore;
    const message = `9f${crypto.cipher.message.slice(2)}`;
    const keystore = {...pbkdf2Keystore, crypto: {...crypto, cipher: {...crypto.cipher, message}}};
    await expect(decryptErc8519Keystore(JSON.stringify(keystore), PASSWORD)).rejects.toThrow("password is wrong");
  });

  it.each([
    ["version 4", {version: 4}, "Keystore version 4 is not 5"],
    ["version 6", {version: 6}, "Keystore version 6 is not 5"],
    ["no scheme", {scheme: undefined}, "scheme undefined is not supported"],
    ["another scheme", {scheme: "xmss"}, "scheme xmss is not supported"],
    ["a public key in upper case", {pubkey: pbkdf2Keystore.pubkey.toUpperCase()}, "pubkey is not lowercase hex"],
    ["a public key of 48 bytes", {pubkey: "ab".repeat(48)}, "pubkey is not of 32 bytes"],
  ])("refuses a keystore of %s", async (_name, fields, message) => {
    const keystore = {...pbkdf2Keystore, ...fields};
    await expect(decryptErc8519Keystore(JSON.stringify(keystore), PASSWORD)).rejects.toThrow(message);
  });

  it.each([
    ["an unknown KDF", {kdf: {function: "argon2id", params: pbkdf2Keystore.crypto.kdf.params}}, "KDF argon2id"],
    [
      "a derived key of 32 bytes",
      {kdf: {function: "pbkdf2", params: {...pbkdf2Keystore.crypto.kdf.params, dklen: 32}}},
      "dklen 32 is not 64",
    ],
    [
      "PBKDF2 over another hash",
      {kdf: {function: "pbkdf2", params: {...pbkdf2Keystore.crypto.kdf.params, prf: "hmac-sha512"}}},
      "PRF hmac-sha512 is not supported",
    ],
    [
      "scrypt without its cost",
      {kdf: {function: "scrypt", params: {dklen: 64, r: 8, p: 1, salt: "00"}}},
      "n is not a positive integer",
    ],
    [
      "another cipher",
      {cipher: {...pbkdf2Keystore.crypto.cipher, function: "aes-128-ctr"}},
      "cipher aes-128-ctr is not supported",
    ],
    [
      "another checksum",
      {checksum: {...pbkdf2Keystore.crypto.checksum, function: "sha512"}},
      "checksum sha512 is not supported",
    ],
    [
      "an encrypted secret of 48 bytes",
      {cipher: {...pbkdf2Keystore.crypto.cipher, message: "ab".repeat(48)}},
      "message is not of 32 bytes",
    ],
  ])("refuses a keystore with %s", async (_name, fields, message) => {
    const keystore = {...pbkdf2Keystore, crypto: {...pbkdf2Keystore.crypto, ...fields}};
    await expect(decryptErc8519Keystore(JSON.stringify(keystore), PASSWORD)).rejects.toThrow(message);
  });

  it("tells a keystore of version 5 from others", () => {
    expect(isErc8519Keystore(JSON.stringify(pbkdf2Keystore))).toBe(true);
    expect(isErc8519Keystore(JSON.stringify({...pbkdf2Keystore, version: 4}))).toBe(false);
    expect(isErc8519Keystore("[5]")).toBe(false);
    expect(isErc8519Keystore("not a keystore")).toBe(false);
  });
});
