import {
  ExecutionStatus,
  IForkChoice,
  LVHInvalidJudged,
  LVHInvalidResponse,
  LVHNotAppliedReason,
  LVHVerdictResult,
} from "@lodestar/fork-choice";
import {ForkName, ForkPostFulu} from "@lodestar/params";
import {RootHex, bellatrix} from "@lodestar/types";
import {BlobAndProofV2} from "@lodestar/types/fulu";
import {LogDataBasic, Logger, pruneSetToMax} from "@lodestar/utils";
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

/**
 * A pending verdict only matters while its payload can still be extended or built on, which is decided at the
 * next slot. Older entries are dropped, their verdict no longer changes fork choice.
 */
const MAX_PENDING_INCLUSION_LIST_VERDICTS = 4;

/** `engine_newPayloadV6` call the engine answered without a completed inclusion list verdict */
type PendingInclusionListVerdict = {
  blockHash: RootHex;
  newPayloadArgs: Parameters<IExecutionEngine["notifyNewPayload"]>;
};

export type ForkChoiceExecutionEngineModules = {
  forkChoice: IForkChoice;
  /** Recompute and switch the chain head, fork choice is already updated when this runs */
  recomputeHeadAfterELInvalidResponse: () => void;
  logger: Logger;
  metrics: Metrics | null;
};

/**
 * The only handle on the execution engine. Payloads are imported optimistically, so every engine verdict that can
 * change fork choice is applied here.
 */
export class ForkChoiceExecutionEngine {
  private readonly forkChoice: IForkChoice;
  private readonly recomputeHeadAfterELInvalidResponse: () => void;
  private readonly logger: Logger;
  private readonly metrics: Metrics | null;
  /**
   * Payloads imported while the engine could not complete execution validation, by beacon block root. The exact
   * call inputs are retained, a retry must not substitute a later inclusion list view.
   * Spec: https://github.com/ethereum/consensus-specs/pull/5698 heze/optimistic-sync.md#new-how-to-track-inclusion-list-satisfaction
   */
  private readonly pendingInclusionListVerdicts = new Map<RootHex, PendingInclusionListVerdict>();
  private retryingInclusionListVerdicts = false;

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
   * Keep the inputs of a heze `notifyNewPayload` call the engine answered SYNCING or ACCEPTED. The call is repeated
   * with the same inputs once the engine reports a VALID payload, to record the inclusion list verdict of `blockRoot`.
   */
  retainPendingInclusionListVerdict(
    blockRoot: RootHex,
    blockHash: RootHex,
    newPayloadArgs: Parameters<IExecutionEngine["notifyNewPayload"]>
  ): void {
    this.pendingInclusionListVerdicts.set(blockRoot, {blockHash, newPayloadArgs});
    pruneSetToMax(this.pendingInclusionListVerdicts, MAX_PENDING_INCLUSION_LIST_VERDICTS);
  }

  /**
   * Repeat the retained `engine_newPayloadV6` calls. To be called when the engine reported a VALID payload, which
   * it could not while the retained calls were made.
   */
  async retryPendingInclusionListVerdicts(): Promise<void> {
    if (this.retryingInclusionListVerdicts || this.pendingInclusionListVerdicts.size === 0) {
      return;
    }
    this.retryingInclusionListVerdicts = true;
    let verdictChanged = false;
    try {
      for (const [blockRoot, {blockHash, newPayloadArgs}] of Array.from(this.pendingInclusionListVerdicts)) {
        const block = this.forkChoice.getBlockHexAndBlockHash(blockRoot, blockHash);
        if (block === null || block.executionStatus === ExecutionStatus.Invalid) {
          this.pendingInclusionListVerdicts.delete(blockRoot);
          continue;
        }

        const result = await this.engine.notifyNewPayload(...newPayloadArgs);
        if (result.status !== ExecutionPayloadStatus.VALID && result.status !== ExecutionPayloadStatus.INVALID) {
          continue;
        }
        this.pendingInclusionListVerdicts.delete(blockRoot);

        let satisfied: boolean | null = false;
        if (result.status === ExecutionPayloadStatus.INVALID) {
          // The payload was imported optimistically, the verdict has to reach fork choice like any other INVALID
          this.invalidateExecutionPayloads(
            {
              executionStatus: ExecutionStatus.Invalid,
              latestValidExecHash: result.latestValidHash,
              invalidateFromBlockRoot: blockRoot,
              invalidateFromBlockHash: blockHash,
              judged: LVHInvalidJudged.FromBlock,
            },
            ExecutionInvalidSource.newPayload
          );
        } else {
          satisfied = result.inclusionListSatisfied ?? null;
          if (block.executionStatus === ExecutionStatus.Syncing) {
            const validated = this.forkChoice.validateLatestHash({
              executionStatus: ExecutionStatus.Valid,
              latestValidExecHash: blockHash,
              blockRoot,
            });
            if (!validated.applied) {
              this.logNotApplied(validated, {source: ExecutionInvalidSource.newPayload, blockRoot, blockHash});
            }
          }
        }
        if (satisfied === null) {
          // The engine validated the payload and still gave no verdict, asking again cannot change that
          this.logger.warn("Execution engine reported VALID without an inclusion list verdict", {blockRoot, blockHash});
          continue;
        }
        this.logger.verbose("Recorded inclusion list verdict of an optimistically imported payload", {
          blockRoot,
          blockHash,
          status: result.status,
          satisfied,
        });
        if (this.forkChoice.recordPayloadInclusionListSatisfaction(blockRoot, satisfied)) {
          verdictChanged = true;
        }
      }
    } finally {
      this.retryingInclusionListVerdicts = false;
    }

    if (verdictChanged) {
      this.recomputeHeadAfterELInvalidResponse();
    }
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

    if (result.payloadStatus.status === ExecutionPayloadStatus.INVALID) {
      if (payloadAttributes) {
        throw Error(`Invalid prepare payload, validationError=${result.payloadStatus.validationError ?? ""}`);
      }
      return null;
    }
    return result.payloadId;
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
      if (status === ExecutionPayloadStatus.VALID) {
        this.retryPendingInclusionListVerdicts().catch((e) => {
          this.logger.error("Error retrying pending inclusion list verdicts", {headBlockRoot, headBlockHash}, e);
        });
      }
    } catch (e) {
      this.logger.error("Error applying forkchoice update result", {headBlockRoot, headBlockHash, status}, e as Error);
    }
  }
}
