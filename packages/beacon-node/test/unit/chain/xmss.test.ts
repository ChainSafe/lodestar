import {describe, expect, it} from "vitest";
import {type PubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName} from "@lodestar/params";
import {IBeaconStateView} from "@lodestar/state-transition";
import {getValidatorPubkeyAtFork, hasValidatorPubkey, xmssPubkeyIndex} from "../../../src/chain/xmss.js";

describe("chain / xmss", () => {
  const blsPubkey = new Uint8Array(48).fill(0xaa);
  const xmssPubkey = new Uint8Array(40).fill(0xbb);
  const depositFormXmssPubkey = new Uint8Array([...new Uint8Array(8), ...xmssPubkey]);

  // A node started from an Izar state: its cache has no BLS key, the Izar state names validators 0 and 1 by their
  // leanXMSS keys
  const pubkeyCache = {
    size: 0,
    getPubkeyBytes: () => undefined,
    getPubkeyBytesOrThrow: (index: number) => {
      if (index !== 0) throw Error(`pubkeyCache: index ${index} not found`);
      return blsPubkey;
    },
  } as Partial<PubkeyCache> as PubkeyCache;
  xmssPubkeyIndex.setStateProvider(
    () =>
      ({
        forkName: ForkName.izar,
        validatorCount: 2,
        getValidator: () => ({pubkey: depositFormXmssPubkey}),
      }) as unknown as IBeaconStateView
  );

  it("names a validator by its BLS key before Izar and by its leanXMSS key in deposit form from Izar", () => {
    expect(getValidatorPubkeyAtFork(pubkeyCache, ForkName.heze, 0)).toBe(blsPubkey);
    expect(getValidatorPubkeyAtFork(pubkeyCache, ForkName.izar, 0)).toEqual(depositFormXmssPubkey);
    expect(getValidatorPubkeyAtFork(pubkeyCache, ForkName.izar, 1)).toEqual(depositFormXmssPubkey);
    expect(() => getValidatorPubkeyAtFork(pubkeyCache, ForkName.izar, 2)).toThrow(
      "No leanXMSS key of validator index 2"
    );
  });

  it("knows a validator without a BLS key by its leanXMSS key", () => {
    expect(hasValidatorPubkey(pubkeyCache, 1)).toBe(true);
    expect(hasValidatorPubkey(pubkeyCache, 2)).toBe(false);
  });
});
