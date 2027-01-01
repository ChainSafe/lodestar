import {describe, expect, it} from "vitest";
import {
  XMSS_MESSAGE_SIZE,
  XMSS_PUBKEY_SIZE,
  XMSS_SEED_SIZE,
  XMSS_SIGNATURE_SIZE,
  XMSS_VERIFY_MANY_MAX_SETS,
  type XmssSignatureSet,
  xmssVerify,
  xmssVerifyMany,
} from "../src/xmss.js";
import {readXmssSets} from "./fixtures/xmss.js";

const valid = readXmssSets("known_answer");
const invalid = [...readXmssSets("wrong_sum"), ...readXmssSets("wrong_root")];

describe("leanXMSS verifier", () => {
  it("exports the wire sizes and batch limit", () => {
    expect(XMSS_SEED_SIZE).toBe(32);
    expect(XMSS_PUBKEY_SIZE).toBe(40);
    expect(XMSS_MESSAGE_SIZE).toBe(40);
    expect(XMSS_SIGNATURE_SIZE).toBe(2264);
    expect(XMSS_VERIFY_MANY_MAX_SETS).toBe(128);
  });

  it("accepts the known answers and rejects invalid digests and paths", () => {
    for (const [i, set] of valid.entries()) {
      expect(xmssVerify(set.publicKey, set.message, set.signature), `known answer ${i}`).toBe(true);
    }
    for (const [i, set] of invalid.entries()) {
      expect(xmssVerify(set.publicKey, set.message, set.signature), `invalid signature ${i}`).toBe(false);
    }
  });

  it.each([0, 1, 7, 8, 9, 127, 128])("preserves the order of %i mixed sets", (count) => {
    const cases = [valid[0], invalid[0], ...valid.slice(1), ...invalid.slice(1)];
    const sets = Array.from({length: count}, (_, i) => cases[i % cases.length]);
    expect(xmssVerifyMany(sets)).toEqual(sets.map((set) => valid.includes(set)));
  });

  it("rejects oversized batches before reading any elements", () => {
    expect(() => xmssVerifyMany(new Array<XmssSignatureSet>(XMSS_VERIFY_MANY_MAX_SETS + 1))).toThrow("TooManySets");
  });

  it("uses the exact subarray of each input", () => {
    const offsetView = (value: Uint8Array): Uint8Array => {
      const bytes = new Uint8Array(value.length + 2).fill(0xff);
      bytes.set(value, 1);
      return bytes.subarray(1, -1);
    };
    const publicKey = offsetView(valid[0].publicKey);
    const message = offsetView(valid[0].message);
    const signature = offsetView(valid[0].signature);
    expect(xmssVerify(publicKey, message, signature)).toBe(true);
    expect(xmssVerifyMany([{message, publicKey, signature}])).toEqual([true]);
  });

  it.each([
    ["publicKey", "InvalidPublicKeyLength"],
    ["message", "InvalidMessageLength"],
    ["signature", "InvalidSignatureLength"],
  ] as const)("rejects short and long %s views", (field, error) => {
    for (const length of [valid[0][field].length - 1, valid[0][field].length + 1]) {
      const set = {...valid[0], [field]: new Uint8Array(length)};
      expect(() => xmssVerify(set.publicKey, set.message, set.signature), `length ${length}`).toThrow(error);
      expect(() => xmssVerifyMany([invalid[0], set]), `batch length ${length}`).toThrow(error);
    }
  });

  it("rejects malformed sets and other typed array kinds", () => {
    const {publicKey, signature} = valid[0];
    const message = new Uint8ClampedArray(XMSS_MESSAGE_SIZE);
    // @ts-expect-error The native boundary must reject a different view of the same byte length.
    expect(() => xmssVerify(publicKey, message, signature)).toThrow();
    // @ts-expect-error The same check applies to nested views.
    expect(() => xmssVerifyMany([{message, publicKey, signature}])).toThrow();
    expect(() => xmssVerifyMany(new Array<XmssSignatureSet>(1))).toThrow();
  });

  it("snapshots each set before a later getter can detach its inputs", () => {
    const signature = new Uint8Array(valid[0].signature);
    const next = {
      ...valid[1],
      get message() {
        signature.fill(0);
        structuredClone(signature, {transfer: [signature.buffer]});
        return valid[1].message;
      },
    };
    expect(xmssVerifyMany([{...valid[0], signature}, next])).toEqual([true, true]);
    expect(signature.byteLength).toBe(0);
  });
});
