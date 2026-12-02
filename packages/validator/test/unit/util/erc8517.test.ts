import {describe, expect, it} from "vitest";
import {fromHex, toHex} from "@lodestar/utils";
import {Erc8517Role, deriveAccountSeed, deriveVrfSeed, deriveXmssSeed} from "../../../src/util/erc8517.js";

// The seed of the mnemonic "abandon abandon ... about" with the passphrase "TREZOR"
const MNEMONIC_SEED =
  "0xc55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04";
const RAW_SEED = "0x3141592653589793238462643383279502884197169399375105820974944592";

describe("ERC-8517 seed derivation", () => {
  // https://github.com/ethereum/ERCs/blob/c431c06599b67dc7cd8385339b930fef0dfad507/ERCS/erc-8517.md#test-cases
  const testCases: {
    name: string;
    seed: string;
    chainId: number;
    role: Erc8517Role;
    account: number;
    accountSeed: string;
    xmssSeed: string;
    vrfSeed: string | null;
  }[] = [
    {
      name: "0: mainnet, validator, account 0",
      seed: MNEMONIC_SEED,
      chainId: 1,
      role: Erc8517Role.validator,
      account: 0,
      accountSeed: "0x78897286a417216b2c8fed7023496767bff03e25ce194c3c8123ab1a93feaed1",
      xmssSeed: "0xaa81fb7ad2abaadad451a643181480e0c96b3edbfd71a09aea5fe5032072227e",
      vrfSeed: "0xe5048c4e07939596458c5b78ce63143c8ba44d228254ab5d8e8325349d740b42",
    },
    {
      name: "1: mainnet, validator, account 1",
      seed: MNEMONIC_SEED,
      chainId: 1,
      role: Erc8517Role.validator,
      account: 1,
      accountSeed: "0x6f2f82f43e691d722ec3b2c3c6acd4e27e171089c32147e5b9287d18be9c34c1",
      xmssSeed: "0x635f163bd9e56ed4bfd6728a222848d9b165dc239f14addaa92f0831549555bb",
      vrfSeed: "0x8d3511f06d95a8e1a6ec04693bb5ad23c6315981472872529f70ef95795f528b",
    },
    {
      name: "2: mainnet, builder, account 0",
      seed: MNEMONIC_SEED,
      chainId: 1,
      role: Erc8517Role.builder,
      account: 0,
      accountSeed: "0xc7e588290de2bacb01c12a2fdab2e5cb7d92d3eaa0ca7dd4964cc5dadc0004c6",
      xmssSeed: "0x00d635c0a0c0ff0790158dde24c629ccfdf0e91ee5d3d871fc902a470b68c203",
      vrfSeed: null,
    },
    {
      name: "3: Hoodi, validator, account 0",
      seed: MNEMONIC_SEED,
      chainId: 560048,
      role: Erc8517Role.validator,
      account: 0,
      accountSeed: "0x0c605f1757ec93579bd21b36fc405485831805b12c83f7192a6d8e2e2288f029",
      xmssSeed: "0x0e3230b57757ab5f11b934431ddf1e487ef36d66bbd334b00aec0e70f95345ea",
      vrfSeed: "0x170aed89e7a5927d5d51f4879f26c35f20fc09fdc4d921bae4e9decd336b8e53",
    },
    {
      name: "4: largest chain ID, validator, largest account",
      seed: RAW_SEED,
      chainId: 2147483647,
      role: Erc8517Role.validator,
      account: 2147483647,
      accountSeed: "0x467efb6bfc0ee03abf8895395464b3b44600de04dd19d1454ca105ddccc3d0c6",
      xmssSeed: "0x3379ba16de185155bdb07f291453a6bd7892c2ec2bd18ee4133d849a38b29ca6",
      vrfSeed: "0x44c79c2244df1d8e6b4b30393e223681ed1e6f60c8d74640a63dcd7841b49ca6",
    },
  ];

  it.each(testCases)("test case $name", ({seed, chainId, role, account, accountSeed, xmssSeed, vrfSeed}) => {
    const derived = deriveAccountSeed(fromHex(seed), chainId, role, account);
    expect(toHex(derived)).toBe(accountSeed);
    expect(toHex(deriveXmssSeed(derived))).toBe(xmssSeed);
    if (vrfSeed !== null) expect(toHex(deriveVrfSeed(derived))).toBe(vrfSeed);
  });

  it("refuses what the ERC has out of range", () => {
    const seed = fromHex(RAW_SEED);
    const derive = (overrides: {seed?: Uint8Array; chainId?: number; role?: number; account?: number}) => () =>
      deriveAccountSeed(overrides.seed ?? seed, overrides.chainId ?? 1, overrides.role ?? 0, overrides.account ?? 0);

    expect(derive({seed: new Uint8Array(15)})).toThrow("seed of 15 bytes");
    expect(derive({seed: new Uint8Array(65)})).toThrow("seed of 65 bytes");
    expect(derive({seed: new Uint8Array(16)})).not.toThrow();
    for (const chainId of [0, -1, 2 ** 31, 1.5]) {
      expect(derive({chainId}), `chain ID ${chainId} taken`).toThrow("chain ID");
    }
    expect(derive({role: 2})).toThrow("role 2 is not supported");
    for (const account of [-1, 2 ** 31, 0.5]) {
      expect(derive({account}), `account ${account} taken`).toThrow("is not in [0, 2^31)");
    }
    expect(() => deriveXmssSeed(new Uint8Array(31))).toThrow("account seed of 31 bytes");
  });
});
