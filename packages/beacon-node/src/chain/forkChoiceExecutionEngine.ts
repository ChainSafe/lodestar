import {
  ExecutionStatus,
  IForkChoice,
  LVHInvalidJudged,
  LVHInvalidResponse,
  LVHNotAppliedReason,
  LVHVerdictResult,
} from "@lodestar/fork-choice";
import {ForkName, ForkPostFulu} from "@lodestar/params";
import {RootHex, bellatrix, gloas} from "@lodestar/types";
import {BlobAndProofV2} from "@lodestar/types/fulu";
import {LogDataBasic, Logger} from "@lodestar/utils";
import {recordEnvelopeOmissionClaims, recordInclusionLists} from "../execution/engine/omissionClaimSideband.js";
import {ExecutionPayloadBodyV2} from "../execution/engine/types.js";
import {DATA} from "../execution/engine/utils.js";
import {
  ClientVersion,
  ExecutionEngineState,
  ExecutionPayloadStatus,
  ForkchoiceUpdatedResult,
  IExecutionEngine,
  PayloadAttributes,
  PayloadId,
  PayloadIdCache,
  VersionedHashes,
} from "../execution/index.js";
import {Metrics} from "../metrics/index.js";
import {ExecutionInvalidSource} from "./forkChoice/index.js";

export type ForkChoiceExecutionEngineModules = {
  forkChoice: IForkChoice;
  /** Recompute and switch the chain head, fork choice is already updated when this runs */
  recomputeHeadAfterELInvalidResponse: () => void;
  logger: Logger;
  metrics: Metrics | null;
};

const MAX_PENDING_INCLUSION_LIST_VERDICTS = 256;

/** The exact engine_newPayloadV6 inputs of a payload whose inclusion list verdict the syncing engine did not give */
export type PendingInclusionListVerdict = {
  newPayloadArgs: Parameters<IExecutionEngine["notifyNewPayload"]>;
  blockHash: RootHex;
  inclusionLists: Uint8Array[][];
  omissionClaims: gloas.OmissionClaim[];
};

export function getInclusionListVerdict(execResult: {
  status: ExecutionPayloadStatus;
  inclusionListSatisfied?: boolean | null;
}): boolean | null {
  if (execResult.status !== ExecutionPayloadStatus.VALID) return null;
  return execResult.inclusionListSatisfied ?? null;
}

/**
 * The only handle on the execution engine. Payloads are imported optimistically, so every engine verdict that can
 * change fork choice is applied here.
 */
export class ForkChoiceExecutionEngine {
  private readonly forkChoice: IForkChoice;
  private readonly recomputeHeadAfterELInvalidResponse: () => void;
  private readonly logger: Logger;
  private readonly metrics: Metrics | null;
  private readonly pendingInclusionListVerdicts = new Map<RootHex, PendingInclusionListVerdict>();
  private retryingInclusionListVerdicts: Promise<void> | null = null;

  constructor(
    private readonly engine: IExecutionEngine,
    modules: ForkChoiceExecutionEngineModules
  ) {
    this.forkChoice = modules.forkChoice;
    this.recomputeHeadAfterELInvalidResponse = modules.recomputeHeadAfterELInvalidResponse;
    this.logger = modules.logger;
    this.metrics = modules.metrics;
  }

  get state(): ExecutionEngineState {
    return this.engine.state;
  }

  get clientVersion(): ClientVersion | null | undefined {
    return this.engine.clientVersion;
  }

  get payloadIdCache(): PayloadIdCache {
    return this.engine.payloadIdCache;
  }

  notifyNewPayload(
    ...args: Parameters<IExecutionEngine["notifyNewPayload"]>
  ): ReturnType<IExecutionEngine["notifyNewPayload"]> {
    return this.engine.notifyNewPayload(...args);
  }

  /**
   * `headBlockRoot` is the root of the node whose payload hash is sent as `headBlockHash`, captured by the caller
   * before the call: root and hash identify the exact fork choice node, gloas variant included.
   *
   * The verdict is applied to fork choice before returning. An INVALID verdict throws when preparing a payload so
   * block production fails, otherwise it resolves to null.
   */
  async notifyForkchoiceUpdate(
    fork: ForkName,
    headBlockRoot: RootHex,
    headBlockHash: RootHex,
    safeBlockHash: RootHex,
    finalizedBlockHash: RootHex,
    payloadAttributes?: PayloadAttributes
  ): Promise<PayloadId | null> {
    const result = await this.engine.notifyForkchoiceUpdate(
      fork,
      headBlockHash,
      safeBlockHash,
      finalizedBlockHash,
      payloadAttributes
    );
    this.applyForkchoiceUpdatedResult(headBlockRoot, headBlockHash, result);
    if (result.payloadStatus.status === ExecutionPayloadStatus.VALID) {
      this.retryPendingInclusionListVerdicts().catch((e) => {
        this.logger.error("Error retrying pending inclusion list verdicts", {}, e as Error);
      });
    }

    if (result.payloadStatus.status === ExecutionPayloadStatus.INVALID) {
      if (payloadAttributes) {
        throw Error(`Invalid prepare payload, validationError=${result.payloadStatus.validationError ?? ""}`);
      }
      return null;
    }
    return result.payloadId;
  }

  /**
   * Spec: heze/optimistic-sync.md#new-how-to-track-inclusion-list-satisfaction. Keep the original inputs of a payload
   * imported while the engine was syncing, the verdict is asked again with them once a forkchoice update is VALID
   */
  retainPendingInclusionListVerdict(blockRoot: RootHex, pending: PendingInclusionListVerdict): void {
    this.pendingInclusionListVerdicts.set(blockRoot, pending);
    while (this.pendingInclusionListVerdicts.size > MAX_PENDING_INCLUSION_LIST_VERDICTS) {
      const oldest = this.pendingInclusionListVerdicts.keys().next().value;
      if (oldest === undefined) break;
      this.pendingInclusionListVerdicts.delete(oldest);
    }
  }

  retryPendingInclusionListVerdicts(): Promise<void> {
    if (this.retryingInclusionListVerdicts === null && this.pendingInclusionListVerdicts.size > 0) {
      this.retryingInclusionListVerdicts = this.askPendingInclusionListVerdicts().finally(() => {
        this.retryingInclusionListVerdicts = null;
      });
    }
    return this.retryingInclusionListVerdicts ?? Promise.resolve();
  }

  private async askPendingInclusionListVerdicts(): Promise<void> {
    let changed = false;
    for (const [blockRoot, pending] of Array.from(this.pendingInclusionListVerdicts)) {
      const block = this.forkChoice.getBlockHexDefaultStatus(blockRoot);
      if (block === null || block.executionStatus === ExecutionStatus.Invalid) {
        this.pendingInclusionListVerdicts.delete(blockRoot);
        continue;
      }
      recordInclusionLists(pending.blockHash, pending.inclusionLists);
      recordEnvelopeOmissionClaims(pending.blockHash, pending.omissionClaims);
      let satisfied: boolean | null;
      try {
        const result = await this.engine.notifyNewPayload(...pending.newPayloadArgs);
        satisfied = result.status === ExecutionPayloadStatus.INVALID ? false : getInclusionListVerdict(result);
      } catch (e) {
        this.logger.debug("Error asking a pending inclusion list verdict", {blockRoot}, e as Error);
        continue;
      }
      if (satisfied === null) {
        continue;
      }
      this.pendingInclusionListVerdicts.delete(blockRoot);
      this.logger.verbose("Inclusion list verdict after execution sync", {
        blockRoot,
        blockHash: pending.blockHash,
        verdict: String(satisfied),
      });
      if (this.forkChoice.recordPayloadInclusionListSatisfaction(blockRoot, satisfied)) {
        changed = true;
      }
    }
    if (changed) {
      this.recomputeHeadAfterELInvalidResponse();
    }
  }

  getPayload(...args: Parameters<IExecutionEngine["getPayload"]>): ReturnType<IExecutionEngine["getPayload"]> {
    return this.engine.getPayload(...args);
  }

  getInclusionList(): Promise<bellatrix.Transactions> {
    return this.engine.getInclusionList();
  }

  getPayloadBodiesByHashV2(blockHashes: DATA[]): Promise<(ExecutionPayloadBodyV2 | null)[]> {
    return this.engine.getPayloadBodiesByHashV2(blockHashes);
  }

  getBlobs(
    fork: ForkPostFulu,
    versionedHashes: VersionedHashes,
    buffers?: Uint8Array[]
  ): Promise<BlobAndProofV2[] | null> {
    return this.engine.getBlobs(fork, versionedHashes, buffers);
  }

  /**
   * Apply an execution engine INVALID verdict to fork choice and move the chain head off the invalid chain.
   * `judgedLogCtx` identifies the judged payload in logs when it is not the from node.
   */
  invalidateExecutionPayloads(
    lvh: LVHInvalidResponse,
    source: ExecutionInvalidSource,
    judgedLogCtx?: Record<string, LogDataBasic>
  ): void {
    const logCtx = {
      ...judgedLogCtx,
      source,
      judged: lvh.judged,
      fromBlockRoot: lvh.invalidateFromBlockRoot,
      fromBlockHash: lvh.invalidateFromBlockHash,
      latestValidHash: lvh.latestValidExecHash ?? "null",
    };
    const result = this.forkChoice.validateLatestHash(lvh);
    if (!result.applied) {
      this.logNotApplied(result, logCtx);
      return;
    }
    this.metrics?.forkChoice.executionInvalidations.inc({source});
    this.logger.warn("Invalidated execution payloads in fork choice", logCtx);

    try {
      this.recomputeHeadAfterELInvalidResponse();
    } catch (e) {
      this.logger.error("Error recomputing head after execution payload invalidation", logCtx, e as Error);
    }
  }

  private logNotApplied(
    result: Exclude<LVHVerdictResult, {applied: true}>,
    logCtx: Record<string, LogDataBasic>
  ): void {
    const message = "Execution engine verdict not applied to fork choice";
    if (result.reason === LVHNotAppliedReason.Error) {
      this.logger.error(message, {...logCtx, reason: result.reason}, result.error);
    } else if (result.reason === LVHNotAppliedReason.AlreadyApplied) {
      this.logger.debug(message, {...logCtx, reason: result.reason});
    } else {
      this.logger.warn(message, {...logCtx, reason: result.reason});
    }
  }

  private applyForkchoiceUpdatedResult(
    headBlockRoot: RootHex,
    headBlockHash: RootHex,
    result: ForkchoiceUpdatedResult
  ): void {
    const {status, latestValidHash, validationError} = result.payloadStatus;
    const executionStatus = this.forkChoice.getBlockHexAndBlockHash(headBlockRoot, headBlockHash)?.executionStatus;
    try {
      if (status === ExecutionPayloadStatus.INVALID) {
        if (executionStatus === ExecutionStatus.Invalid) {
          return;
        }
        this.logger.error("Execution engine reported INVALID forkchoice head", {
          headBlockRoot,
          headBlockHash,
          latestValidHash: latestValidHash ?? "null",
          validationError: validationError ?? "",
        });
        this.invalidateExecutionPayloads(
          {
            executionStatus: ExecutionStatus.Invalid,
            latestValidExecHash: latestValidHash,
            invalidateFromBlockRoot: headBlockRoot,
            invalidateFromBlockHash: headBlockHash,
            judged: LVHInvalidJudged.FromBlock,
          },
          ExecutionInvalidSource.forkchoiceUpdated
        );
      } else if (status === ExecutionPayloadStatus.VALID && executionStatus === ExecutionStatus.Syncing) {
        const result = this.forkChoice.validateLatestHash({
          executionStatus: ExecutionStatus.Valid,
          latestValidExecHash: headBlockHash,
          blockRoot: headBlockRoot,
        });
        if (!result.applied) {
          this.logNotApplied(result, {source: ExecutionInvalidSource.forkchoiceUpdated, headBlockRoot, headBlockHash});
        }
      }
    } catch (e) {
      this.logger.error("Error applying forkchoice update result", {headBlockRoot, headBlockHash, status}, e as Error);
    }
  }
}
