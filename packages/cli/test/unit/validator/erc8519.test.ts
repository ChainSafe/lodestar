import {describe, expect, it} from "vitest";
import {VrfTree} from "@lodestar/native/vrf";
import {XmssSecretKey, pqVrfSeed, pqXmssSeed} from "@lodestar/native/xmss";
import {toHex} from "@lodestar/utils";
import {
  decryptErc8519Keystore,
  logLifetimeToRange,
  parseErc8519Keystore,
} from "../../../src/cmds/validator/signers/erc8519.js";

// https://github.com/ethereum/ERCs/blob/6604c3ba/ERCS/erc-8519.md#test-cases
const PASSWORD = "𝔱𝔢𝔰𝔱𝔭𝔞𝔰𝔰𝔴𝔬𝔯𝔡🔑";
const ACCOUNT_SEED = "0xee1d40066f53bd0d20a88ab57c1280de92664310e9d761cbbdaeca74a4f423ee";

const scryptVector = {
  crypto: {
    kdf: {
      function: "scrypt",
      params: {
        dklen: 64,
        n: 262144,
        p: 1,
        r: 8,
        salt: "cf891b609508bcbb105fd9147f881d9c9e195e1bbd5817b7185be614015de811",
      },
      message: "",
    },
    checksum: {
      function: "sha256",
      params: {},
      message: "65b3997a19b966955ccbcbc6ceacb60c8cd0aaddb85d3bc9b19de0d5f4c74bbb",
    },
    cipher: {
      function: "aes-256-ctr",
      params: {iv: "757fb40f98a9654c92ac2497f32d3e46"},
      message: "1eff6e1449779c95f5d2c99d3eb9d6a9a741fdbb8b0cb5a8cec360a4ebf343e1",
    },
  },
  scheme: "leanxmss",
  chain_id: 1,
  role: 0,
  pubkey: "a0269a5e0a6e89aa7d01e5b71fa2d2b1796734a007d57ef201f937965ddd48441e9ab761923d6b4f",
  vrf_root: "52ab4f181f3a989d155dbe786814ad2be2f74e5321ce908cc2ab1c5df996f3f2dc01c333f8dffd3f",
  path: "m/5326/3600/1/0/0/0",
  uuid: "8c5b9f4a-2f0e-4b6d-9a3c-1e7d5f2b8a60",
  version: 5,
};

const pbkdf2Params = {dklen: 64, c: 262144, prf: "hmac-sha256"};
const pbkdf2Vector = {
  ...scryptVector,
  crypto: {
    kdf: {
      function: "pbkdf2",
      params: {...pbkdf2Params, salt: "794c69e6325692f74cfa6c9c5ec9c9675e5d6027a02acf6152fffc5924cec4eb"},
      message: "",
    },
    checksum: {
      function: "sha256",
      params: {},
      message: "ad26a4489b8010e3bfe4f102e2686fe16f6a4a9e3efdcbc4a26836723e8cb30f",
    },
    cipher: {
      function: "aes-256-ctr",
      params: {iv: "9e52c11a7896584fcb7adced787c1b07"},
      message: "1351dd9ec0b3b38451fb2873e62caea09e200ec01c9f2fb8243dd27c6ada90bb",
    },
  },
};

const prunedVector = {
  ...scryptVector,
  crypto: {
    kdf: {function: "pbkdf2", params: {...pbkdf2Params, salt: "12".repeat(32)}, message: ""},
    checksum: {
      function: "sha256",
      params: {},
      message: "68769b65992a311387fa0bc46feba4349910523be351662223691c6e280974b1",
    },
    cipher: {
      function: "aes-256-ctr",
      params: {iv: "13".repeat(16)},
      message: "07bd9f1d5e28ee0b3bc1ec6865b5ef2e6320361067cfdeab6e332c20cdf03ff2",
    },
  },
  chain_id: 12345,
  path: "",
  xmss_log_lifetime: 2,
  vrf_log_lifetime: 3,
  pubkey: "e286c0b665d14c236e86e5bb44eecb2d059c40fb31264802dba2ecbe51cb73385e36bc95a8d91b54",
  vrf_root: "365fafdde7525be731d78ac0bfdafb8cb593515d31a6052319eda46c5613efdb41fd9cb5c8cf4654",
};

const parse = (keystore: Record<string, unknown>) => parseErc8519Keystore(JSON.stringify(keystore));

describe("validator / signers / ERC-8519 keystores", () => {
  it.each([
    ["scrypt", scryptVector],
    ["pbkdf2", pbkdf2Vector],
  ])("decrypts the %s test vector", async (_, vector) => {
    const keystore = parse(vector);
    expect(keystore).toMatchObject({chainId: 1, account: 0, xmssLogLifetime: 32, vrfLogLifetime: 32});
    expect(toHex(await decryptErc8519Keystore(keystore, PASSWORD))).toBe(ACCOUNT_SEED);
    // NFKD maps the Fraktur letters to ASCII
    expect(toHex(await decryptErc8519Keystore(keystore, "testpassword🔑"))).toBe(ACCOUNT_SEED);
  });

  it("decrypts the pruned test vector to the seed of its keys", async () => {
    const keystore = parse(prunedVector);
    expect(keystore).toMatchObject({chainId: 12345, account: undefined, xmssLogLifetime: 2, vrfLogLifetime: 3});

    const accountSeed = await decryptErc8519Keystore(keystore, PASSWORD);
    const leaves = logLifetimeToRange(keystore.xmssLogLifetime);
    const slots = logLifetimeToRange(keystore.vrfLogLifetime);
    const xmssKey = await XmssSecretKey.generate(pqXmssSeed(accountSeed), leaves.first, leaves.last);
    const vrfTree = await VrfTree.build(pqVrfSeed(accountSeed), slots.first, slots.last);
    expect(toHex(xmssKey.publicKey())).toBe(toHex(keystore.xmssPubkey));
    expect(toHex(vrfTree.root())).toBe(toHex(keystore.vrfRoot));
  });

  it("refuses a wrong password and modified fields", async () => {
    await expect(decryptErc8519Keystore(parse(prunedVector), "wrong password")).rejects.toThrow("Wrong password");

    for (const change of [
      {chain_id: 12346},
      {pubkey: prunedVector.pubkey.replace("e2", "e3")},
      {vrf_root: prunedVector.vrf_root.replace("36", "37")},
      {xmss_log_lifetime: 3},
      {vrf_log_lifetime: undefined},
    ]) {
      const keystore = parse({...prunedVector, ...change});
      await expect(decryptErc8519Keystore(keystore, PASSWORD), JSON.stringify(change)).rejects.toThrow(
        "Wrong password or modified keystore"
      );
    }
  });

  it.each([
    [{version: 4}, "Keystore version 4 is not 5"],
    [{chain_id: undefined}, "Invalid keystore chain_id"],
    [{role: 1}, "Keystore role 1 is not 0"],
    [{pubkey: "ab".repeat(32)}, "Keystore pubkey is not 40 bytes"],
    [{vrf_root: undefined}, "Keystore vrf_root is not 40 bytes"],
    [{xmss_log_lifetime: 33}, "Keystore xmss_log_lifetime 33 is not"],
    [{vrf_log_lifetime: "32"}, "Keystore vrf_log_lifetime 32 is not"],
    [{path: "m/5326/3600/1/0/0"}, "Keystore path m/5326/3600/1/0/0 is not"],
    [{path: "m/5326/3600/2/0/0/0"}, "Keystore path m/5326/3600/2/0/0/0 is not"],
    [{path: "m/5326/3600/1/1/0/0"}, "Keystore path m/5326/3600/1/1/0/0 is not"],
  ])("refuses a keystore with %j", (change, message) => {
    expect(() => parse({...scryptVector, ...change})).toThrow(message);
  });
});
