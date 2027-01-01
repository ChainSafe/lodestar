import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {xmssPubkeyCache as cache, pubkeyCache} from "../src/pubkeys.js";
import {type XmssIndexedSignatureSet, xmssVerifyMany} from "../src/xmss.js";
import {readXmssSets} from "./fixtures/xmss.js";

const valid = readXmssSets("known_answer");
const validators = valid.slice(0, 3).map(({publicKey}) => ({pubkey: new Uint8Array(publicKey)}));

function indexed(i: number): XmssIndexedSignatureSet {
  const {message, signature} = valid[i];
  return {index: i, message, signature};
}

describe("XMSS pubkey cache", () => {
  beforeEach(() => cache.reset());
  afterEach(() => cache.reset());

  it("stores exact views and returns fresh bytes in validator order", () => {
    const bytes = Buffer.alloc(42, 0xff);
    const view = bytes.subarray(1, 41);
    view.set(valid[0].publicKey);
    cache.append(0, view);
    expect(cache.getIndex(view)).toBe(0);
    bytes.fill(0);
    cache.getOrThrow(0).fill(0);
    expect(cache.get(0)).toEqual(validators[0].pubkey);
    expect(cache.get(1)).toBeUndefined();
    expect(() => cache.getOrThrow(1)).toThrow(expect.objectContaining({code: "PubkeyIndexNotFound"}));
    expect(cache.getIndex(valid[1].publicKey)).toBeNull();
  });

  it("allows exact replay and rejects gaps, conflicts and duplicates", () => {
    const [a, b] = validators;
    cache.append(0, a.pubkey);
    cache.append(0, a.pubkey);
    expect(() => cache.append(2, b.pubkey)).toThrow("InvalidIndexToAppend");
    expect(() => cache.append(0, b.pubkey)).toThrow("ConflictingPubkey");
    expect(() => cache.append(1, a.pubkey)).toThrow("DuplicatePubkey");
    expect(cache.size).toBe(1);
    expect(cache.getIndex(b.pubkey)).toBeNull();
  });

  it("trusts the existing prefix and publishes only a complete suffix", () => {
    const [a, b, c] = validators;
    const unread = {
      get pubkey(): Uint8Array {
        throw new RangeError("read a trusted prefix");
      },
    };
    cache.syncPubkeys([a]);
    cache.syncPubkeys([unread]);
    expect(() => cache.syncPubkeys([unread, b, c, b])).toThrow("DuplicatePubkey");
    expect(() => cache.syncPubkeys([unread, b, {pubkey: new Uint8Array(48)}])).toThrow("InvalidPubkeyLength");
    expect(() => cache.syncPubkeys([unread, b, unread])).toThrow("read a trusted prefix");
    expect(cache.size).toBe(1);
    expect(cache.getIndex(b.pubkey)).toBeNull();
    cache.syncPubkeys([unread, b, c]);
    cache.syncPubkeys([a]);
    expect(cache.size).toBe(3);
    expect(cache.getOrThrow(2)).toEqual(c.pubkey);
  });

  it("copies keys before a later getter can detach their storage", () => {
    const first = validators[0].pubkey.slice();
    cache.syncPubkeys([
      {pubkey: first},
      {
        get pubkey() {
          structuredClone(first, {transfer: [first.buffer]});
          return validators[1].pubkey;
        },
      },
    ]);
    expect(cache.getOrThrow(0)).toEqual(validators[0].pubkey);
    expect(cache.getOrThrow(1)).toEqual(validators[1].pubkey);
  });

  it("checks appends made by a getter and prevents reset during a sync", () => {
    const [a, b, c] = validators;
    const reentrant = {
      get pubkey() {
        expect(() => cache.reset()).toThrow("PubkeyCacheBusy");
        expect(() => cache.syncPubkeys([b])).toThrow("PubkeyCacheBusy");
        cache.append(0, a.pubkey);
        return b.pubkey;
      },
    };
    expect(() => cache.syncPubkeys([reentrant, c])).toThrow("ConflictingPubkey");
    expect(cache.size).toBe(1);
    expect(cache.getOrThrow(0)).toEqual(a.pubkey);
  });

  it("rejects malformed indices, wrong key types, deposit prefixes and excessive allocations", () => {
    for (const index of [-1, 0.5, 2 ** 32, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => cache.get(index), `get ${index}`).toThrow();
      expect(() => cache.ensureCapacity(index), `ensureCapacity ${index}`).toThrow();
      expect(() => cache.append(index, validators[0].pubkey), `append ${index}`).toThrow();
    }
    for (const length of [0, 39, 41, 48]) {
      const key = new Uint8Array(length);
      expect(() => cache.append(0, key), `append ${length}`).toThrow("InvalidPubkeyLength");
      expect(() => cache.getIndex(key), `getIndex ${length}`).toThrow("InvalidPubkeyLength");
    }
    // @ts-expect-error Only byte views may cross the native boundary.
    expect(() => cache.syncPubkeys([{pubkey: new Uint16Array(20)}])).toThrow();
    expect(() => cache.ensureCapacity(2 ** 32 - 1)).toThrow("CapacityOverflow");
    expect(() => cache.syncPubkeys(new Array<{pubkey: Uint8Array}>(2 ** 32 - 1))).toThrow("CapacityOverflow");
    expect(cache.size).toBe(0);
  });

  it("retains capacity and keeps the BLS and XMSS registries independent", () => {
    const blsSize = pubkeyCache.size;
    cache.ensureCapacity(3000);
    const reserved = cache.capacity;
    const keys = Array.from({length: 2500}, (_, i) => {
      const pubkey = new Uint8Array(40);
      new DataView(pubkey.buffer).setUint32(36, i);
      return {pubkey};
    });
    cache.syncPubkeys(keys);
    expect(cache.getIndex(keys[2048].pubkey)).toBe(2048);
    expect(cache.getOrThrow(2499)).toEqual(keys[2499].pubkey);
    expect(pubkeyCache.size).toBe(blsSize);
    cache.reset();
    cache.ensureCapacity(1);
    expect(cache.size).toBe(0);
    expect(cache.getIndex(keys[1].pubkey)).toBeNull();
    expect(cache.capacity).toBe(reserved);
    expect(reserved).toBeGreaterThanOrEqual(3000);
  });

  it("verifies mixed and repeated indices in order, including invalid signatures", () => {
    cache.syncPubkeys(validators);
    const cases = [indexed(1), valid[0], {...indexed(1), index: 0}, indexed(0)];
    const sets = Array.from({length: 128}, (_, i) => cases[i % cases.length]);
    expect(xmssVerifyMany(sets)).toEqual(sets.map((_, i) => i % cases.length !== 2));
    expect(xmssVerifyMany(Array.from({length: 128}, () => indexed(0)))).toEqual(new Array(128).fill(true));
  });

  it("distinguishes cache misses from invalid sets and completes getters before taking a read lock", () => {
    expect(() => xmssVerifyMany([indexed(0)])).toThrow("PubkeyIndexNotFound");
    expect(() => xmssVerifyMany([indexed(0), {...indexed(1), index: 0.5}])).toThrow("InvalidUnsignedInteger");
    // @ts-expect-error Both key sources are ambiguous.
    expect(() => xmssVerifyMany([{...valid[0], index: 0}])).toThrow("InvalidKeySource");
    const {message, signature} = valid[0];
    // @ts-expect-error A key source is required.
    expect(() => xmssVerifyMany([{message, signature}])).toThrow("InvalidKeySource");
    const next = {
      ...valid[1],
      get message() {
        cache.append(0, valid[0].publicKey);
        return valid[1].message;
      },
    };
    expect(xmssVerifyMany([indexed(0), next])).toEqual([true, true]);
  });
});
