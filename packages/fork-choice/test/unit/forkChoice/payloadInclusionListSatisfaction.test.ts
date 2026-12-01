import {describe, expect, it, vi} from "vitest";
import {DataAvailabilityStatus} from "@lodestar/state-transition";
import {RootHex} from "@lodestar/types";
import {ExecutionStatus, ForkChoice, ForkChoiceMetrics, PayloadStatus, ProtoArray} from "../../../src/index.js";
import {getPayloadBlockHash, gloasConfig, headSlot, hezeConfig, makeStore, setup} from "./proposerHeadTestUtils.js";

/** Deliver the execution payload envelope for a block, creating its FULL variant. */
function deliverPayload(forkChoice: ForkChoice, blockRoot: RootHex): void {
  forkChoice.onExecutionPayload(
    blockRoot,
    getPayloadBlockHash(headSlot),
    headSlot,
    30_000_000,
    ExecutionStatus.Valid,
    DataAvailabilityStatus.Available
  );
}

describe("ForkChoice payload inclusion list satisfaction", () => {
  describe("isPayloadInclusionListSatisfied", () => {
    it("is false for a block with no recorded satisfaction", () => {
      const {forkChoice, headRoot} = setup({isGloas: true, config: hezeConfig});

      expect(forkChoice.isPayloadInclusionListSatisfied(headRoot)).toBe(false);
    });

    it("is false while the payload has not been delivered, even when recorded satisfied", () => {
      const {forkChoice, headRoot} = setup({isGloas: true, config: hezeConfig});
      forkChoice.recordPayloadInclusionListSatisfaction(headRoot, true);

      // setup() leaves the head on its PENDING variant, so no payload envelope has been received
      expect(forkChoice.isPayloadInclusionListSatisfied(headRoot)).toBe(false);
    });

    it("is true once the payload is delivered and satisfaction was recorded", () => {
      const {forkChoice, headRoot} = setup({isGloas: true, config: hezeConfig});
      deliverPayload(forkChoice, headRoot);
      forkChoice.recordPayloadInclusionListSatisfaction(headRoot, true);

      expect(forkChoice.isPayloadInclusionListSatisfied(headRoot)).toBe(true);
    });

    it("is false once the payload is delivered but recorded unsatisfied", () => {
      const {forkChoice, headRoot} = setup({isGloas: true, config: hezeConfig});
      deliverPayload(forkChoice, headRoot);
      forkChoice.recordPayloadInclusionListSatisfaction(headRoot, false);

      expect(forkChoice.isPayloadInclusionListSatisfied(headRoot)).toBe(false);
    });

    it("is false while the verdict is pending, and follows the verdict once recorded", () => {
      const {forkChoice, headRoot} = setup({isGloas: true, config: hezeConfig});
      deliverPayload(forkChoice, headRoot);
      forkChoice.recordPayloadInclusionListSatisfaction(headRoot, null);

      expect(forkChoice.getPayloadInclusionListSatisfaction(headRoot)).toBeNull();
      expect(forkChoice.isPayloadInclusionListSatisfied(headRoot)).toBe(false);
      expect(forkChoice.shouldExtendPayload(headRoot)).toBe(false);

      expect(forkChoice.recordPayloadInclusionListSatisfaction(headRoot, true)).toBe(true);
      expect(forkChoice.isPayloadInclusionListSatisfied(headRoot)).toBe(true);
      expect(forkChoice.shouldExtendPayload(headRoot)).toBe(true);
    });

    it("reports no verdict for a block that is not subject to inclusion list constraints", () => {
      const {forkChoice, headRoot} = setup({isGloas: true, config: gloasConfig});
      deliverPayload(forkChoice, headRoot);

      expect(forkChoice.getPayloadInclusionListSatisfaction(headRoot)).toBeUndefined();
      expect(forkChoice.isPayloadInclusionListSatisfied(headRoot)).toBe(true);
    });
  });

  describe("unsatisfied inclusion list metric", () => {
    it("counts a block once when its payload is recorded unsatisfied, not per head evaluation", () => {
      const inc = vi.fn();
      const metrics = {
        forkChoice: {votes: {addCollect: vi.fn()}, unsatisfiedInclusionListBlocks: {inc}},
      } as unknown as ForkChoiceMetrics;
      const {forkChoice, headRoot} = setup({isGloas: true, config: hezeConfig, metrics});
      deliverPayload(forkChoice, headRoot);

      expect(forkChoice.recordPayloadInclusionListSatisfaction(headRoot, true)).toBe(true);
      expect(inc).not.toHaveBeenCalled();

      expect(forkChoice.recordPayloadInclusionListSatisfaction(headRoot, false)).toBe(true);
      expect(forkChoice.recordPayloadInclusionListSatisfaction(headRoot, false)).toBe(false);
      expect(inc).toHaveBeenCalledTimes(1);

      const protoArray = (forkChoice as unknown as {protoArray: ProtoArray}).protoArray;
      expect(protoArray.shouldExtendPayload(headRoot, null)).toBe(false);
      expect(protoArray.shouldExtendPayload(headRoot, null)).toBe(false);
      expect(inc).toHaveBeenCalledTimes(1);
    });
  });

  describe("protoArray wiring", () => {
    it("gates variant selection in protoArray", () => {
      const {forkChoice, headRoot} = setup({isGloas: true, config: hezeConfig});
      deliverPayload(forkChoice, headRoot);
      forkChoice.recordPayloadInclusionListSatisfaction(headRoot, false);

      // Exercise protoArray directly: ForkChoice.shouldExtendPayload is not what production calls,
      // getParentPayloadStatus reaches protoArray.shouldExtendPayload on its own.
      const protoArray = (forkChoice as unknown as {protoArray: ProtoArray}).protoArray;
      expect(protoArray.shouldExtendPayload(headRoot, null)).toBe(false);

      forkChoice.recordPayloadInclusionListSatisfaction(headRoot, true);
      expect(protoArray.shouldExtendPayload(headRoot, null)).toBe(true);
    });

    it("leaves the gate open pre-heze", () => {
      const {forkChoice, headRoot} = setup({isGloas: true, config: gloasConfig});
      deliverPayload(forkChoice, headRoot);

      const protoArray = (forkChoice as unknown as {protoArray: ProtoArray}).protoArray;
      expect(protoArray.shouldExtendPayload(headRoot, null)).toBe(true);
    });
  });

  describe("pending verdict", () => {
    it("is not counted as an unsatisfied block", () => {
      const inc = vi.fn();
      const metrics = {
        forkChoice: {votes: {addCollect: vi.fn()}, unsatisfiedInclusionListBlocks: {inc}},
      } as unknown as ForkChoiceMetrics;
      const {forkChoice, headRoot} = setup({isGloas: true, config: hezeConfig, metrics});
      deliverPayload(forkChoice, headRoot);

      forkChoice.recordPayloadInclusionListSatisfaction(headRoot, null);
      expect(inc).not.toHaveBeenCalled();
    });

    it("keeps the FULL variant as head during the block's own slot", () => {
      const store = {...makeStore(), currentSlot: headSlot};
      const {forkChoice, headRoot} = setup({isGloas: true, config: hezeConfig, store});
      deliverPayload(forkChoice, headRoot);
      forkChoice.recordPayloadInclusionListSatisfaction(headRoot, null);

      const head = forkChoice.updateHead();
      expect(head.blockRoot).toBe(headRoot);
      expect(head.payloadStatus).toBe(PayloadStatus.FULL);
    });
  });

  describe("head during the block's own slot", () => {
    it("moves to the EMPTY variant once the payload is recorded unsatisfied", () => {
      const store = {...makeStore(), currentSlot: headSlot};
      const {forkChoice, headRoot} = setup({isGloas: true, config: hezeConfig, store});
      deliverPayload(forkChoice, headRoot);
      expect(forkChoice.updateHead().payloadStatus).toBe(PayloadStatus.FULL);

      forkChoice.recordPayloadInclusionListSatisfaction(headRoot, false);
      const head = forkChoice.updateHead();
      expect(head.blockRoot).toBe(headRoot);
      expect(head.payloadStatus).toBe(PayloadStatus.EMPTY);
    });
  });

  describe("shouldExtendPayload", () => {
    it("refuses to extend a heze payload that did not satisfy the constraints", () => {
      const {forkChoice, headRoot} = setup({isGloas: true, config: hezeConfig});
      deliverPayload(forkChoice, headRoot);
      forkChoice.recordPayloadInclusionListSatisfaction(headRoot, false);

      expect(forkChoice.shouldExtendPayload(headRoot)).toBe(false);
    });

    it("does not apply the inclusion list gate pre-heze", () => {
      const {forkChoice, headRoot} = setup({isGloas: true, config: gloasConfig});
      deliverPayload(forkChoice, headRoot);
      // Nothing recorded, which post-heze would block extension
      expect(forkChoice.shouldExtendPayload(headRoot)).toBe(true);
    });
  });
});
