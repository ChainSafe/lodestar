import fs from "node:fs";
import path from "node:path";
import {mnemonicToSeedSync} from "ethereum-cryptography/bip39/index.js";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {getKeystoresStr} from "@lodestar/test-utils";
import {toHex} from "@lodestar/utils";
import {Erc8517Role, SignerType, deriveAccountSeed} from "@lodestar/validator";
import type {IValidatorCliArgs} from "../../../src/cmds/validator/options.js";
import {
  getMnemonicXmssKeys,
  getSeedsFileXmssKeys,
  getSignersFromArgs,
} from "../../../src/cmds/validator/signers/index.js";
import type {GlobalArgs} from "../../../src/options/index.js";
import {unlockFilepath} from "../../../src/util/lockfile.js";
import {cachedSeckeysHex} from "../../utils/cachedKeys.js";
import {getMockedLogger} from "../../utils/loggerMock.js";
import {testFilesDir} from "../../utils.js";

// The default mnemonic of ethereum-package
const MNEMONIC =
  "giant issue aisle success illegal bike spike question tent bar rely arctic volcano long crawl hungry vocal artwork sniff fantasy very lucky have athlete";

describe("getMnemonicXmssKeys", () => {
  const fromMnemonic = MNEMONIC;
  const network = "pq-devnet";
  const chainId = 3151908;

  // The check values of the pq-devnet-2 notes of ethPandaOps: the seeds, and as its name the last
  // 16 bytes of the leanXMSS public key go-leanxmss gives each account
  // https://notes.ethereum.org/@ethpandaops/pq-devnet-2
  it("derives the ERC-8517 validator accounts of a mnemonic on the network's chain ID", () => {
    const keys = getMnemonicXmssKeys({fromMnemonic, mnemonicIndexes: [0, 1, 1]} as IValidatorCliArgs, network, chainId);
    expect(
      keys.map(({seeds, name}) => ({xmssSeed: toHex(seeds.xmssSeed), vrfSeed: toHex(seeds.vrfSeed), name}))
    ).toEqual([
      {
        xmssSeed: "0xb4d657dc50d99079133fae51fcc31fad26ec6b0c015fa5935996a3cebe3f92ce",
        vrfSeed: "0x8f08bcd86f555c7254b14cb2f9b35afaea02a09eb79e7c60b59d11ec9f5ca9fa",
        name: "0x2a57718cb03a1a437072a22087d08da1",
      },
      {
        xmssSeed: "0xb6903608efa51df64db66792d6000d31fc2d5b95e1f7ed53a8dc203bc1838cb1",
        vrfSeed: "0x7982f43ebd688c15a05996ac701abbf8968821a2753ec5d66f30b68971d2292d",
        name: "0xdc549e671386e6854f6d8ca73e912ba4",
      },
    ]);

    const [onOtherNetwork] = getMnemonicXmssKeys({fromMnemonic, mnemonicIndexes: [0]} as IValidatorCliArgs, network, 1);
    expect(toHex(onOtherNetwork.seeds.xmssSeed)).not.toBe(toHex(keys[0].seeds.xmssSeed));
  });

  it("refuses a mnemonic it cannot derive the accounts of", () => {
    const keysOf =
      (args: Partial<IValidatorCliArgs>, ofNetwork = network) =>
      () =>
        getMnemonicXmssKeys(args as IValidatorCliArgs, ofNetwork, chainId);

    expect(keysOf({fromMnemonic, mnemonicIndexes: [0]}, "mainnet")).toThrow("must only be used in testnets");
    expect(keysOf({fromMnemonic})).toThrow("Must specify mnemonicIndexes");
    expect(keysOf({fromMnemonic: `${fromMnemonic} giant`, mnemonicIndexes: [0]})).toThrow("not a valid mnemonic");
    expect(keysOf({fromMnemonic, mnemonicIndexes: [2 ** 31]})).toThrow("is not in [0, 2^31)");
  });
});

describe("getSeedsFileXmssKeys", () => {
  const network = "pq-devnet";
  const chainId = 3151908;
  const pqSeedsFile = path.join(testFilesDir, "pq-seeds.txt");
  // Account 0 of the mnemonic, from the pq-devnet-2 notes of ethPandaOps
  const accountSeed0 = "0x55fbb215782cdb01ef92bcbdea7b437a5515b505513175c63c89155c75204f8e";
  const accountSeed1 = toHex(deriveAccountSeed(mnemonicToSeedSync(MNEMONIC), chainId, Erc8517Role.validator, 1));

  const keysOf = (content: string, ofNetwork = network) => {
    fs.writeFileSync(pqSeedsFile, content);
    return getSeedsFileXmssKeys({pqSeedsFile} as IValidatorCliArgs, ofNetwork);
  };
  const names = (keys: {name: string}[]) => keys.map(({name}) => name);

  const mnemonicKeys = getMnemonicXmssKeys(
    {fromMnemonic: MNEMONIC, mnemonicIndexes: [0, 1]} as IValidatorCliArgs,
    network,
    chainId
  );

  it("reads the lines eth2-val-tools pq-seeds prints, and account seeds in hex", () => {
    const pqSeedsLine = JSON.stringify({
      path: `m/5326/3600/${chainId}/0/0`,
      account_seed: accountSeed0,
      xmss_seed: "0xb4d657dc50d99079133fae51fcc31fad26ec6b0c015fa5935996a3cebe3f92ce",
      vrf_seed: "0x8f08bcd86f555c7254b14cb2f9b35afaea02a09eb79e7c60b59d11ec9f5ca9fa",
    });
    const keys = keysOf(`${pqSeedsLine}\n\n${accountSeed1.slice(2)}\r\n${accountSeed0}\n`);
    expect(names(keys)).toEqual(["0x2a57718cb03a1a437072a22087d08da1", "0xdc549e671386e6854f6d8ca73e912ba4"]);
    expect(keys).toEqual(mnemonicKeys);
  });

  it("reads the JSON list eth2-val-tools pq-seeds prints", () => {
    const keys = keysOf(JSON.stringify([{account_seed: accountSeed0}, {account_seed: accountSeed1}], null, 2));
    expect(keys).toEqual(mnemonicKeys);
  });

  it("refuses a file it cannot read the account seeds of", () => {
    expect(() => keysOf(`${accountSeed0}\n${accountSeed1.slice(0, 40)}`)).toThrow("entry 1 has no account seed");
    expect(() => keysOf(JSON.stringify({xmss_seed: accountSeed0}))).toThrow("entry 0 has no account seed");
    expect(() => keysOf(accountSeed0, "mainnet")).toThrow("must only be used in testnets");
  });
});

describe("getSignersFromArgs / ERC-8519 keystores", () => {
  const network = "pq-devnet";
  const signal = new AbortController().signal;
  const dataDir = path.join(testFilesDir, "erc8519-keystores-test");
  const keystoresDir = path.join(dataDir, "keys");
  const secretsDir = path.join(dataDir, "secrets");
  const args = {
    dataDir,
    keystoresDir,
    secretsDir,
    disableKeystoresThreadPool: true,
  } as IValidatorCliArgs & GlobalArgs;
  const xmssOpts = {treesDir: path.join(testFilesDir, "erc8519-keystores-trees"), listXmssPublicKeys: async () => []};

  // The PBKDF2 test case of ERC-8519, laid out as `eth2-val-tools pq-keys` writes a keystore
  // https://github.com/ethereum/ERCs/blob/c3874cb53668850bddb0409aa4e27bfcfa0670e9/ERCS/erc-8519.md#pbkdf2-test-vector
  const password = "𝔱𝔢𝔰𝔱𝔭𝔞𝔰𝔰𝔴𝔬𝔯𝔡🔑";
  const publicKey = "0x9023e9124c4c6a0af5f47af8c4d042dcb93c2341654d727c3d8ec48199d05b04";
  const keystore = {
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
    pubkey: publicKey.slice(2),
    path: "m/5326/3600/1/0/0",
    uuid: "3e1f7a92-6c4d-4b8e-b5a1-9d2c0f6e7b34",
    version: 5,
  };

  const keystorePaths: string[] = [];
  function writeKeystore(name: string, keystoreStr: string, keystorePassword: string): void {
    const keystorePath = path.join(keystoresDir, name, "voting-keystore.json");
    fs.mkdirSync(path.dirname(keystorePath), {recursive: true});
    fs.mkdirSync(secretsDir, {recursive: true});
    fs.writeFileSync(keystorePath, keystoreStr);
    fs.writeFileSync(path.join(secretsDir, name), keystorePassword);
    keystorePaths.push(keystorePath);
  }

  beforeEach(() => {
    fs.rmSync(dataDir, {recursive: true, force: true});
  });

  afterEach(() => {
    for (const keystorePath of keystorePaths.splice(0)) unlockFilepath(keystorePath);
  });

  it("loads the leanXMSS key of an ERC-8519 keystore, and a BLS keystore beside it as before", async () => {
    const blsPassword = "AAAAAAAA0000000000";
    const [blsKeystoreStr] = await getKeystoresStr(blsPassword, cachedSeckeysHex.slice(0, 1));
    writeKeystore(`0x${JSON.parse(blsKeystoreStr).pubkey}`, blsKeystoreStr, blsPassword);
    writeKeystore(publicKey, JSON.stringify(keystore), password);

    const signers = await getSignersFromArgs(args, network, {logger: getMockedLogger(), signal, xmssOpts});

    expect(signers.map(({type}) => type)).toEqual([SignerType.Local, SignerType.Xmss]);
    const [local, xmss] = signers;
    if (local.type !== SignerType.Local || xmss.type !== SignerType.Xmss) throw Error("unexpected signer types");
    expect(toHex(local.secretKey.toBytes())).toBe(cachedSeckeysHex[0]);
    expect(toHex(xmss.signer.publicKey)).toBe(publicKey);
    // The trees of the VRF are built behind the signers: wait for them
    await xmss.signer.getVrfRoot(1);
    for (const keystorePath of keystorePaths) {
      expect(fs.existsSync(`${keystorePath}.lock`), `no lock of ${keystorePath}`).toBe(true);
    }
  }, 120_000);

  it("refuses an ERC-8519 keystore of another public key than its account seed gives", async () => {
    const otherPublicKey = `0x00${publicKey.slice(4)}`;
    writeKeystore(otherPublicKey, JSON.stringify({...keystore, pubkey: otherPublicKey.slice(2)}), password);

    await expect(getSignersFromArgs(args, network, {logger: getMockedLogger(), signal, xmssOpts})).rejects.toThrow(
      `Keystore of leanXMSS public key ${otherPublicKey} holds the account seed of ${publicKey}`
    );
  }, 120_000);

  it("refuses an ERC-8519 keystore with a wrong password", async () => {
    writeKeystore(publicKey, JSON.stringify(keystore), "testpassword");

    await expect(getSignersFromArgs(args, network, {logger: getMockedLogger(), signal, xmssOpts})).rejects.toThrow(
      "voting-keystore.json: ERC-8519 keystore password is wrong"
    );
    expect(fs.existsSync(`${keystorePaths[0]}.lock`)).toBe(false);
  });

  it("refuses an ERC-8519 keystore on a network that does not start at the pq fork", async () => {
    writeKeystore(publicKey, JSON.stringify(keystore), password);

    await expect(getSignersFromArgs(args, network, {logger: getMockedLogger(), signal})).rejects.toThrow(
      "Error importing keystore"
    );
  });
});
