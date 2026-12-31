import fs from "node:fs";
import path from "node:path";
import {mnemonicToSeedSync, validateMnemonic} from "ethereum-cryptography/bip39/index.js";
import {wordlist} from "ethereum-cryptography/bip39/wordlists/english.js";
import {ChainForkConfig} from "@lodestar/config";
import {VRF_INTEROP_FIRST_SLOT, VRF_INTEROP_LAST_SLOT, vrfInteropSeed} from "@lodestar/native/vrf";
import {
  PQ_ROLE,
  XMSS_INTEROP_FIRST_LEAF,
  XMSS_INTEROP_LAST_LEAF,
  pqAccountSeed,
  pqVrfSeed,
  pqXmssSeed,
  xmssInteropSeed,
} from "@lodestar/native/xmss";
import {Logger, toHex} from "@lodestar/utils";
import {
  LodestarValidatorDatabaseController,
  Signer,
  SignerType,
  XmssKeyFiles,
  XmssKeyRange,
  XmssKeyRanges,
  XmssKeySource,
  XmssLeafError,
  XmssLeafErrorCode,
  XmssLeafStore,
  buildXmssSigners,
  openPqKeyFile,
  prepareXmssLeafRecords,
} from "@lodestar/validator";
import {YargsError} from "../../../util/index.js";
import {IValidatorCliArgs} from "../options.js";
import {decryptErc8519Keystore, parseErc8519Keystore} from "./erc8519.js";

/** scrypt of the ERC-8519 parameters takes 256 MiB */
const MAX_CONCURRENT_KEYSTORE_DECRYPTIONS = 4;

export function isXmssKeySourceSet(args: IValidatorCliArgs): boolean {
  return (
    args["pq.mnemonicFile"] !== undefined ||
    args["pq.keystoresDir"] !== undefined ||
    args["pq.insecureInteropKeys"] === true
  );
}

/** Parses `first:last`, both included, the format of the genesis tool */
export function parseXmssKeyRange(value: string, flag: string): XmssKeyRange {
  const match = /^\s*(\d+)\s*:\s*(\d+)\s*$/.exec(value);
  const first = match ? Number(match[1]) : NaN;
  const last = match ? Number(match[2]) : NaN;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last < first || last >= 2 ** 32) {
    throw new YargsError(`Invalid --${flag} ${value}, expected first:last`);
  }
  return {first, last};
}

/**
 * The XMSS signers of a network with an Izar fork: the ERC-8517 accounts of a mnemonic, ERC-8519 keystores, or
 * INSECURE interop keys derived from the local BLS keys in `blsSigners`
 */
export async function getXmssSignersFromArgs(
  args: IValidatorCliArgs,
  config: ChainForkConfig,
  blsSigners: Signer[],
  {db, logger, signal}: {db: LodestarValidatorDatabaseController; logger: Logger; signal: AbortSignal}
): Promise<Signer[]> {
  if (config.IZAR_FORK_EPOCH === Infinity) {
    throw new YargsError("XMSS keys need a network with an Izar fork");
  }

  const mnemonicFile = args["pq.mnemonicFile"];
  const keystoresDir = args["pq.keystoresDir"];
  const interop = args["pq.insecureInteropKeys"] === true;
  if ([mnemonicFile !== undefined, keystoresDir !== undefined, interop].filter(Boolean).length > 1) {
    throw new YargsError("Set only one of --pq.mnemonicFile, --pq.keystoresDir and --pq.insecureInteropKeys");
  }

  const xmssCacheUrl = args["pq.xmssCacheUrl"];
  const vrfStateUrl = args["pq.vrfStateUrl"];
  if (xmssCacheUrl !== undefined && keystoresDir === undefined) {
    throw new YargsError(
      "--pq.xmssCacheUrl requires --pq.keystoresDir, whose public keys the XMSS keys are checked against"
    );
  }
  if (vrfStateUrl !== undefined && interop) {
    throw new YargsError("--pq.vrfStateUrl is not for --pq.insecureInteropKeys");
  }

  if (interop) {
    logger.warn(
      "Deriving INSECURE interop XMSS keys and VRF trees from the BLS keys of the validators, only for interop testing"
    );
    const sources = blsSigners.map((signer, i): XmssKeySource => {
      if (signer.type !== SignerType.Local) {
        throw new YargsError("--pq.insecureInteropKeys requires local BLS keys");
      }
      const blsSecretKey = signer.secretKey.toBytes();
      return {name: `local key ${i}`, xmssSeed: xmssInteropSeed(blsSecretKey), vrfSeed: vrfInteropSeed(blsSecretKey)};
    });
    const interopRanges: XmssKeyRanges = {
      xmssLeaves: {first: XMSS_INTEROP_FIRST_LEAF, last: XMSS_INTEROP_LAST_LEAF},
      vrfSlots: {first: VRF_INTEROP_FIRST_SLOT, last: VRF_INTEROP_LAST_SLOT},
    };
    return buildXmssSigners(sources, interopRanges, {db, logger, signal});
  }

  const xmssLeaves = args["pq.xmssLeaves"];
  const vrfSlots = args["pq.vrfSlots"];
  if (xmssLeaves === undefined || vrfSlots === undefined) {
    throw new YargsError("XMSS keys require --pq.xmssLeaves and --pq.vrfSlots of the network");
  }
  const ranges: XmssKeyRanges = {
    xmssLeaves: parseXmssKeyRange(xmssLeaves, "pq.xmssLeaves"),
    vrfSlots: parseXmssKeyRange(vrfSlots, "pq.vrfSlots"),
  };
  // leanVM builds XMSS keys over the leaves 0..2^b-1 only
  if (ranges.xmssLeaves.first !== 0 || !Number.isInteger(Math.log2(ranges.xmssLeaves.last + 1))) {
    throw new YargsError(`Invalid --pq.xmssLeaves ${xmssLeaves}, expected 0:2^b-1`);
  }
  const sources =
    mnemonicFile !== undefined
      ? getMnemonicSources(mnemonicFile, args["pq.accounts"], config.DEPOSIT_CHAIN_ID)
      : await getKeystoreSources(keystoresDir ?? "", args["pq.secretsDir"], config.DEPOSIT_CHAIN_ID);
  const files: XmssKeyFiles = {
    xmssCache: xmssCacheUrl !== undefined ? openPqKeyFile(xmssCacheUrl) : undefined,
    vrfState: vrfStateUrl !== undefined ? openPqKeyFile(vrfStateUrl) : undefined,
  };
  try {
    return await buildXmssSigners(sources, ranges, {db, logger, signal, files});
  } finally {
    await Promise.all([files.xmssCache?.close(), files.vrfState?.close()]);
  }
}

function getMnemonicSources(mnemonicFile: string, accounts: number[] | undefined, chainId: number): XmssKeySource[] {
  if (accounts === undefined || accounts.length === 0) {
    throw new YargsError("--pq.mnemonicFile requires --pq.accounts");
  }
  const mnemonic = fs.readFileSync(mnemonicFile, "utf8").trim();
  if (!validateMnemonic(mnemonic, wordlist)) {
    throw new YargsError(`The mnemonic in ${mnemonicFile} is not valid`);
  }
  const seed = mnemonicToSeedSync(mnemonic);
  return Array.from(new Set(accounts)).map((account): XmssKeySource => {
    const accountSeed = pqAccountSeed(seed, chainId, PQ_ROLE.validator, account);
    return {name: `account ${account}`, xmssSeed: pqXmssSeed(accountSeed), vrfSeed: pqVrfSeed(accountSeed), account};
  });
}

/**
 * The ERC-8519 keystores `0x<xmss pubkey>.json` at the top level of `keystoresDir`, each with its password in
 * `0x<xmss pubkey>.txt` of `secretsDir`
 */
async function getKeystoreSources(
  keystoresDir: string,
  secretsDir: string | undefined,
  chainId: number
): Promise<XmssKeySource[]> {
  if (secretsDir === undefined) {
    throw new YargsError("--pq.keystoresDir requires --pq.secretsDir");
  }
  const files = fs
    .readdirSync(keystoresDir, {withFileTypes: true})
    .filter((entry) => entry.isFile() && !entry.name.startsWith(".") && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .sort();
  if (files.length === 0) {
    throw new YargsError(`No keystore in ${keystoresDir}`);
  }

  const accountPathPrefix = `m/5326/3600/${chainId}/${PQ_ROLE.validator}/`;
  const keystores = files.map((file) => {
    const {keystore, xmssPubkey} = parseErc8519Keystore(fs.readFileSync(path.join(keystoresDir, file), "utf8"));
    const name = toHex(xmssPubkey);
    if (file !== `${name}.json`) {
      throw new YargsError(`Keystore ${file} must be named ${name}.json`);
    }
    // An empty path is a seed not derived with ERC-8517
    const account = keystore.path.startsWith(accountPathPrefix) ? keystore.path.slice(accountPathPrefix.length) : null;
    if (keystore.path !== "" && (account === null || !/^\d+$/.test(account) || Number(account) >= 2 ** 31)) {
      throw new YargsError(`Keystore ${file} has path ${keystore.path}, not ${accountPathPrefix}<account>`);
    }
    return {name, keystore, xmssPubkey, account: account === null ? undefined : Number(account)};
  });

  const sources: XmssKeySource[] = new Array(keystores.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < keystores.length) {
      const index = next++;
      const {name, keystore, xmssPubkey, account} = keystores[index];
      const password = fs.readFileSync(path.join(secretsDir, `${name}.txt`), "utf8").replace(/[\r\n]+$/, "");
      const accountSeed = await decryptErc8519Keystore(keystore, password).catch((e: Error) => {
        throw new YargsError(`Keystore ${name}.json: ${e.message}`);
      });
      sources[index] = {name, xmssSeed: pqXmssSeed(accountSeed), vrfSeed: pqVrfSeed(accountSeed), xmssPubkey, account};
    }
  };
  await Promise.all(Array.from({length: Math.min(MAX_CONCURRENT_KEYSTORE_DECRYPTIONS, keystores.length)}, worker));
  return sources;
}

/**
 * Refuses to start for XMSS keys without a leaf record: a key that lost its record would sign again at used leaves
 */
export async function prepareXmssLeafRecordsFromArgs(
  args: IValidatorCliArgs,
  signers: Signer[],
  {db, logger}: {db: LodestarValidatorDatabaseController; logger: Logger}
): Promise<void> {
  const xmssKeys = signers.flatMap((signer) => (signer.type === SignerType.LocalXmss ? [signer.xmssKey] : []));
  const minLeaf = args["pq.minLeaf"];
  if (minLeaf !== undefined) {
    if (!Number.isSafeInteger(minLeaf) || minLeaf < 1) {
      throw new YargsError(`Invalid --pq.minLeaf ${minLeaf}, expected a positive integer`);
    }
    const lastLeaf = Math.min(...xmssKeys.map((xmssKey) => xmssKey.lastLeaf()));
    if (minLeaf > lastLeaf) {
      throw new YargsError(`--pq.minLeaf ${minLeaf} is above the last leaf ${lastLeaf} of the keys`);
    }
  }
  try {
    const {initialized} = await prepareXmssLeafRecords(
      new XmssLeafStore(db),
      xmssKeys.map((xmssKey) => xmssKey.publicKey()),
      args["pq.initLeafRecords"] ?? false,
      minLeaf
    );
    if (initialized > 0) {
      logger.warn("Initialized XMSS leaf records, only safe for keys that never signed", {count: initialized});
    }
  } catch (e) {
    if (e instanceof XmssLeafError && e.type.code === XmssLeafErrorCode.NO_RECORD) {
      throw new YargsError(`${e.message}, see --pq.initLeafRecords`);
    }
    throw e;
  }
}
