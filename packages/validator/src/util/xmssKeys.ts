import {availableParallelism} from "node:os";
import {VrfTree} from "@lodestar/native/vrf";
import {XmssSecretKey} from "@lodestar/native/xmss";
import {Logger, toHex} from "@lodestar/utils";
import {XmssKeyCacheRepository} from "../repositories/xmssKeyCacheRepository.js";
import {SignerLocalXmss, SignerType} from "../services/validatorStore.js";
import {LodestarValidatorDatabaseController} from "../types.js";
import {XmssKeyRange} from "./xmss.js";

export type XmssKeySource = {
  /** Names the key in logs and errors, for example "account 3" */
  name: string;
  xmssSeed: Uint8Array;
  vrfSeed: Uint8Array;
  /** The public key the key must have, if one is claimed for it */
  xmssPubkey?: Uint8Array;
};

/** Parameters of the network: keys of one seed over other ranges are other keys */
export type XmssKeyRanges = {xmssLeaves: XmssKeyRange; vrfSlots: XmssKeyRange};

/**
 * Builds the XMSS key and VRF tree of each source in parallel. An XMSS key takes seconds to generate, so it is loaded
 * from the database if a previous run cached it.
 */
export async function buildXmssSigners(
  sources: XmssKeySource[],
  {xmssLeaves, vrfSlots}: XmssKeyRanges,
  {db, logger, signal}: {db: LodestarValidatorDatabaseController; logger: Logger; signal?: AbortSignal}
): Promise<SignerLocalXmss[]> {
  const cache = new XmssKeyCacheRepository(db);
  const signers: SignerLocalXmss[] = new Array(sources.length);
  const start = Date.now();
  let cached = 0;
  let next = 0;

  const build = async ({name, xmssSeed, vrfSeed, xmssPubkey}: XmssKeySource): Promise<SignerLocalXmss> => {
    let xmssKey = await cache.get(xmssSeed, xmssLeaves);
    if (xmssKey !== null) {
      cached++;
    } else {
      xmssKey = await XmssSecretKey.generate(xmssSeed, xmssLeaves.first, xmssLeaves.last);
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
    return {type: SignerType.LocalXmss, xmssKey, vrfTree: await VrfTree.build(vrfSeed, vrfSlots.first, vrfSlots.last)};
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
    xmssLeaves: `${xmssLeaves.first}:${xmssLeaves.last}`,
    vrfSlots: `${vrfSlots.first}:${vrfSlots.last}`,
    elapsedMs: Date.now() - start,
  });
  return signers;
}
