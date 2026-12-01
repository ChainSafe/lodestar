import {describe, expect, it, vi} from "vitest";
import {
  ExecutionStatus,
  IForkChoice,
  LVHInvalidJudged,
  LVHInvalidResponse,
  LVHNotAppliedReason,
  ProtoBlock,
} from "@lodestar/fork-choice";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName} from "@lodestar/params";
import {ExecutionInvalidSource} from "../../../src/chain/forkChoice/index.js";
import {ForkChoiceExecutionEngine} from "../../../src/chain/forkChoiceExecutionEngine.js";
import {
  ExecutionPayloadStatus,
  ForkchoiceUpdatedResult,
  IExecutionEngine,
  PayloadAttributes,
} from "../../../src/execution/index.js";

describe("ForkChoiceExecutionEngine", () => {
  const logger = testLogger("forkChoiceExecutionEngine");
  const fork = ForkName.fulu;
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
    const recomputeHeadAfterELInvalidResponse = vi.fn();

    const engine = new ForkChoiceExecutionEngine({notifyForkchoiceUpdate} as unknown as IExecutionEngine, {
      forkChoice: {getBlockHexAndBlockHash, validateLatestHash} as unknown as IForkChoice,
      recomputeHeadAfterELInvalidResponse,
      logger,
      metrics: null,
    });
    return {
      engine,
      notifyForkchoiceUpdate,
      getBlockHexAndBlockHash,
      validateLatestHash,
      recomputeHeadAfterELInvalidResponse,
    };
  }

  function fcuResult(status: ExecutionPayloadStatus, lvh: string | null = null): ForkchoiceUpdatedResult {
    return {
      payloadStatus: {status, latestValidHash: lvh, validationError: null},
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
      const {engine, validateLatestHash, recomputeHeadAfterELInvalidResponse} = setup(
        ExecutionStatus.Syncing,
        fcuResult(ExecutionPayloadStatus.VALID)
      );

      expect(await notifyFcu(engine)).toBe(payloadId);
      expect(validateLatestHash).toHaveBeenCalledWith({
        executionStatus: ExecutionStatus.Valid,
        latestValidExecHash: headBlockHash,
        blockRoot: headBlockRoot,
      });
      expect(recomputeHeadAfterELInvalidResponse).not.toHaveBeenCalled();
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
      const {engine, validateLatestHash, recomputeHeadAfterELInvalidResponse} = setup(
        ExecutionStatus.Syncing,
        fcuResult(ExecutionPayloadStatus.INVALID, latestValidHash)
      );

      expect(await notifyFcu(engine)).toBeNull();
      expect(validateLatestHash).toHaveBeenCalledWith(invalidLvh);
      expect(recomputeHeadAfterELInvalidResponse).toHaveBeenCalledOnce();
    });

    it("INVALID with payload attributes invalidates then throws", async () => {
      const {engine, validateLatestHash, recomputeHeadAfterELInvalidResponse} = setup(
        ExecutionStatus.Syncing,
        fcuResult(ExecutionPayloadStatus.INVALID, latestValidHash)
      );

      await expect(notifyFcu(engine, payloadAttributes)).rejects.toThrow("Invalid prepare payload");
      expect(validateLatestHash).toHaveBeenCalledWith(invalidLvh);
      expect(recomputeHeadAfterELInvalidResponse).toHaveBeenCalledOnce();
    });

    it("INVALID on an already invalid head is a no-op", async () => {
      const {engine, validateLatestHash, recomputeHeadAfterELInvalidResponse} = setup(
        ExecutionStatus.Invalid,
        fcuResult(ExecutionPayloadStatus.INVALID, latestValidHash)
      );

      expect(await notifyFcu(engine)).toBeNull();
      expect(validateLatestHash).not.toHaveBeenCalled();
      expect(recomputeHeadAfterELInvalidResponse).not.toHaveBeenCalled();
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
        const {engine, validateLatestHash, recomputeHeadAfterELInvalidResponse} = setup(
          ExecutionStatus.Syncing,
          fcuResult(ExecutionPayloadStatus.VALID)
        );

        engine.invalidateExecutionPayloads(invalidLvh, source);

        expect(validateLatestHash).toHaveBeenCalledWith(invalidLvh);
        expect(recomputeHeadAfterELInvalidResponse).toHaveBeenCalledOnce();
      });
    }

    it("does not recompute head when fork choice does not apply the verdict", () => {
      const {engine, validateLatestHash, recomputeHeadAfterELInvalidResponse} = setup(
        ExecutionStatus.Syncing,
        fcuResult(ExecutionPayloadStatus.VALID)
      );
      validateLatestHash.mockReturnValue({applied: false, reason: LVHNotAppliedReason.Contradiction});

      engine.invalidateExecutionPayloads(invalidLvh, ExecutionInvalidSource.newPayload);

      expect(recomputeHeadAfterELInvalidResponse).not.toHaveBeenCalled();
    });

    it("swallows head recompute errors", () => {
      const {engine, recomputeHeadAfterELInvalidResponse} = setup(
        ExecutionStatus.Syncing,
        fcuResult(ExecutionPayloadStatus.VALID)
      );
      recomputeHeadAfterELInvalidResponse.mockImplementation(() => {
        throw Error("recompute error");
      });

      expect(() => engine.invalidateExecutionPayloads(invalidLvh, ExecutionInvalidSource.newPayload)).not.toThrow();
      expect(recomputeHeadAfterELInvalidResponse).toHaveBeenCalledOnce();
    });
  });

  describe("pending inclusion list verdicts", () => {
    const blockRoot = "0x" + "11".repeat(32);
    const blockHash = "0x" + "22".repeat(32);
    const newPayloadArgs = [ForkName.heze, {}, [], new Uint8Array(32), {}, {inclusionLists: [], omissionClaims: []}];

    function setupPending(executionStatus: ExecutionStatus | null) {
      const notifyNewPayload = vi.fn();
      const notifyForkchoiceUpdate = vi.fn().mockResolvedValue(fcuResult(ExecutionPayloadStatus.VALID));
      const getBlockHexAndBlockHash = vi
        .fn()
        .mockReturnValue(executionStatus === null ? null : ({executionStatus} as ProtoBlock));
      const validateLatestHash = vi.fn().mockReturnValue({applied: true});
      const recordPayloadInclusionListSatisfaction = vi.fn().mockReturnValue(true);
      const recomputeHeadAfterELInvalidResponse = vi.fn();
      const engine = new ForkChoiceExecutionEngine(
        {notifyNewPayload, notifyForkchoiceUpdate} as unknown as IExecutionEngine,
        {
          forkChoice: {
            getBlockHexAndBlockHash,
            validateLatestHash,
            recordPayloadInclusionListSatisfaction,
          } as unknown as IForkChoice,
          recomputeHeadAfterELInvalidResponse,
          logger,
          metrics: null,
        }
      );
      engine.retainPendingInclusionListVerdict(
        blockRoot,
        blockHash,
        newPayloadArgs as unknown as Parameters<IExecutionEngine["notifyNewPayload"]>
      );
      return {
        engine,
        notifyNewPayload,
        validateLatestHash,
        recordPayloadInclusionListSatisfaction,
        recomputeHeadAfterELInvalidResponse,
      };
    }

    it("repeats the call with the retained inputs and records the completed verdict", async () => {
      const t = setupPending(ExecutionStatus.Syncing);
      t.notifyNewPayload.mockResolvedValue({
        status: ExecutionPayloadStatus.VALID,
        latestValidHash: blockHash,
        validationError: null,
        inclusionListSatisfied: false,
      });

      await t.engine.retryPendingInclusionListVerdicts();

      expect(t.notifyNewPayload).toHaveBeenCalledWith(...newPayloadArgs);
      expect(t.validateLatestHash).toHaveBeenCalledWith({
        executionStatus: ExecutionStatus.Valid,
        latestValidExecHash: blockHash,
        blockRoot,
      });
      expect(t.recordPayloadInclusionListSatisfaction).toHaveBeenCalledWith(blockRoot, false);
      expect(t.recomputeHeadAfterELInvalidResponse).toHaveBeenCalledTimes(1);

      // The verdict is recorded once, the retained inputs are dropped
      await t.engine.retryPendingInclusionListVerdicts();
      expect(t.notifyNewPayload).toHaveBeenCalledTimes(1);
    });

    it("keeps the inputs while the engine has still not validated the payload", async () => {
      const t = setupPending(ExecutionStatus.Syncing);
      t.notifyNewPayload.mockResolvedValue({
        status: ExecutionPayloadStatus.SYNCING,
        latestValidHash: null,
        validationError: null,
      });

      await t.engine.retryPendingInclusionListVerdicts();
      expect(t.recordPayloadInclusionListSatisfaction).not.toHaveBeenCalled();
      expect(t.recomputeHeadAfterELInvalidResponse).not.toHaveBeenCalled();

      await t.engine.retryPendingInclusionListVerdicts();
      expect(t.notifyNewPayload).toHaveBeenCalledTimes(2);
    });

    it("leaves the verdict pending when the engine validates the payload without giving a verdict", async () => {
      const t = setupPending(ExecutionStatus.Syncing);
      t.notifyNewPayload.mockResolvedValue({
        status: ExecutionPayloadStatus.VALID,
        latestValidHash: blockHash,
        validationError: null,
        inclusionListSatisfied: null,
      });

      await t.engine.retryPendingInclusionListVerdicts();
      expect(t.recordPayloadInclusionListSatisfaction).not.toHaveBeenCalled();
      expect(t.recomputeHeadAfterELInvalidResponse).not.toHaveBeenCalled();

      // Asking again cannot produce a verdict, the retained inputs are dropped
      await t.engine.retryPendingInclusionListVerdicts();
      expect(t.notifyNewPayload).toHaveBeenCalledTimes(1);
    });

    it("invalidates the optimistically imported payload when the engine answers INVALID", async () => {
      const t = setupPending(ExecutionStatus.Syncing);
      t.notifyNewPayload.mockResolvedValue({
        status: ExecutionPayloadStatus.INVALID,
        latestValidHash,
        validationError: "bad payload",
      });

      await t.engine.retryPendingInclusionListVerdicts();

      expect(t.validateLatestHash).toHaveBeenCalledWith({
        executionStatus: ExecutionStatus.Invalid,
        latestValidExecHash: latestValidHash,
        invalidateFromBlockRoot: blockRoot,
        invalidateFromBlockHash: blockHash,
        judged: LVHInvalidJudged.FromBlock,
      });
      expect(t.recordPayloadInclusionListSatisfaction).toHaveBeenCalledWith(blockRoot, false);
      expect(t.recomputeHeadAfterELInvalidResponse).toHaveBeenCalled();
    });

    it("drops the inputs of a block that left fork choice or was invalidated", async () => {
      for (const executionStatus of [null, ExecutionStatus.Invalid]) {
        const t = setupPending(executionStatus);

        await t.engine.retryPendingInclusionListVerdicts();
        await t.engine.retryPendingInclusionListVerdicts();

        expect(t.notifyNewPayload, `executionStatus=${executionStatus}`).not.toHaveBeenCalled();
        expect(t.recordPayloadInclusionListSatisfaction, `executionStatus=${executionStatus}`).not.toHaveBeenCalled();
      }
    });

    it("retries once the engine reports a VALID forkchoice head", async () => {
      const t = setupPending(ExecutionStatus.Valid);
      t.notifyNewPayload.mockResolvedValue({
        status: ExecutionPayloadStatus.VALID,
        latestValidHash: blockHash,
        validationError: null,
        inclusionListSatisfied: true,
      });

      await notifyFcu(t.engine);
      await vi.waitFor(() => expect(t.recordPayloadInclusionListSatisfaction).toHaveBeenCalledWith(blockRoot, true));
      expect(t.validateLatestHash).not.toHaveBeenCalled();
    });
  });
});
