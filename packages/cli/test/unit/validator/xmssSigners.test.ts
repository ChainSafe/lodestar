import {describe, expect, it} from "vitest";
import {toHex} from "@lodestar/utils";
import type {IValidatorCliArgs} from "../../../src/cmds/validator/options.js";
import {getMnemonicXmssKeys} from "../../../src/cmds/validator/signers/index.js";

describe("getMnemonicXmssKeys", () => {
  // The default mnemonic of ethereum-package
  const fromMnemonic =
    "giant issue aisle success illegal bike spike question tent bar rely arctic volcano long crawl hungry vocal artwork sniff fantasy very lucky have athlete";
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
