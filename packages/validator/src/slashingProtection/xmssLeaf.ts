import {DbReqOpts, encodeKey} from "@lodestar/db";
import {ssz} from "@lodestar/types";
import {LodestarError, defer, toHex} from "@lodestar/utils";
import {Bucket, getBucketNameByValue} from "../buckets.js";
import {LodestarValidatorDatabaseController} from "../types.js";

export enum XmssLeafErrorCode {
  NO_RECORD = "ERR_XMSS_LEAF_NO_RECORD",
  EXHAUSTED = "ERR_XMSS_LEAF_EXHAUSTED",
}

type XmssLeafErrorType =
  | {code: XmssLeafErrorCode.NO_RECORD; xmssPubkey: string}
  | {code: XmssLeafErrorCode.EXHAUSTED; xmssPubkey: string; lastLeaf: number};

export class XmssLeafError extends LodestarError<XmssLeafErrorType> {}

/**
 * The last leaf each XMSS key used, the spec's `XMSSLeafCounter`. A key must never sign two messages at one leaf, so
 * a leaf is persisted before its signature exists: a crash can waste a leaf but never reuse one.
 *
 * The first leaf of a key's range signs the proof of possession of its registration, so the key never signs there.
 */
/** Bucket of the leaf records of `orb-devnet-0` builds before `Bucket.xmssLastUsedLeaf` moved */
const LEGACY_XMSS_LAST_USED_LEAF_BUCKET = 26;

export class XmssLeafStore {
  private readonly bucket = Bucket.xmssLastUsedLeaf;
  private readonly dbReqOpts: DbReqOpts = {bucketId: getBucketNameByValue(this.bucket)};
  private readonly lastUsedLeafByKey = new Map<string, number>();
  private readonly pending = new Map<string, Promise<void>>();

  constructor(private readonly db: LodestarValidatorDatabaseController) {}

  async hasRecord(xmssPubkey: Uint8Array): Promise<boolean> {
    return (await this.readLastUsedLeaf(xmssPubkey)) !== null;
  }

  /** Only for a key that never signed, a key that lost its record would sign again at used leaves */
  async initialize(xmssPubkey: Uint8Array): Promise<void> {
    await this.serialize(xmssPubkey, async () => {
      if ((await this.readLastUsedLeaf(xmssPubkey)) === null) {
        await this.writeLastUsedLeaf(xmssPubkey, 0);
      }
    });
  }

  /** The key signs at `minLeaf` or later from here on, a record that is further along stays as it is */
  async skipLeavesBefore(xmssPubkey: Uint8Array, minLeaf: number): Promise<void> {
    await this.serialize(xmssPubkey, async () => {
      const lastUsedLeaf = await this.readLastUsedLeaf(xmssPubkey);
      if (lastUsedLeaf === null) {
        throw new XmssLeafError({code: XmssLeafErrorCode.NO_RECORD, xmssPubkey: toHex(xmssPubkey)});
      }
      if (lastUsedLeaf < minLeaf - 1) {
        await this.writeLastUsedLeaf(xmssPubkey, minLeaf - 1);
      }
    });
  }

  /** The spec's `get_next_xmss_leaf_index` for a key over the leaves `firstLeaf..=lastLeaf` */
  async nextLeaf(xmssPubkey: Uint8Array, firstLeaf: number, lastLeaf: number): Promise<number> {
    return this.serialize(xmssPubkey, async () => {
      const key = toHex(xmssPubkey);
      const lastUsedLeaf = this.lastUsedLeafByKey.get(key) ?? (await this.readLastUsedLeaf(xmssPubkey));
      if (lastUsedLeaf === null) {
        throw new XmssLeafError({code: XmssLeafErrorCode.NO_RECORD, xmssPubkey: key});
      }
      const leaf = Math.max(lastUsedLeaf, firstLeaf) + 1;
      if (leaf > lastLeaf) {
        throw new XmssLeafError({code: XmssLeafErrorCode.EXHAUSTED, xmssPubkey: key, lastLeaf});
      }
      await this.writeLastUsedLeaf(xmssPubkey, leaf);
      return leaf;
    });
  }

  private async serialize<T>(xmssPubkey: Uint8Array, fn: () => Promise<T>): Promise<T> {
    const key = toHex(xmssPubkey);
    const previous = this.pending.get(key);
    const {promise, resolve} = defer<void>();
    this.pending.set(key, promise);
    try {
      if (previous !== undefined) {
        await previous;
      }
      return await fn();
    } finally {
      resolve();
      if (this.pending.get(key) === promise) {
        this.pending.delete(key);
      }
    }
  }

  private async readLastUsedLeaf(xmssPubkey: Uint8Array): Promise<number | null> {
    // A record left in the legacy bucket must still count, or `--pq.initLeafRecords` would restart the key at leaf 0
    const value =
      (await this.db.get(encodeKey(this.bucket, xmssPubkey), this.dbReqOpts)) ??
      (await this.db.get(encodeKey(LEGACY_XMSS_LAST_USED_LEAF_BUCKET, xmssPubkey), this.dbReqOpts));
    return value ? ssz.UintNum64.deserialize(value) : null;
  }

  private async writeLastUsedLeaf(xmssPubkey: Uint8Array, leaf: number): Promise<void> {
    const key = toHex(xmssPubkey);
    // A failed write may still have landed, read it back before the next leaf
    this.lastUsedLeafByKey.delete(key);
    await this.db.put(encodeKey(this.bucket, xmssPubkey), ssz.UintNum64.serialize(leaf), this.dbReqOpts);
    this.lastUsedLeafByKey.set(key, leaf);
  }
}

/**
 * A key without a leaf record may have signed with a record that was lost, so it does not sign unless `initialize`
 * states that it never signed. `minLeaf` skips the leaves that the keys may have used elsewhere.
 */
export async function prepareXmssLeafRecords(
  store: XmssLeafStore,
  xmssPubkeys: Uint8Array[],
  initialize: boolean,
  minLeaf?: number
): Promise<{initialized: number}> {
  const missing: Uint8Array[] = [];
  for (const xmssPubkey of xmssPubkeys) {
    if (!(await store.hasRecord(xmssPubkey))) {
      missing.push(xmssPubkey);
    }
  }
  if (missing.length > 0 && !initialize) {
    throw new XmssLeafError(
      {code: XmssLeafErrorCode.NO_RECORD, xmssPubkey: missing.map(toHex).join(",")},
      `${missing.length} XMSS keys have no leaf record, restore their records or initialize them if they never signed`
    );
  }
  for (const xmssPubkey of missing) {
    await store.initialize(xmssPubkey);
  }
  if (minLeaf !== undefined) {
    for (const xmssPubkey of xmssPubkeys) {
      await store.skipLeavesBefore(xmssPubkey, minLeaf);
    }
  }
  return {initialized: missing.length};
}
