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
  /** The root the VRF tree must have, if one is claimed for it */
  vrfRoot?: Uint8Array;
  /** The ERC-8517 account of the seeds, if they are of one: the index of their records in `XmssKeyFiles` */
  account?: number;
};

/** Parameters of the network: keys of one seed over other ranges are other keys */
export type XmssKeyRanges = {xmssLeaves: XmssKeyRange; vrfSlots: XmssKeyRange};

/**
 * Key files of the genesis tool, which hold the work of generating the keys of its accounts: an XMSS key of a source
 * that claims a public key and a VRF tree of a source of an account are loaded from them. A key without a usable record
 * is built from its seed instead.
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

  /** Files whose reads fail, not tried again */
  const unreadableFiles = new Set<PqKeyFile>();
  /** Files with a record that did not load, one warning each */
  const failedFiles = new Set<PqKeyFile>();

  /** The key or tree that `load` makes of the record of `source`, or null if it has to be built instead */
  const loadFromFile = async <T>(
    file: PqKeyFile | undefined,
    kind: string,
    {name, account}: XmssKeySource,
    size: number,
    load: (record: Uint8Array) => T
  ): Promise<T | null> => {
    if (file === undefined || account === undefined || unreadableFiles.has(file)) {
      return null;
    }
    try {
      const record = await file.read(account, size, signal).catch((e) => {
        unreadableFiles.add(file);
        throw e;
      });
      if (record === null) {
        throw Error("the file ends before its record");
      }
      return load(record);
    } catch (e) {
      signal?.throwIfAborted();
      // The records of a file usually fail for the same reason
      logger[failedFiles.has(file) ? "debug" : "warn"](
        `Unable to load from the ${kind} file, building from the seed`,
        {name, account},
        e as Error
      );
      failedFiles.add(file);
      return null;
    }
  };

  const loadXmssKey = async (source: XmssKeySource): Promise<XmssSecretKey | null> => {
    const {xmssSeed, xmssPubkey} = source;
    if (xmssPubkey === undefined) {
      return null;
    }
    const size = xmssCacheRecordSize(xmssLeaves);
    const key = await loadFromFile(files.xmssCache, "XMSS key cache", source, size, (record) => {
      const key = XmssSecretKey.fromCache(xmssSeed, xmssPubkey, record);
      if (key.firstLeaf() !== xmssLeaves.first || key.lastLeaf() !== xmssLeaves.last) {
        throw Error(`the record is over leaves ${key.firstLeaf()}:${key.lastLeaf()}`);
      }
      return key;
    });
    if (key !== null) {
      xmssFromFile++;
    }
    return key;
  };

  const loadVrfTree = async (source: XmssKeySource): Promise<VrfTree | null> => {
    const size = vrfStateRecordSize(vrfSlots);
    const tree = await loadFromFile(files.vrfState, "VRF state", source, size, (record) => {
      const tree = VrfTree.fromCache(
        source.vrfSeed,
        record.subarray(0, VRF_VALUE_SIZE),
        record.subarray(VRF_VALUE_SIZE)
      );
      if (tree.firstSlot() !== vrfSlots.first || tree.lastSlot() !== vrfSlots.last) {
        throw Error(`the record is over slots ${tree.firstSlot()}:${tree.lastSlot()}`);
      }
      return tree;
    });
    if (tree !== null) {
      vrfFromFile++;
    }
    return tree;
  };

  const generateXmssKey = ({name, xmssSeed}: XmssKeySource): Promise<XmssSecretKey> => {
    logger.info("Generating XMSS key", {name, leaves: `${xmssLeaves.first}:${xmssLeaves.last}`});
    return XmssSecretKey.generate(xmssSeed, xmssLeaves.first, xmssLeaves.last);
  };

  const build = async (source: XmssKeySource): Promise<SignerLocalXmss> => {
    const {name, xmssSeed, xmssPubkey, vrfSeed, vrfRoot} = source;
    let xmssKey = await cache.get(xmssSeed, xmssLeaves);
    if (xmssKey !== null) {
      cached++;
    } else {
      xmssKey = (await loadXmssKey(source)) ?? (await generateXmssKey(source));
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
    const vrfTree = (await loadVrfTree(source)) ?? (await VrfTree.build(vrfSeed, vrfSlots.first, vrfSlots.last));
    if (vrfRoot !== undefined && toHex(vrfTree.root()) !== toHex(vrfRoot)) {
      throw Error(
        `${name}: the VRF tree over slots ${vrfSlots.first}:${vrfSlots.last} has root ${toHex(vrfTree.root())}, not ${toHex(vrfRoot)}`
      );
    }
    return {type: SignerType.LocalXmss, xmssKey, vrfTree};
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
