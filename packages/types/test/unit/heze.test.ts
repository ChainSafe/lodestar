import {describe, expect, it} from "vitest";
import {ssz} from "../../src/index.js";

describe("Heze ExecutionPayloadEnvelope", () => {
  const gloasFields = Object.keys(ssz.gloas.ExecutionPayloadEnvelope.fields);
  const hezeFields = Object.keys(ssz.heze.ExecutionPayloadEnvelope.fields);

  it("Gloas envelope has no omissionClaims", () => {
    expect(gloasFields).toHaveLength(5);
    expect(gloasFields).not.toContain("omissionClaims");
    expect(Object.keys(ssz.gloas.ExecutionPayloadHeaderEnvelope.fields)).not.toContain("omissionClaims");
  });

  it("Heze envelope has omissionClaims as the 6th field", () => {
    expect(hezeFields).toHaveLength(6);
    expect(hezeFields.indexOf("omissionClaims")).toBe(5);
    expect(hezeFields.slice(0, 5)).toEqual(gloasFields);
    expect(Object.keys(ssz.heze.ExecutionPayloadHeaderEnvelope.fields).at(-1)).toBe("omissionClaims");
  });

  it("Heze signed envelope wraps the Heze envelope", () => {
    expect(ssz.heze.SignedExecutionPayloadEnvelope.fields.message).toBe(ssz.heze.ExecutionPayloadEnvelope);
  });

  it("round trips non-empty omission claims", () => {
    const envelope = ssz.heze.ExecutionPayloadEnvelope.defaultValue();
    envelope.omissionClaims = [
      {transactionHash: new Uint8Array(32).fill(1), evaluationIndex: 7n},
      {transactionHash: new Uint8Array(32).fill(2), evaluationIndex: 2n ** 64n - 1n},
    ];

    const bytes = ssz.heze.ExecutionPayloadEnvelope.serialize(envelope);
    const decoded = ssz.heze.ExecutionPayloadEnvelope.deserialize(bytes);
    expect(decoded.omissionClaims).toEqual(envelope.omissionClaims);
    expect(ssz.heze.ExecutionPayloadEnvelope.hashTreeRoot(decoded)).toEqual(
      ssz.heze.ExecutionPayloadEnvelope.hashTreeRoot(envelope)
    );

    const signed = ssz.heze.SignedExecutionPayloadEnvelope.defaultValue();
    signed.message = envelope;
    const signedDecoded = ssz.heze.SignedExecutionPayloadEnvelope.deserialize(
      ssz.heze.SignedExecutionPayloadEnvelope.serialize(signed)
    );
    expect(signedDecoded.message.omissionClaims).toEqual(envelope.omissionClaims);
  });

  it("serialized sizes differ by the 4 byte claims offset", () => {
    const gloasBytes = ssz.gloas.ExecutionPayloadEnvelope.serialize(ssz.gloas.ExecutionPayloadEnvelope.defaultValue());
    const hezeBytes = ssz.heze.ExecutionPayloadEnvelope.serialize(ssz.heze.ExecutionPayloadEnvelope.defaultValue());
    expect(hezeBytes.length - gloasBytes.length).toBe(4);
  });
});
