import fs from "node:fs";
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
import {GENESIS_EPOCH} from "@lodestar/params";
import {Logger} from "@lodestar/utils";
import {
  LodestarValidatorDatabaseController,
  Signer,
  SignerType,
  XmssKeyRange,
  XmssKeyRanges,
  XmssKeySource,
  XmssLeafError,
  XmssLeafErrorCode,
  XmssLeafStore,
  buildXmssSigners,
  prepareXmssLeafRecords,
} from "@lodestar/validator";
import {YargsError} from "../../../util/index.js";
import {IValidatorCliArgs} from "../options.js";

export function isXmssKeySourceSet(args: IValidatorCliArgs): boolean {
  return args["pq.mnemonicFile"] !== undefined || args["pq.insecureInteropKeys"] === true;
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
 * The XMSS signers of a network that starts at Izar: the ERC-8517 accounts of a mnemonic, or INSECURE interop keys
 * derived from the local BLS keys in `blsSigners`
 */
export async function getXmssSignersFromArgs(
  args: IValidatorCliArgs,
  config: ChainForkConfig,
  blsSigners: Signer[],
  {db, logger, signal}: {db: LodestarValidatorDatabaseController; logger: Logger; signal: AbortSignal}
): Promise<Signer[]> {
  if (config.IZAR_FORK_EPOCH !== GENESIS_EPOCH) {
    throw new YargsError("XMSS keys are only supported on networks that start at Izar");
  }

  const mnemonicFile = args["pq.mnemonicFile"];
  if (mnemonicFile !== undefined) {
    if (args["pq.insecureInteropKeys"]) {
      throw new YargsError("--pq.mnemonicFile can not be used with --pq.insecureInteropKeys");
    }
    const accounts = args["pq.accounts"];
    const xmssLeaves = args["pq.xmssLeaves"];
    const vrfSlots = args["pq.vrfSlots"];
    if (accounts === undefined || accounts.length === 0) {
      throw new YargsError("--pq.mnemonicFile requires --pq.accounts");
    }
    if (xmssLeaves === undefined || vrfSlots === undefined) {
      throw new YargsError("--pq.mnemonicFile requires --pq.xmssLeaves and --pq.vrfSlots of the network");
    }

    const mnemonic = fs.readFileSync(mnemonicFile, "utf8").trim();
    if (!validateMnemonic(mnemonic, wordlist)) {
      throw new YargsError(`The mnemonic in ${mnemonicFile} is not valid`);
    }
    const seed = mnemonicToSeedSync(mnemonic);
    const sources = Array.from(new Set(accounts)).map((account): XmssKeySource => {
      const accountSeed = pqAccountSeed(seed, config.DEPOSIT_CHAIN_ID, PQ_ROLE.validator, account);
      return {name: `account ${account}`, xmssSeed: pqXmssSeed(accountSeed), vrfSeed: pqVrfSeed(accountSeed)};
    });
    const ranges: XmssKeyRanges = {
      xmssLeaves: parseXmssKeyRange(xmssLeaves, "pq.xmssLeaves"),
      vrfSlots: parseXmssKeyRange(vrfSlots, "pq.vrfSlots"),
    };
    return buildXmssSigners(sources, ranges, {db, logger, signal});
  }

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
  const ranges: XmssKeyRanges = {
    xmssLeaves: {first: XMSS_INTEROP_FIRST_LEAF, last: XMSS_INTEROP_LAST_LEAF},
    vrfSlots: {first: VRF_INTEROP_FIRST_SLOT, last: VRF_INTEROP_LAST_SLOT},
  };
  return buildXmssSigners(sources, ranges, {db, logger, signal});
}

/**
 * Refuses to start for XMSS keys without a leaf record: a key that lost its record would sign again at used leaves
 */
export async function prepareXmssLeafRecordsFromArgs(
  args: IValidatorCliArgs,
  signers: Signer[],
  {db, logger}: {db: LodestarValidatorDatabaseController; logger: Logger}
): Promise<void> {
  const xmssPubkeys = signers.flatMap((signer) =>
    signer.type === SignerType.LocalXmss ? [signer.xmssKey.publicKey()] : []
  );
  try {
    const {initialized} = await prepareXmssLeafRecords(
      new XmssLeafStore(db),
      xmssPubkeys,
      args["pq.initLeafRecords"] ?? false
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
