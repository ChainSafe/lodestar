import {Mocked, afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {EpochDifference, ForkChoice, ProtoBlock} from "@lodestar/fork-choice";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {getShufflingDependentRoot} from "../../../src/util/dependentRoot.js";

vi.mock("@lodestar/fork-choice");

describe("util / getShufflingDependentRoot", () => {
  let forkchoiceStub: Mocked<ForkChoice>;
  const config = {IZAR_FORK_EPOCH: Infinity};

  const headBattHeadBlock = {
    slot: 100,
  } as ProtoBlock;
  const blockEpoch = computeEpochAtSlot(headBattHeadBlock.slot);

  beforeEach(() => {
    forkchoiceStub = vi.mocked(new ForkChoice({} as any, {} as any, {} as any, {} as any, {} as any));
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("should return current dependent root", () => {
    const attEpoch = blockEpoch;
    forkchoiceStub.getDependentRoot.mockImplementation((block, epochDiff) => {
      if (block === headBattHeadBlock && epochDiff === EpochDifference.previous) {
        return "current";
      }
      throw new Error("should not be called");
    });
    expect(getShufflingDependentRoot(config, forkchoiceStub, attEpoch, blockEpoch, headBattHeadBlock)).toEqual(
      "current"
    );
  });

  it("should return next dependent root", () => {
    const attEpoch = blockEpoch + 1;
    // forkchoiceStub.getDependentRoot.withArgs(headBattHeadBlock, EpochDifference.current).returns("previous");
    forkchoiceStub.getDependentRoot.mockImplementation((block, epochDiff) => {
      if (block === headBattHeadBlock && epochDiff === EpochDifference.current) {
        return "0x000";
      }
      throw new Error("should not be called");
    });
    expect(getShufflingDependentRoot(config, forkchoiceStub, attEpoch, blockEpoch, headBattHeadBlock)).toEqual("0x000");
  });

  it("should return head block root as dependent root", () => {
    const attEpoch = blockEpoch + 2;
    // forkchoiceStub.getDependentRoot.throws("should not be called");
    forkchoiceStub.getDependentRoot.mockImplementation(() => {
      throw Error("should not be called");
    });
    expect(getShufflingDependentRoot(config, forkchoiceStub, attEpoch, blockEpoch, headBattHeadBlock)).toEqual(
      headBattHeadBlock.blockRoot
    );
  });

  it("should throw error if attestation epoch is before head block epoch", () => {
    const attEpoch = blockEpoch - 1;
    // forkchoiceStub.getDependentRoot.throws("should not be called");
    forkchoiceStub.getDependentRoot.mockImplementation(() => {
      throw Error("should not be called");
    });
    expect(() => getShufflingDependentRoot(config, forkchoiceStub, attEpoch, blockEpoch, headBattHeadBlock)).toThrow();
  });

  it("should return the last block before the Izar upgrade for its epoch", () => {
    const izarConfig = {IZAR_FORK_EPOCH: blockEpoch};
    forkchoiceStub.getDependentRoot.mockImplementation((block, epochDiff) => {
      if (block === headBattHeadBlock && epochDiff === EpochDifference.current) {
        return "lastBeforeUpgrade";
      }
      throw new Error("should not be called");
    });
    // Head block in the upgrade epoch
    expect(getShufflingDependentRoot(izarConfig, forkchoiceStub, blockEpoch, blockEpoch, headBattHeadBlock)).toEqual(
      "lastBeforeUpgrade"
    );
    // Head block before the upgrade epoch is itself the last block before it
    expect(
      getShufflingDependentRoot(
        {IZAR_FORK_EPOCH: blockEpoch + 1},
        forkchoiceStub,
        blockEpoch + 1,
        blockEpoch,
        headBattHeadBlock
      )
    ).toEqual(headBattHeadBlock.blockRoot);
  });
});
