import {describe, expect, it} from "vitest";
import {type PubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName} from "@lodestar/params";
import {getValidatorPubkeyAtFork, isXmssPubkeyNotLoaded} from "../../../src/chain/xmss.js";

describe("chain / xmss", () => {
  const blsPubkey = new Uint8Array(48).fill(0xaa);
  const xmssPubkey = new Uint8Array(40).fill(0xbb);
  // Validator 0 crossed the fork and keeps its BLS key, validator 1 was deposited after it
  const pubkeyCache = {
    getPubkeyBytesOrThrow: (index: number) => {
      if (index !== 0) throw Error(`pubkeyCache: index ${index} not found`);
      return blsPubkey;
    },
    getXmssPubkey: (index: number) => (index <= 1 ? xmssPubkey : undefined),
  } as Partial<PubkeyCache> as PubkeyCache;

  it("names a validator by its BLS key before Izar and by its padded XMSS key from Izar", () => {
    expect(getValidatorPubkeyAtFork(pubkeyCache, ForkName.heze, 0)).toBe(blsPubkey);
    const padded = new Uint8Array([...new Uint8Array(8), ...xmssPubkey]);
    expect(getValidatorPubkeyAtFork(pubkeyCache, ForkName.izar, 0)).toEqual(padded);
    expect(getValidatorPubkeyAtFork(pubkeyCache, ForkName.izar, 1)).toEqual(padded);
    expect(() => getValidatorPubkeyAtFork(pubkeyCache, ForkName.izar, 2)).toThrow("no XMSS key of index 2");
  });

  it("does not take a validator without a key that can sign for one whose key is not loaded", () => {
    const cache = (xmssSize: number): PubkeyCache =>
      ({size: 1, xmssSize, getXmssPubkey: () => undefined}) as Partial<PubkeyCache> as PubkeyCache;
    expect(isXmssPubkeyNotLoaded(cache(0), ForkName.izar, 0)).toBe(true);
    expect(isXmssPubkeyNotLoaded(cache(1), ForkName.izar, 0)).toBe(false);
    expect(isXmssPubkeyNotLoaded(cache(0), ForkName.heze, 0)).toBe(false);
  });
});
