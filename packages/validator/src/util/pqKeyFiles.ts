import fs from "node:fs";
import {fileURLToPath} from "node:url";
import {VRF_VALUE_SIZE} from "@lodestar/native/vrf";
import {fetch, sleep, toPrintableUrl} from "@lodestar/utils";
import {XmssKeyRange} from "./xmss.js";

/** eth-xmss-vrf's cache of an XMSS key or a VRF tree starts with the first and the last index of its range */
const CACHE_HEADER_SIZE = 8;
/** eth-xmss-vrf caches an XMSS key by the nodes of its tree at this height */
const XMSS_CACHE_HEIGHT = 10;
const XMSS_CACHE_NODE_SIZE = 20;
const FETCH_ATTEMPTS = 3;
const FETCH_TIMEOUT_MS = 60_000;

/** Bytes of a record of the XMSS key cache file of the genesis tool: eth-xmss-vrf's cache of a key over `leaves` */
export function xmssCacheRecordSize({first, last}: XmssKeyRange): number {
  return CACHE_HEADER_SIZE + XMSS_CACHE_NODE_SIZE * nodesAtHeight({first, last}, XMSS_CACHE_HEIGHT);
}

/**
 * Bytes of a record of the VRF state file of the genesis tool: the root of the tree over `slots`, then leanVRF's cache
 * of it, whose nodes are at half the height of the smallest tree with as many leaves, rounded up
 */
export function vrfStateRecordSize({first, last}: XmssKeyRange): number {
  const height = Math.ceil((last === first ? 0 : (last - first).toString(2).length) / 2);
  return VRF_VALUE_SIZE + CACHE_HEADER_SIZE + VRF_VALUE_SIZE * nodesAtHeight({first, last}, height);
}

function nodesAtHeight({first, last}: XmssKeyRange, height: number): number {
  return Math.floor(last / 2 ** height) - Math.floor(first / 2 ** height) + 1;
}

/**
 * A key file of the genesis tool (`eth2-val-tools pq-keys`): one record of a fixed size per ERC-8517 account, the
 * record of account `i` at byte `i * size`
 */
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
