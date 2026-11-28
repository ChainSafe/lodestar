import {describe, expect, it} from "vitest";
import {getInclusionListVerdict} from "../../../../src/chain/blocks/importExecutionPayload.js";
import {ExecutionPayloadStatus} from "../../../../src/execution/index.js";

describe("getInclusionListVerdict", () => {
  it("returns the verdict carried by a VALID newPayload response", () => {
    expect(getInclusionListVerdict({status: ExecutionPayloadStatus.VALID, inclusionListSatisfied: true})).toBe(true);
    expect(getInclusionListVerdict({status: ExecutionPayloadStatus.VALID, inclusionListSatisfied: false})).toBe(false);
  });

  it("returns null for a VALID response without a verdict", () => {
    expect(getInclusionListVerdict({status: ExecutionPayloadStatus.VALID, inclusionListSatisfied: null})).toBeNull();
    expect(getInclusionListVerdict({status: ExecutionPayloadStatus.VALID})).toBeNull();
  });

  it("returns null for SYNCING and ACCEPTED even when a verdict field is present", () => {
    expect(getInclusionListVerdict({status: ExecutionPayloadStatus.SYNCING, inclusionListSatisfied: null})).toBeNull();
    expect(getInclusionListVerdict({status: ExecutionPayloadStatus.ACCEPTED, inclusionListSatisfied: true})).toBeNull();
  });
});
