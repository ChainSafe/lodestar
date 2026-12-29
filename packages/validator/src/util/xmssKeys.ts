import {availableParallelism} from "node:os";
import {VRF_VALUE_SIZE, VrfTree} from "@lodestar/native/vrf";
import {XmssSecretKey} from "@lodestar/native/xmss";
import {Logger, toHex} from "@lodestar/utils";
import {XmssKeyCacheRepository} from "../repositories/xmssKeyCacheRepository.js";
import {SignerLocalXmss, SignerType} from "../services/validatorStore.js";
import {LodestarValidatorDatabaseController} from "../types.js";
import {PqKeyFile, vrfStateRecordSize, xmssCacheRecordSize} from "./pqKeyFiles.js";
import {XmssKeyRange} from "./xmss.js";

export type XmssKeySource = {
  /** Names the key in logs and errors, for example "account 3" */
  name: string;
  xmssSeed: Uint8Array;
  vrfSeed: Uint8Array;
  /** The public key the key must have, if one is claimed for it */
  xmssPubkey?: Uint8Array;
  /** The ERC-8517 account of the seeds, if they are of one: the index of their records in `XmssKeyFiles` */
  account?: number;
};

/** Parameters of the network: keys of one seed over other ranges are other keys */
export type XmssKeyRanges = {xmssLeaves: XmssKeyRange; vrfSlots: XmssKeyRange};

/**
 * Key files of the genesis tool, which hold the work of generating the keys of its accounts: an XMSS key of a source
 * that claims a public key and a VRF tree of a source of an account are loaded from them, and must be in them
 */
export type XmssKeyFiles = {
  /** The `.xmss` file: eth-xmss-vrf's cache of the XMSS key of each account */
  xmssCache?: PqKeyFile;
  /** The `.vrf` file: the root of the VRF tree of each account, then leanVRF's cache of it */
  vrfState?: PqKeyFile;
};

/**
 * Builds the XMSS key and VRF tree of each source in parallel. An XMSS key takes seconds to minutes to generate, so it
 * is loaded from the database if a previous run cached it, else from `files`.
 */
export async function buildXmssSigners(
  sources: XmssKeySource[],
  {xmssLeaves, vrfSlots}: XmssKeyRanges,
  {
    db,
    logger,
    signal,
    files = {},
  }: {db: LodestarValidatorDatabaseController; logger: Logger; signal?: AbortSignal; files?: XmssKeyFiles}
): Promise<SignerLocalXmss[]> {
  const cache = new XmssKeyCacheRepository(db);
  const signers: SignerLocalXmss[] = new Array(sources.length);
  const start = Date.now();
  let cached = 0;
  let xmssFromFile = 0;
  let vrfFromFile = 0;
  let next = 0;

  const readRecord = async (file: PqKeyFile, kind: string, name: string, account: number, size: number) => {
    const record = await file.read(account, size, signal);
    if (record === null) {
      throw Error(`${name}: the ${kind} file has no record of account ${account}`);
    }
    return record;
  };

  const loadXmssKey = async ({name, xmssSeed, xmssPubkey, account}: XmssKeySource): Promise<XmssSecretKey | null> => {
    if (files.xmssCache === undefined || xmssPubkey === undefined || account === undefined) {
      return null;
    }
    const record = await readRecord(files.xmssCache, "XMSS key cache", name, account, xmssCacheRecordSize(xmssLeaves));
    let key: XmssSecretKey;
    try {
      key = XmssSecretKey.fromCache(xmssSeed, xmssPubkey, record);
    } catch (e) {
      throw Error(
        `${name}: the XMSS key cache record of account ${account} is not of its key: ${(e as Error).message}`
      );
    }
    if (key.firstLeaf() !== xmssLeaves.first || key.lastLeaf() !== xmssLeaves.last) {
      throw Error(
        `${name}: the XMSS key cache record of account ${account} is over leaves ${key.firstLeaf()}:${key.lastLeaf()}`
      );
    }
    xmssFromFile++;
    return key;
  };

  const loadVrfTree = async ({name, vrfSeed, account}: XmssKeySource): Promise<VrfTree> => {
    if (files.vrfState === undefined || account === undefined) {
      return VrfTree.build(vrfSeed, vrfSlots.first, vrfSlots.last);
    }
    const record = await readRecord(files.vrfState, "VRF state", name, account, vrfStateRecordSize(vrfSlots));
    let tree: VrfTree;
    try {
      tree = VrfTree.fromCache(vrfSeed, record.subarray(0, VRF_VALUE_SIZE), record.subarray(VRF_VALUE_SIZE));
    } catch (e) {
      throw Error(`${name}: the VRF state record of account ${account} is not of its tree: ${(e as Error).message}`);
    }
    if (tree.firstSlot() !== vrfSlots.first || tree.lastSlot() !== vrfSlots.last) {
      throw Error(
        `${name}: the VRF state record of account ${account} is over slots ${tree.firstSlot()}:${tree.lastSlot()}`
      );
    }
    vrfFromFile++;
    return tree;
  };

  const build = async (source: XmssKeySource): Promise<SignerLocalXmss> => {
    const {name, xmssSeed, xmssPubkey} = source;
    let xmssKey = await cache.get(xmssSeed, xmssLeaves);
    if (xmssKey !== null) {
      cached++;
    } else {
      xmssKey =
        (await loadXmssKey(source)) ?? (await XmssSecretKey.generate(xmssSeed, xmssLeaves.first, xmssLeaves.last));
      try {
        await cache.put(xmssSeed, xmssKey);
      } catch (e) {
        logger.warn("Failed to cache XMSS key, the next start generates it again", {name}, e as Error);
      }
    }
    if (xmssPubkey !== undefined && toHex(xmssKey.publicKey()) !== toHex(xmssPubkey)) {
      throw Error(
        `${name}: the key over leaves ${xmssLeaves.first}:${xmssLeaves.last} has public key ${toHex(xmssKey.publicKey())}, not ${toHex(xmssPubkey)}`
      );
    }
    return {type: SignerType.LocalXmss, xmssKey, vrfTree: await loadVrfTree(source)};
  };

  const worker = async (): Promise<void> => {
    while (next < sources.length) {
      signal?.throwIfAborted();
      const index = next++;
      signers[index] = await build(sources[index]);
    }
  };
  await Promise.all(Array.from({length: Math.min(availableParallelism(), sources.length)}, worker));

  logger.info("Loaded XMSS keys", {
    count: signers.length,
    cached,
    xmssFromFile,
    vrfFromFile,
    xmssLeaves: `${xmssLeaves.first}:${xmssLeaves.last}`,
    vrfSlots: `${vrfSlots.first}:${vrfSlots.last}`,
    elapsedMs: Date.now() - start,
  });
  return signers;
}
