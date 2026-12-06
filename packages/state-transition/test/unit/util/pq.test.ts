import {describe, expect, it} from "vitest";
import {fromHex, toHex} from "@lodestar/utils";
import {
  computeDepositPubkey,
  computeDepositVrfRoot,
  isLegacyPubkey,
  isRequestForPubkey,
  toRequestPubkey,
} from "../../../src/util/pq.js";

describe("deposit public keys", () => {
  it("takes the leanXMSS public key and the VRF root that a deposit names", () => {
    const xmssPubkey = new Uint8Array(32).fill(7);
    const pubkey = new Uint8Array(48);
    pubkey.set(xmssPubkey, 16);
    const signature = new Uint8Array(96).fill(9);

    expect(isLegacyPubkey(pubkey)).toBe(false);
    expect(computeDepositPubkey(pubkey)).toEqual(xmssPubkey);
    expect(computeDepositVrfRoot(pubkey, signature)).toEqual(signature.subarray(0, 32));
  });

  // Keccak-256 of the BLS public key and a domain byte, from another implementation
  it("derives the leanXMSS public key and the VRF root of a BLS public key", () => {
    const blsPubkey = fromHex(
      "0x950102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f"
    );

    expect(isLegacyPubkey(blsPubkey)).toBe(true);
    expect(toHex(computeDepositPubkey(blsPubkey))).toBe(
      "0xc12d9cc1ab4a19df79d85b05f8f5caf9f22b5bd3ccd0b44589430e94f2283f36"
    );
    expect(toHex(computeDepositVrfRoot(blsPubkey, new Uint8Array(96).fill(9)))).toBe(
      "0xd77f30c800f849d86f186fbfdba4f80c67dd4f4cdbe73147bd531f2cbe25db8c"
    );
  });
});

describe("request public keys", () => {
  const xmssPubkey = new Uint8Array(32).fill(0xaa);
  const blsPubkey = new Uint8Array(48).fill(0xaa);

  it("matches a leanXMSS public key named after the zero prefix", () => {
    expect(isRequestForPubkey(toRequestPubkey(xmssPubkey), xmssPubkey)).toBe(true);
    expect(isRequestForPubkey(toRequestPubkey(new Uint8Array(32).fill(0xbb)), xmssPubkey)).toBe(false);
  });

  it("matches a BLS public key named in full", () => {
    expect(isRequestForPubkey(blsPubkey, blsPubkey)).toBe(true);
  });

  // A legacy request names a BLS key, even when its last 32 bytes equal a leanXMSS key
  it("never matches a leanXMSS public key from a legacy request", () => {
    expect(isRequestForPubkey(blsPubkey, xmssPubkey)).toBe(false);
  });
});
