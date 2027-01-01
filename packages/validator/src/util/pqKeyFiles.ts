import fs from "node:fs";
import {fileURLToPath} from "node:url";
import {VRF_VALUE_SIZE} from "@lodestar/native/vrf";
import {fetch, sleep, toHex, toPrintableUrl} from "@lodestar/utils";
import {XmssKeyRange} from "./xmss.js";

/** An ERC-8519 cache starts with its version, the level of its nodes, and the first and the last index of its range */
const ERC8519_CACHE_VERSION = 1;
const ERC8519_CACHE_HEADER_SIZE = 10;
/** The level every client shares XMSS caches at (ERC-8519), and the one eth-xmss-vrf loads */
const XMSS_CACHE_LEVEL = 13;
const XMSS_CACHE_NODE_SIZE = 20;
/** eth-xmss-vrf's own cache format has the range and the nodes of an ERC-8519 cache, without version and level */
const CACHE_HEADER_SIZE = 8;
const FETCH_ATTEMPTS = 3;
const FETCH_TIMEOUT_MS = 60_000;

/** Bytes of the ERC-8519 cache of an XMSS key over `leaves` */
export function xmssCacheSize(leaves: XmssKeyRange): number {
  return ERC8519_CACHE_HEADER_SIZE + XMSS_CACHE_NODE_SIZE * nodesAtHeight(leaves, XMSS_CACHE_LEVEL);
}

/** Bytes of the ERC-8519 cache of a VRF tree over `slots` */
export function vrfCacheSize(slots: XmssKeyRange): number {
  return ERC8519_CACHE_HEADER_SIZE + VRF_VALUE_SIZE * nodesAtHeight(slots, vrfCacheLevel(slots));
}

/**
 * Bytes of a record of the VRF state file of the genesis tool: the root of the tree over `slots`, then eth-xmss-vrf's
 * cache of it
 */
export function vrfStateRecordSize(slots: XmssKeyRange): number {
  return VRF_VALUE_SIZE + CACHE_HEADER_SIZE + VRF_VALUE_SIZE * nodesAtHeight(slots, vrfCacheLevel(slots));
}

/** The bytes eth-xmss-vrf loads an XMSS key over `leaves` from, given its ERC-8519 cache */
export function decodeXmssCache(cache: Uint8Array, leaves: XmssKeyRange): Uint8Array {
  return decodeErc8519Cache(cache, XMSS_CACHE_LEVEL, xmssCacheSize(leaves));
}

/** The bytes a VRF tree over `slots` is loaded from, given its ERC-8519 cache */
export function decodeVrfCache(cache: Uint8Array, slots: XmssKeyRange): Uint8Array {
  return decodeErc8519Cache(cache, vrfCacheLevel(slots), vrfCacheSize(slots));
}

function decodeErc8519Cache(cache: Uint8Array, level: number, size: number): Uint8Array {
  if (cache[0] !== ERC8519_CACHE_VERSION || cache[1] !== level) {
    throw Error(
      `not a version ${ERC8519_CACHE_VERSION} cache of level ${level}: starts with ${toHex(cache.subarray(0, 2))}`
    );
  }
  if (cache.length !== size) {
    throw Error(`the cache has ${cache.length} bytes, not ${size}`);
  }
  return cache.subarray(ERC8519_CACHE_HEADER_SIZE - CACHE_HEADER_SIZE);
}

/** Half the height of the smallest tree with as many leaves, rounded up: ERC-8519's default level */
function vrfCacheLevel({first, last}: XmssKeyRange): number {
  return Math.ceil((last === first ? 0 : (last - first).toString(2).length) / 2);
}

function nodesAtHeight({first, last}: XmssKeyRange, height: number): number {
  return Math.floor(last / 2 ** height) - Math.floor(first / 2 ** height) + 1;
}

/** A file with the keys of a network: one record of a fixed size per ERC-8517 account, that of account `i` at `i * size` */
export interface PqKeyFile {
  /** The record of `account`, or null if the file ends before it */
  read(account: number, size: number, signal?: AbortSignal): Promise<Uint8Array | null>;
  close(): Promise<void>;
}

/** The key file at `location`: an http(s) URL, which must serve range requests, a file URL or a path */
export function openPqKeyFile(location: string): PqKeyFile {
  if (/^https?:\/\//i.test(location)) {
    return new HttpPqKeyFile(location);
  }
  return new LocalPqKeyFile(location.startsWith("file:") ? fileURLToPath(location) : location);
}

class LocalPqKeyFile implements PqKeyFile {
  private handle: Promise<fs.promises.FileHandle> | null = null;

  constructor(private readonly path: string) {}

  async read(account: number, size: number): Promise<Uint8Array | null> {
    this.handle ??= fs.promises.open(this.path, "r");
    const record = new Uint8Array(size);
    const {bytesRead} = await (await this.handle).read(record, 0, size, account * size);
    return bytesRead === size ? record : null;
  }

  async close(): Promise<void> {
    const handle = await this.handle?.catch(() => null);
    await handle?.close();
  }
}

class HttpPqKeyFile implements PqKeyFile {
  constructor(private readonly url: string) {}

  async read(account: number, size: number, signal?: AbortSignal): Promise<Uint8Array | null> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.readRange(account * size, size, signal);
      } catch (e) {
        // Network failures and timeouts throw before and while the body is read, an answer of the server only before
        const retryable = !(e instanceof HttpStatusError) || e.status >= 500;
        if (!retryable || attempt >= FETCH_ATTEMPTS || signal?.aborted) {
          throw e;
        }
        await sleep(1000 * attempt, signal);
      }
    }
  }

  private async readRange(start: number, size: number, signal?: AbortSignal): Promise<Uint8Array | null> {
    const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const res = await fetch(this.url, {
      headers: {range: `bytes=${start}-${start + size - 1}`},
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    // Range Not Satisfiable: the file ends before the record
    if (res.status === 416) {
      await res.body?.cancel();
      return null;
    }
    // Any other answer would be the whole file
    if (res.status !== 206) {
      await res.body?.cancel();
      throw new HttpStatusError(this.url, res.status);
    }
    const record = new Uint8Array(await res.arrayBuffer());
    return record.length === size ? record : null;
  }

  async close(): Promise<void> {}
}

class HttpStatusError extends Error {
  constructor(
    url: string,
    readonly status: number
  ) {
    super(`${toPrintableUrl(url)} answered a range request with status ${status}`);
  }
}
