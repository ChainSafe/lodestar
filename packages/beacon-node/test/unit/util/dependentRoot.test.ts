import {Mocked, afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {EpochDifference, ForkChoice, ProtoBlock} from "@lodestar/fork-choice";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {getShufflingDependentRoot} from "../../../src/util/dependentRoot.js";

vi.mock("@lodestar/fork-choice");

describe("util / getShufflingDependentRoot", () => {
  let forkchoiceStub: Mocked<ForkChoice>;

  const headBattHeadBlock = {
    slot: 100,
  } as ProtoBlock;
  const blockEpoch = computeEpochAtSlot(headBattHeadBlock.slot);
  const config = createChainForkConfig(chainConfig);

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

  describe("Izar upgrade epoch", () => {
    const izarConfig = createChainForkConfig({...chainConfig, IZAR_FORK_EPOCH: blockEpoch + 1});

    it("should return the last block before the upgrade epoch from a block in it", () => {
      const upgradeBlock = {slot: headBattHeadBlock.slot + 32} as ProtoBlock;
      forkchoiceStub.getDependentRoot.mockImplementation((block, epochDiff) => {
        if (block === upgradeBlock && epochDiff === EpochDifference.current) {
          return "lastBlockBeforeUpgrade";
        }
        throw new Error("should not be called");
      });
      expect(
        getShufflingDependentRoot(izarConfig, forkchoiceStub, blockEpoch + 1, blockEpoch + 1, upgradeBlock)
      ).toEqual("lastBlockBeforeUpgrade");
    });

    it("should return the block itself from a block before the upgrade epoch", () => {
      forkchoiceStub.getDependentRoot.mockImplementation(() => {
        throw Error("should not be called");
      });
      expect(
        getShufflingDependentRoot(izarConfig, forkchoiceStub, blockEpoch + 1, blockEpoch, headBattHeadBlock)
      ).toEqual(headBattHeadBlock.blockRoot);
    });
  });

  it("should throw error if attestation epoch is before head block epoch", () => {
    const attEpoch = blockEpoch - 1;
    // forkchoiceStub.getDependentRoot.throws("should not be called");
    forkchoiceStub.getDependentRoot.mockImplementation(() => {
      throw Error("should not be called");
    });
    expect(() => getShufflingDependentRoot(config, forkchoiceStub, attEpoch, blockEpoch, headBattHeadBlock)).toThrow();
  });
});
