import {describe, expect, it} from "vitest";
import {gossipValidation, nativeAttestationCode} from "../src/gossip-validation.js";

const SINGLE_ATTESTATION_SIZE = 240;
const FULU = 6;

describe("gossipValidation", () => {
  it("leaves every attestation to the fallback while no fork choice is attached", async () => {
    gossipValidation.detach();
    const results = await gossipValidation.validateAttestations(
      new Uint8Array(3 * SINGLE_ATTESTATION_SIZE),
      Uint8Array.from([0, 1, 2]),
      new Uint8Array(3),
      FULU,
      100,
      2
    );
    expect(Array.from(results.codes)).toEqual(Array(3).fill(nativeAttestationCode.fallback));
    expect(results.validatorIndices).toHaveLength(3);
    expect(results.dataRoot).toHaveLength(32);
  });

  it("rejects malformed batches", () => {
    expect(() =>
      gossipValidation.validateAttestations(new Uint8Array(239), Uint8Array.from([0]), new Uint8Array(1), FULU, 0, 0)
    ).toThrow();
    expect(() =>
      gossipValidation.validateAttestations(
        new Uint8Array(SINGLE_ATTESTATION_SIZE),
        Uint8Array.from([0, 1]),
        new Uint8Array(2),
        FULU,
        0,
        0
      )
    ).toThrow();
    expect(() =>
      gossipValidation.validateAttestations(
        new Uint8Array(SINGLE_ATTESTATION_SIZE),
        Uint8Array.from([64]),
        new Uint8Array(1),
        FULU,
        0,
        0
      )
    ).toThrow();
  });
});
