import fs from "node:fs";
import {availableParallelism} from "node:os";
import {VRF_VALUE_SIZE, VrfTree} from "@lodestar/native/vrf";
import {XmssSecretKey} from "@lodestar/native/xmss";
import {Logger, toHex} from "@lodestar/utils";
import {XmssKeyCacheRepository} from "../repositories/xmssKeyCacheRepository.js";
import {SignerLocalXmss, SignerType} from "../services/validatorStore.js";
import {LodestarValidatorDatabaseController} from "../types.js";
import {PqKeyFile, decodeVrfCache, decodeXmssCache, vrfStateRecordSize, xmssCacheSize} from "./pqKeyFiles.js";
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
  /** Paths of the ERC-8519 caches of the keystore, if it has any */
  xmssCachePath?: string;
  vrfCachePath?: string;
};

/** Parameters of the network: keys of one seed over other ranges are other keys */
export type XmssKeyRanges = {xmssLeaves: XmssKeyRange; vrfSlots: XmssKeyRange};

/**
 * Files with the caches of all accounts of a network, for a source that claims a public key and has an account. A key
 * without a usable cache is built from its seed instead.
 */
export type XmssKeyFiles = {
  /** The ERC-8519 cache of the XMSS key of each account */
  xmssCache?: PqKeyFile;
  /** The `.vrf` file of the genesis tool: the root of the VRF tree of each account, then eth-xmss-vrf's cache of it */
  vrfState?: PqKeyFile;
};

/**
 * Builds the XMSS key and VRF tree of each source in parallel. An XMSS key takes seconds to minutes to generate, so it
 * is loaded from the database if a previous run cached it, else from the cache of its keystore, else from `files`.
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
  /** Kinds of caches that did not load, one warning each: all of them usually fail for the same reason */
  const failedKinds = new Set<string>();

  /** The key or tree that `load` makes of the cache that `read` finds, or null if there is no usable one */
  const loadCache = async <T>(
    kind: string,
    {name}: XmssKeySource,
    read: () => Promise<Uint8Array | null>,
    load: (cache: Uint8Array) => T
  ): Promise<T | null> => {
    try {
      const cache = await read();
      return cache === null ? null : load(cache);
    } catch (e) {
      signal?.throwIfAborted();
      logger[failedKinds.has(kind) ? "debug" : "warn"](`Unable to load from the ${kind}`, {name}, e as Error);
      failedKinds.add(kind);
      return null;
    }
  };

  const readRecord = async (
    file: PqKeyFile | undefined,
    {account}: XmssKeySource,
    size: number
  ): Promise<Uint8Array | null> => {
    if (file === undefined || account === undefined || unreadableFiles.has(file)) {
      return null;
    }
    const record = await file.read(account, size, signal).catch((e) => {
      unreadableFiles.add(file);
      throw e;
    });
    if (record === null) {
      throw Error("the file ends before its record");
    }
    return record;
  };

  const loadXmssKey = async (source: XmssKeySource): Promise<XmssSecretKey | null> => {
    const {xmssSeed, xmssPubkey, xmssCachePath} = source;
    if (xmssPubkey === undefined) {
      return null;
    }
    const load = (cache: Uint8Array): XmssSecretKey => {
      const key = XmssSecretKey.fromCache(xmssSeed, xmssPubkey, decodeXmssCache(cache, xmssLeaves));
      assertRange({first: key.firstLeaf(), last: key.lastLeaf()}, xmssLeaves);
      return key;
    };
    const key =
      (await loadCache("XMSS cache of the keystore", source, () => readOptionalFile(xmssCachePath), load)) ??
      (await loadCache(
        "XMSS cache file of the network",
        source,
        () => readRecord(files.xmssCache, source, xmssCacheSize(xmssLeaves)),
        load
      ));
    if (key !== null) {
      xmssFromFile++;
    }
    return key;
  };

  const loadVrfTree = async (source: XmssKeySource): Promise<VrfTree | null> => {
    const {vrfSeed, vrfRoot, vrfCachePath} = source;
    const load = (root: Uint8Array, cache: Uint8Array): VrfTree => {
      const tree = VrfTree.fromCache(vrfSeed, root, cache);
      assertRange({first: tree.firstSlot(), last: tree.lastSlot()}, vrfSlots);
      return tree;
    };
    const tree =
      (vrfRoot &&
        (await loadCache(
          "VRF cache of the keystore",
          source,
          () => readOptionalFile(vrfCachePath),
          (cache) => load(vrfRoot, decodeVrfCache(cache, vrfSlots))
        ))) ??
      (await loadCache(
        "VRF state file of the network",
        source,
        () => readRecord(files.vrfState, source, vrfStateRecordSize(vrfSlots)),
        (record) => load(record.subarray(0, VRF_VALUE_SIZE), record.subarray(VRF_VALUE_SIZE))
      ));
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

function assertRange(actual: XmssKeyRange, expected: XmssKeyRange): void {
  if (actual.first !== expected.first || actual.last !== expected.last) {
    throw Error(`the cache is over ${actual.first}:${actual.last}, not ${expected.first}:${expected.last}`);
  }
}

async function readOptionalFile(path: string | undefined): Promise<Uint8Array | null> {
  if (path === undefined) {
    return null;
  }
  try {
    return await fs.promises.readFile(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw e;
  }
}
