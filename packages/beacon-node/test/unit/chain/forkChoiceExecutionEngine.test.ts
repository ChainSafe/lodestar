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
import {ForkChoiceExecutionEngine, PendingInclusionListVerdict} from "../../../src/chain/forkChoiceExecutionEngine.js";
import {
  getInclusionLists,
  getOmissionClaims,
  recordInclusionLists,
} from "../../../src/execution/engine/omissionClaimSideband.js";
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

  describe("pending inclusion list verdicts", () => {
    const pendingRoot = "0x" + "11".repeat(32);
    const pendingHash = "0x" + "22".repeat(32);
    const ilTx = Uint8Array.from([0x02, 0x01]);
    const laterIlTx = Uint8Array.from([0x02, 0x09]);
    const claim = {transactionHash: new Uint8Array(32).fill(0x33), evaluationIndex: 2};

    function pendingInputs(): PendingInclusionListVerdict {
      return {
        newPayloadArgs: [ForkName.heze, {} as never, [], new Uint8Array(32), {} as never, [ilTx] as never],
        blockHash: pendingHash,
        inclusionLists: [[ilTx], []],
        omissionClaims: [claim],
      };
    }

    function setupPending(
      newPayloadResults: {status: ExecutionPayloadStatus; inclusionListSatisfied?: boolean | null}[],
      block: Partial<ProtoBlock> | null = {executionStatus: ExecutionStatus.Syncing}
    ) {
      const notifyNewPayload = vi.fn();
      for (const result of newPayloadResults) {
        notifyNewPayload.mockResolvedValueOnce({latestValidHash: null, validationError: null, ...result});
      }
      const notifyForkchoiceUpdate = vi.fn().mockResolvedValue(fcuResult(ExecutionPayloadStatus.VALID));
      const recordPayloadInclusionListSatisfaction = vi.fn().mockReturnValue(true);
      const recomputeHeadAfterELInvalidResponse = vi.fn();
      const engine = new ForkChoiceExecutionEngine(
        {notifyNewPayload, notifyForkchoiceUpdate} as unknown as IExecutionEngine,
        {
          forkChoice: {
            getBlockHexAndBlockHash: vi.fn().mockReturnValue({executionStatus: ExecutionStatus.Valid}),
            getBlockHexDefaultStatus: vi.fn().mockReturnValue(block),
            recordPayloadInclusionListSatisfaction,
          } as unknown as IForkChoice,
          recomputeHeadAfterELInvalidResponse,
          logger,
          metrics: null,
        }
      );
      engine.retainPendingInclusionListVerdict(pendingRoot, pendingInputs());
      return {engine, notifyNewPayload, recordPayloadInclusionListSatisfaction, recomputeHeadAfterELInvalidResponse};
    }

    it("asks again with the original inputs after a VALID forkchoice update and records the verdict", async () => {
      const {engine, notifyNewPayload, recordPayloadInclusionListSatisfaction, recomputeHeadAfterELInvalidResponse} =
        setupPending([]);
      const sideband: unknown[] = [];
      notifyNewPayload.mockImplementationOnce(async () => {
        sideband.push(getInclusionLists(pendingHash), getOmissionClaims(pendingHash));
        return {
          status: ExecutionPayloadStatus.VALID,
          latestValidHash: null,
          validationError: null,
          inclusionListSatisfied: true,
        };
      });

      await notifyFcu(engine);
      await engine.retryPendingInclusionListVerdicts();

      expect(sideband).toEqual([[[ilTx], []], [{transactionHash: "0x" + "33".repeat(32), evaluationIndex: "0x2"}]]);
      expect(notifyNewPayload).toHaveBeenCalledExactlyOnceWith(...pendingInputs().newPayloadArgs);
      expect(recordPayloadInclusionListSatisfaction).toHaveBeenCalledExactlyOnceWith(pendingRoot, true);
      expect(recomputeHeadAfterELInvalidResponse).toHaveBeenCalledOnce();

      await engine.retryPendingInclusionListVerdicts();
      expect(notifyNewPayload).toHaveBeenCalledOnce();
    });

    it("does not substitute a later inclusion list view on retry", async () => {
      const {engine, notifyNewPayload} = setupPending([]);
      let listsSeenByEngine: unknown = null;
      notifyNewPayload.mockImplementationOnce(async () => {
        listsSeenByEngine = getInclusionLists(pendingHash);
        return {
          status: ExecutionPayloadStatus.VALID,
          latestValidHash: null,
          validationError: null,
          inclusionListSatisfied: false,
        };
      });
      recordInclusionLists(pendingHash, [[laterIlTx], []]);

      await engine.retryPendingInclusionListVerdicts();

      expect(listsSeenByEngine).toEqual([[ilTx], []]);
      expect(notifyNewPayload).toHaveBeenCalledOnce();
    });

    it("records an unsatisfied verdict from a retry", async () => {
      const {engine, recordPayloadInclusionListSatisfaction} = setupPending([
        {status: ExecutionPayloadStatus.VALID, inclusionListSatisfied: false},
      ]);

      await engine.retryPendingInclusionListVerdicts();

      expect(recordPayloadInclusionListSatisfaction).toHaveBeenCalledExactlyOnceWith(pendingRoot, false);
    });

    it("keeps the inputs while the engine is still syncing", async () => {
      const {engine, notifyNewPayload, recordPayloadInclusionListSatisfaction, recomputeHeadAfterELInvalidResponse} =
        setupPending([
          {status: ExecutionPayloadStatus.SYNCING, inclusionListSatisfied: null},
          {status: ExecutionPayloadStatus.VALID, inclusionListSatisfied: true},
        ]);

      await engine.retryPendingInclusionListVerdicts();
      expect(recordPayloadInclusionListSatisfaction).not.toHaveBeenCalled();
      expect(recomputeHeadAfterELInvalidResponse).not.toHaveBeenCalled();

      await engine.retryPendingInclusionListVerdicts();
      expect(notifyNewPayload).toHaveBeenCalledTimes(2);
      expect(recordPayloadInclusionListSatisfaction).toHaveBeenCalledExactlyOnceWith(pendingRoot, true);
    });

    it("records an INVALID retry as unsatisfied", async () => {
      const {engine, recordPayloadInclusionListSatisfaction} = setupPending([{status: ExecutionPayloadStatus.INVALID}]);

      await engine.retryPendingInclusionListVerdicts();

      expect(recordPayloadInclusionListSatisfaction).toHaveBeenCalledExactlyOnceWith(pendingRoot, false);
    });

    for (const [name, block] of [
      ["pruned", null],
      ["invalidated", {executionStatus: ExecutionStatus.Invalid}],
    ] as const) {
      it(`drops the inputs of a ${name} block without asking the engine`, async () => {
        const {engine, notifyNewPayload} = setupPending([], block);

        await engine.retryPendingInclusionListVerdicts();
        await engine.retryPendingInclusionListVerdicts();

        expect(notifyNewPayload).not.toHaveBeenCalled();
      });
    }

    it("does not retry after a SYNCING forkchoice update", async () => {
      const {engine, notifyNewPayload} = setupPending([]);
      const notifyForkchoiceUpdate = (engine as unknown as {engine: IExecutionEngine}).engine
        .notifyForkchoiceUpdate as ReturnType<typeof vi.fn>;
      notifyForkchoiceUpdate.mockResolvedValueOnce(fcuResult(ExecutionPayloadStatus.SYNCING));

      await notifyFcu(engine);

      expect(notifyNewPayload).not.toHaveBeenCalled();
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
});
