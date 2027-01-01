import {describe, expect, it} from "vitest";
import {ZERO_HASH_HEX} from "@lodestar/params";
import {
  AttestationError,
  AttestationErrorCode,
  BlockErrorCode,
  BlockGossipError,
  GossipAction,
} from "../../../src/chain/errors/index.js";
import {getGossipResult} from "../../spec/utils/gossipValidation.js";

describe("getGossipResult", () => {
  const root = ZERO_HASH_HEX;
  const block = "block";
  const failedBlocks = new Map([[root, {block, failed: true}]]);
  const unknownParent = new BlockGossipError(GossipAction.IGNORE, {
    code: BlockErrorCode.PARENT_BLOCK_UNKNOWN,
    parentRoot: root,
  });
  const unknownBlock = new AttestationError(GossipAction.IGNORE, {
    code: AttestationErrorCode.UNKNOWN_OR_PREFINALIZED_BEACON_BLOCK_ROOT,
    root,
  });

  it("does not take a runtime error as a verdict", () => {
    const error = new TypeError("Cannot read properties of undefined");
    expect(() => getGossipResult(error, failedBlocks)).toThrow(error);
  });

  it("only rejects a message for an unknown block if the block has failed", () => {
    for (const error of [unknownParent, unknownBlock]) {
      expect(getGossipResult(error, failedBlocks)).toBe("reject");
      expect(getGossipResult(error, new Map())).toBe("ignore");
    }
  });

  it.each([
    ["VALID", "ignore"],
    ["INVALIDATED", "ignore"],
    ["NOT_VALIDATED", "reject"],
  ] as const)("returns the verdict of the spec for a failed parent with a payload that is %s", (status, expected) => {
    const failedParent = new Map([[root, {block, failed: true, payload_status: status}]]);
    expect(getGossipResult(unknownParent, failedParent)).toBe(expected);
  });

  it("does not change another verdict for a failed block", () => {
    const invalidPayload = new BlockGossipError(GossipAction.IGNORE, {
      code: BlockErrorCode.PARENT_EXECUTION_INVALID,
      parentRoot: root,
    });
    expect(getGossipResult(invalidPayload, failedBlocks)).toBe("ignore");
  });
});
