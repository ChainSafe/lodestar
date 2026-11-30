import {describe, expect, it} from "vitest";
import {INCLUSION_LIST_COMMITTEE_SIZE} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {toHex} from "@lodestar/utils";
import {
  emptyInclusionLists,
  parseOmissionClaims,
  serializeOmissionClaims,
} from "../../../src/execution/engine/omissionClaimSideband.js";

describe("omissionClaimSideband", () => {
  const claim = {transactionHash: "0x" + "11".repeat(32), evaluationIndex: "0x2"};

  it("round trips the claims getPayloadV7 returns through the envelope type", () => {
    const rpcClaims = [claim, {transactionHash: "0x" + "22".repeat(32), evaluationIndex: "0x0"}];
    const envelopeClaims = parseOmissionClaims(rpcClaims);
    expect(envelopeClaims).toEqual([
      {transactionHash: new Uint8Array(32).fill(0x11), evaluationIndex: 2n},
      {transactionHash: new Uint8Array(32).fill(0x22), evaluationIndex: 0n},
    ]);
    expect(serializeOmissionClaims(envelopeClaims)).toEqual(rpcClaims);
  });

  it("preserves an evaluation index above the safe integer range through the envelope round trip", () => {
    const maxIndex = 2n ** 64n - 1n;
    const hugeClaim = {transactionHash: "0x" + "33".repeat(32), evaluationIndex: "0x" + maxIndex.toString(16)};
    const envelopeClaims = parseOmissionClaims([hugeClaim]);
    expect(envelopeClaims[0].evaluationIndex).toBe(maxIndex);

    const serialized = ssz.heze.OmissionClaims.serialize(envelopeClaims);
    const deserialized = ssz.heze.OmissionClaims.deserialize(serialized);
    expect(deserialized[0].evaluationIndex).toBe(maxIndex);
    expect(toHex(ssz.heze.OmissionClaims.hashTreeRoot(deserialized))).toBe(
      toHex(ssz.heze.OmissionClaims.hashTreeRoot(envelopeClaims))
    );

    expect(serializeOmissionClaims(deserialized)).toEqual([hugeClaim]);
  });

  it("keeps one list per committee position", () => {
    expect(emptyInclusionLists()).toHaveLength(INCLUSION_LIST_COMMITTEE_SIZE);
    expect(emptyInclusionLists().every((list) => list.length === 0)).toBe(true);
  });
});
