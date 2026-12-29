import {describe, expect, it} from "vitest";
import {ForkName} from "@lodestar/params";
import {BeaconBlockBody, ssz} from "@lodestar/types";
import {setWrongVoteSignature} from "../../../../src/chain/produceBlock/adversarialInvalidBody.js";

describe("setWrongVoteSignature", () => {
  function izarBody(signaturesPerAttestation: number[][]) {
    const body = ssz.izar.BeaconBlockBody.defaultValue();
    body.attestations = signaturesPerAttestation.map((bytes) => ({
      ...ssz.izar.Attestation.defaultValue(),
      signature: bytes.map((byte) => ssz.izar.XMSSSignature.defaultValue().fill(byte)),
    }));
    return body;
  }
  const signatureBytes = (body: ReturnType<typeof izarBody>) =>
    body.attestations.map(({signature}) => signature.map((bytes) => bytes[0]));

  it.each([
    {votes: [[1, 2, 3]], expected: [[2, 1, 3]]},
    {votes: [[1], [2, 3]], expected: [[2], [1, 3]]},
    {votes: [[1]], expected: null},
    {votes: [], expected: null},
  ])("swaps the signatures of two izar votes $votes", ({votes, expected}) => {
    const body = izarBody(votes);
    const pooled = [...body.attestations];

    expect(setWrongVoteSignature(ForkName.izar, body as unknown as BeaconBlockBody)).toBe(expected !== null);
    expect(signatureBytes(body)).toEqual(expected ?? votes);
    // The objects of the pool do not change
    expect(pooled.map(({signature}) => signature.map((bytes) => bytes[0]))).toEqual(votes);
  });

  it("uses the RANDAO reveal as the signature of a heze attestation", () => {
    const body = ssz.heze.BeaconBlockBody.defaultValue();
    body.randaoReveal = body.randaoReveal.slice().fill(9);
    expect(setWrongVoteSignature(ForkName.heze, body)).toBe(false);

    const pooled = [ssz.heze.Attestation.defaultValue(), ssz.heze.Attestation.defaultValue()];
    body.attestations = [...pooled];
    expect(setWrongVoteSignature(ForkName.heze, body)).toBe(true);
    expect(body.attestations[0].signature).toEqual(body.randaoReveal);
    expect(body.attestations[1]).toBe(pooled[1]);
    expect(pooled[0].signature).not.toEqual(body.randaoReveal);
  });
});
