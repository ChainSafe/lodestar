import {describe, expect, it, vi} from "vitest";
import {
  ExecutionStatus,
  IForkChoice,
  LVHInvalidJudged,
  LVHInvalidResponse,
  LVHNotAppliedReason,
  PayloadStatus,
  ProtoBlock,
} from "@lodestar/fork-choice";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName} from "@lodestar/params";
import {ExecutionInvalidSource, ForkchoiceCaller} from "../../../src/chain/forkChoice/index.js";
import {ForkChoiceExecutionEngine} from "../../../src/chain/forkChoiceExecutionEngine.js";
import {
  ExecutionPayloadStatus,
  ForkchoiceUpdatedResult,
  IExecutionEngine,
  PayloadAttributes,
} from "../../../src/execution/index.js";

describe("ForkChoiceExecutionEngine", () => {
  const logger = testLogger("forkChoiceExecutionEngine");
  const fork = ForkName.heze;
  const headBlockRoot = "0x" + "aa".repeat(32);
  const headBlockHash = "0x" + "bb".repeat(32);
  const safeBlockHash = "0x" + "cc".repeat(32);
  const finalizedBlockHash = "0x" + "dd".repeat(32);
  const latestValidHash = "0x" + "ee".repeat(32);
  const payloadId = "0x0102030405060708";
  const payloadAttributes = {} as PayloadAttributes;

  function setup(headExecutionStatus: ExecutionStatus | null, result: ForkchoiceUpdatedResult) {
    const notifyForkchoiceUpdate = vi.fn().mockResolvedValue(result);
    const getBlockHexAndBlockHash = vi
      .fn()
      .mockReturnValue(headExecutionStatus === null ? null : ({executionStatus: headExecutionStatus} as ProtoBlock));
    const validateLatestHash = vi.fn().mockReturnValue({applied: true});
    const recordPayloadInclusionListSatisfaction = vi.fn().mockReturnValue(true);
    const recomputeHeadAfterExecutionResponse = vi.fn();

    const engine = new ForkChoiceExecutionEngine({notifyForkchoiceUpdate} as unknown as IExecutionEngine, {
      forkChoice: {
        getTime: () => 10,
        getBlockHexAndBlockHash,
        validateLatestHash,
        recordPayloadInclusionListSatisfaction,
      } as unknown as IForkChoice,
      recomputeHeadAfterExecutionResponse,
      logger,
      metrics: null,
    });
    return {
      engine,
      notifyForkchoiceUpdate,
      getBlockHexAndBlockHash,
      validateLatestHash,
      recordPayloadInclusionListSatisfaction,
      recomputeHeadAfterExecutionResponse,
    };
  }

  function fcuResult(
    status: ExecutionPayloadStatus,
    lvh: string | null = null,
    inclusionListSatisfied?: boolean
  ): ForkchoiceUpdatedResult {
    return {
      payloadStatus: {status, latestValidHash: lvh, validationError: null, inclusionListSatisfied},
      payloadId: status === ExecutionPayloadStatus.INVALID ? null : payloadId,
    } as ForkchoiceUpdatedResult;
  }

  function notifyFcu(engine: ForkChoiceExecutionEngine, attrs?: PayloadAttributes) {
    return engine.notifyForkchoiceUpdate(fork, headBlockRoot, headBlockHash, safeBlockHash, finalizedBlockHash, attrs);
  }

  const invalidLvh: LVHInvalidResponse = {
    executionStatus: ExecutionStatus.Invalid,
    latestValidExecHash: latestValidHash,
    invalidateFromBlockRoot: headBlockRoot,
    invalidateFromBlockHash: headBlockHash,
    judged: LVHInvalidJudged.FromBlock,
  };

  describe("notifyForkchoiceUpdate", () => {
    it("forwards hashes to the engine and looks up the exact head node", async () => {
      const {engine, notifyForkchoiceUpdate, getBlockHexAndBlockHash} = setup(
        ExecutionStatus.Valid,
        fcuResult(ExecutionPayloadStatus.VALID)
      );

      await notifyFcu(engine, payloadAttributes);

      expect(notifyForkchoiceUpdate).toHaveBeenCalledWith(
        fork,
        headBlockHash,
        safeBlockHash,
        finalizedBlockHash,
        payloadAttributes
      );
      expect(getBlockHexAndBlockHash).toHaveBeenCalledWith(headBlockRoot, headBlockHash);
    });

    it("VALID on a syncing head validates it leniently", async () => {
      const {engine, validateLatestHash, recomputeHeadAfterExecutionResponse} = setup(
        ExecutionStatus.Syncing,
        fcuResult(ExecutionPayloadStatus.VALID)
      );

      expect(await notifyFcu(engine)).toBe(payloadId);
      expect(validateLatestHash).toHaveBeenCalledWith({
        executionStatus: ExecutionStatus.Valid,
        latestValidExecHash: headBlockHash,
        blockRoot: headBlockRoot,
      });
      expect(recomputeHeadAfterExecutionResponse).not.toHaveBeenCalled();
    });

    it.each([
      {slot: 10, satisfied: false, refresh: true},
      {slot: 9, satisfied: false, refresh: true},
      {slot: 8, satisfied: false, refresh: false},
      {slot: 10, satisfied: true, refresh: false},
    ])(
      "records the verdict and refreshes head=$refresh for slot=$slot, satisfied=$satisfied",
      async ({slot, satisfied, refresh}) => {
        const {
          engine,
          getBlockHexAndBlockHash,
          recordPayloadInclusionListSatisfaction,
          recomputeHeadAfterExecutionResponse,
        } = setup(ExecutionStatus.Syncing, fcuResult(ExecutionPayloadStatus.VALID, headBlockHash, satisfied));
        getBlockHexAndBlockHash.mockReturnValue({
          blockRoot: headBlockRoot,
          slot,
          payloadStatus: PayloadStatus.FULL,
          executionStatus: ExecutionStatus.Syncing,
        } as ProtoBlock);

        await notifyFcu(engine);
        expect(recordPayloadInclusionListSatisfaction).toHaveBeenCalledWith(headBlockRoot, satisfied);
        if (refresh) {
          expect(recomputeHeadAfterExecutionResponse).toHaveBeenCalledExactlyOnceWith(ForkchoiceCaller.inclusionList);
        } else {
          expect(recomputeHeadAfterExecutionResponse).not.toHaveBeenCalled();
        }
      }
    );

    it.each([ExecutionStatus.Syncing, ExecutionStatus.Valid])(
      "VALID on an EMPTY head whose FULL parent has execution status %s",
      async (parentExecutionStatus) => {
        const parentRoot = "0x" + "ff".repeat(32);
        const {engine, getBlockHexAndBlockHash, recordPayloadInclusionListSatisfaction, validateLatestHash} = setup(
          ExecutionStatus.Syncing,
          fcuResult(ExecutionPayloadStatus.VALID, null, false)
        );
        getBlockHexAndBlockHash.mockImplementation(
          (root: string) =>
            ({
              [headBlockRoot]: {
                blockRoot: headBlockRoot,
                parentRoot,
                payloadStatus: PayloadStatus.EMPTY,
                executionStatus: ExecutionStatus.Syncing,
              },
              [parentRoot]: {
                blockRoot: parentRoot,
                payloadStatus: PayloadStatus.FULL,
                executionStatus: parentExecutionStatus,
              },
            })[root] ?? null
        );

        await notifyFcu(engine);
        expect(getBlockHexAndBlockHash).toHaveBeenCalledWith(parentRoot, headBlockHash);
        if (parentExecutionStatus === ExecutionStatus.Syncing) {
          expect(recordPayloadInclusionListSatisfaction).toHaveBeenCalledExactlyOnceWith(parentRoot, false);
        } else {
          expect(recordPayloadInclusionListSatisfaction).not.toHaveBeenCalled();
        }
        expect(validateLatestHash).toHaveBeenCalledOnce();
      }
    );

    it("keeps the optimistic verdict if fork choice could not validate the payload", async () => {
      const {engine, getBlockHexAndBlockHash, validateLatestHash, recordPayloadInclusionListSatisfaction} = setup(
        ExecutionStatus.Syncing,
        fcuResult(ExecutionPayloadStatus.VALID, headBlockHash, false)
      );
      getBlockHexAndBlockHash.mockReturnValue({
        blockRoot: headBlockRoot,
        payloadStatus: PayloadStatus.FULL,
        executionStatus: ExecutionStatus.Syncing,
      } as ProtoBlock);
      validateLatestHash.mockReturnValue({applied: false, reason: LVHNotAppliedReason.Contradiction});

      await notifyFcu(engine);
      expect(recordPayloadInclusionListSatisfaction).not.toHaveBeenCalled();
    });

    const noopCases: [string, ExecutionStatus | null, ExecutionPayloadStatus][] = [
      ["VALID on an already valid head", ExecutionStatus.Valid, ExecutionPayloadStatus.VALID],
      ["VALID on an unknown head", null, ExecutionPayloadStatus.VALID],
      ["SYNCING on a syncing head", ExecutionStatus.Syncing, ExecutionPayloadStatus.SYNCING],
      ["ACCEPTED on a syncing head", ExecutionStatus.Syncing, ExecutionPayloadStatus.ACCEPTED],
    ];
    for (const [name, headStatus, status] of noopCases) {
      it(`${name} does not touch fork choice`, async () => {
        const {engine, validateLatestHash} = setup(headStatus, fcuResult(status));

        expect(await notifyFcu(engine)).toBe(payloadId);
        expect(validateLatestHash).not.toHaveBeenCalled();
      });
    }

    it("INVALID without payload attributes invalidates, recomputes head and returns null", async () => {
      const {engine, validateLatestHash, recomputeHeadAfterExecutionResponse} = setup(
        ExecutionStatus.Syncing,
        fcuResult(ExecutionPayloadStatus.INVALID, latestValidHash)
      );

      expect(await notifyFcu(engine)).toBeNull();
      expect(validateLatestHash).toHaveBeenCalledWith(invalidLvh);
      expect(recomputeHeadAfterExecutionResponse).toHaveBeenCalledOnce();
    });

    it("INVALID with payload attributes invalidates then throws", async () => {
      const {engine, validateLatestHash, recomputeHeadAfterExecutionResponse} = setup(
        ExecutionStatus.Syncing,
        fcuResult(ExecutionPayloadStatus.INVALID, latestValidHash)
      );

      await expect(notifyFcu(engine, payloadAttributes)).rejects.toThrow("Invalid prepare payload");
      expect(validateLatestHash).toHaveBeenCalledWith(invalidLvh);
      expect(recomputeHeadAfterExecutionResponse).toHaveBeenCalledOnce();
    });

    it("INVALID on an already invalid head is a no-op", async () => {
      const {engine, validateLatestHash, recomputeHeadAfterExecutionResponse} = setup(
        ExecutionStatus.Invalid,
        fcuResult(ExecutionPayloadStatus.INVALID, latestValidHash)
      );

      expect(await notifyFcu(engine)).toBeNull();
      expect(validateLatestHash).not.toHaveBeenCalled();
      expect(recomputeHeadAfterExecutionResponse).not.toHaveBeenCalled();
    });

    it("swallows fork choice errors while applying the verdict", async () => {
      const {engine, validateLatestHash} = setup(ExecutionStatus.Syncing, fcuResult(ExecutionPayloadStatus.VALID));
      validateLatestHash.mockImplementation(() => {
        throw Error("fork choice error");
      });

      expect(await notifyFcu(engine)).toBe(payloadId);
    });
  });

  describe("invalidateExecutionPayloads", () => {
    for (const source of Object.values(ExecutionInvalidSource)) {
      it(`source=${source} applies the verdict and recomputes head`, () => {
        const {engine, validateLatestHash, recomputeHeadAfterExecutionResponse} = setup(
          ExecutionStatus.Syncing,
          fcuResult(ExecutionPayloadStatus.VALID)
        );

        engine.invalidateExecutionPayloads(invalidLvh, source);

        expect(validateLatestHash).toHaveBeenCalledWith(invalidLvh);
        expect(recomputeHeadAfterExecutionResponse).toHaveBeenCalledOnce();
      });
    }

    it("does not recompute head when fork choice does not apply the verdict", () => {
      const {engine, validateLatestHash, recomputeHeadAfterExecutionResponse} = setup(
        ExecutionStatus.Syncing,
        fcuResult(ExecutionPayloadStatus.VALID)
      );
      validateLatestHash.mockReturnValue({applied: false, reason: LVHNotAppliedReason.Contradiction});

      engine.invalidateExecutionPayloads(invalidLvh, ExecutionInvalidSource.newPayload);

      expect(recomputeHeadAfterExecutionResponse).not.toHaveBeenCalled();
    });

    it("swallows head recompute errors", () => {
      const {engine, recomputeHeadAfterExecutionResponse} = setup(
        ExecutionStatus.Syncing,
        fcuResult(ExecutionPayloadStatus.VALID)
      );
      recomputeHeadAfterExecutionResponse.mockImplementation(() => {
        throw Error("recompute error");
      });

      expect(() => engine.invalidateExecutionPayloads(invalidLvh, ExecutionInvalidSource.newPayload)).not.toThrow();
      expect(recomputeHeadAfterExecutionResponse).toHaveBeenCalledOnce();
    });
  });
});
