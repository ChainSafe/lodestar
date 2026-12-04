import {ChainForkConfig} from "@lodestar/config";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {Logger, pruneSetToMax} from "@lodestar/utils";
import {BLOB_AND_PROOF_V2_RPC_BYTES} from "../execution/engine/types.js";
import {IExecutionEngine} from "../execution/index.js";
import {Metrics} from "../metrics/metrics.js";
import {DataColumnEngineResult, getDataColumnSidecarsFromExecution} from "../util/execution.js";
import {IBlockInput, isBlockInputColumns} from "./blocks/blockInput/index.js";
import {PayloadEnvelopeInput} from "./blocks/payloadEnvelopeInput/index.js";
import {ChainEventEmitter} from "./emitter.js";
import {SeenDataColumnSidecars} from "./seenCache/seenDataColumnSidecars.js";

/** A `null` answer only changes if the EL receives the transactions later, so retries are few and spaced out */
export const MAX_GET_BLOBS_ATTEMPTS = 3;
export const GET_BLOBS_RETRY_INTERVAL_MS = 1000;
const MAX_TRACKED_BLOCK_ROOTS = 64;

export type GetBlobsTrackerInit = {
  logger: Logger;
  executionEngine: Pick<IExecutionEngine, "getBlobs" | "getBlobsV4" | "supportsGetBlobsV4">;
  emitter: ChainEventEmitter;
  seenDataColumnSidecars: SeenDataColumnSidecars;
  metrics: Metrics | null;
  config: ChainForkConfig;
};

/**
 * Tracks getBlobs calls to the execution engine to avoid duplicate and multiple in-flight calls
 */
export class GetBlobsTracker {
  logger: Logger;
  executionEngine: Pick<IExecutionEngine, "getBlobs" | "getBlobsV4" | "supportsGetBlobsV4">;
  emitter: ChainEventEmitter;
  seenDataColumnSidecars: SeenDataColumnSidecars;
  metrics: Metrics | null;
  config: ChainForkConfig;
  activeReconstructions = new Set<string>();
  failedAttempts = new Map<string, {count: number; lastAttemptMs: number; retryTimer?: NodeJS.Timeout}>();
  pendingTriggers = new Set<string>();
  // Preallocate buffers for getBlobsV2 RPC calls
  // See https://github.com/ChainSafe/lodestar/pull/8282 for context
  blobsAndProofsBuffers: {buffers: Uint8Array[]; inUse: boolean}[] = [];

  constructor(init: GetBlobsTrackerInit) {
    this.logger = init.logger;
    this.executionEngine = init.executionEngine;
    this.emitter = init.emitter;
    this.seenDataColumnSidecars = init.seenDataColumnSidecars;
    this.metrics = init.metrics;
    this.config = init.config;
  }

  triggerGetBlobs(input: IBlockInput | PayloadEnvelopeInput): void {
    if (!(input instanceof PayloadEnvelopeInput) && !isBlockInputColumns(input)) {
      return;
    }

    if (this.activeReconstructions.has(input.blockRootHex)) {
      this.pendingTriggers.add(input.blockRootHex);
      return;
    }

    const failed = this.failedAttempts.get(input.blockRootHex);
    if (failed) {
      if (failed.count >= MAX_GET_BLOBS_ATTEMPTS) {
        return;
      }
      const waitMs = GET_BLOBS_RETRY_INTERVAL_MS - (Date.now() - failed.lastAttemptMs);
      if (waitMs > 0) {
        // Columns tend to arrive in one burst, so keep a single trailing retry instead of relying on a later trigger
        failed.retryTimer ??= setTimeout(() => {
          failed.retryTimer = undefined;
          if (this.failedAttempts.get(input.blockRootHex) === failed && !input.hasAllData()) {
            this.triggerGetBlobs(input);
          }
        }, waitMs).unref();
        return;
      }
    }

    let freeIndex = this.blobsAndProofsBuffers.findIndex(({inUse}) => !inUse);
    if (freeIndex === -1) {
      freeIndex = this.blobsAndProofsBuffers.length;
      this.blobsAndProofsBuffers[freeIndex] = {inUse: false, buffers: []};
    }

    const maxBlobs = this.config.getMaxBlobsPerBlock(computeEpochAtSlot(input.slot));
    // double check that there is enough pre-allocated space (blob schedule may have changed since the last use)
    const timer = this.metrics?.peerDas.getBlobsV2PreAllocationTime.startTimer();
    for (let i = 0; i < maxBlobs; i++) {
      if (this.blobsAndProofsBuffers[freeIndex].buffers[i] === undefined) {
        this.blobsAndProofsBuffers[freeIndex].buffers[i] = new Uint8Array(BLOB_AND_PROOF_V2_RPC_BYTES);
      }
    }
    timer?.();

    this.activeReconstructions.add(input.blockRootHex);
    this.blobsAndProofsBuffers[freeIndex].inUse = true;
    const logCtx = {slot: input.slot, root: input.blockRootHex};
    this.logger.verbose("Trigger getBlobs for block", logCtx);
    let requestFailed = false;
    // The request is sent right away, before block processing issues newPayload: ELs that drop a
    // transaction's blobs once the payload is validated can only answer a request that gets there first
    getDataColumnSidecarsFromExecution(
      this.config,
      this.executionEngine,
      this.emitter,
      this.seenDataColumnSidecars,
      input,
      this.metrics,
      this.blobsAndProofsBuffers[freeIndex].buffers
    )
      .then((result) => {
        this.logger.debug("getBlobs result for block", {...logCtx, result});
        this.metrics?.dataColumns.dataColumnEngineResult.inc({result});
        if (result === DataColumnEngineResult.NullResponse) {
          requestFailed = true;
          this.recordFailedAttempt(input.blockRootHex);
        }
      })
      .catch((error) => {
        this.logger.debug("Error during getBlobs for block", logCtx, error as Error);
        this.metrics?.dataColumns.dataColumnEngineResult.inc({result: DataColumnEngineResult.Failed});
        requestFailed = true;
        this.recordFailedAttempt(input.blockRootHex);
      })
      .finally(() => {
        this.logger.verbose("Completed getBlobs for block", logCtx);
        this.activeReconstructions.delete(input.blockRootHex);
        this.blobsAndProofsBuffers[freeIndex].inUse = false;
        this.retryPendingTrigger(input, requestFailed);
      });
  }

  private retryPendingTrigger(input: IBlockInput | PayloadEnvelopeInput, requestFailed: boolean): void {
    // Triggers dropped while the request was in flight re-enter once it failed, the attempt that was just
    // recorded makes this arm the trailing retry instead of sending another request right away.
    // Post-gloas only the bid triggers a request, so every failed attempt re-enters to arm its own retry
    const hadPendingTrigger = this.pendingTriggers.delete(input.blockRootHex);
    if (requestFailed && (hadPendingTrigger || input instanceof PayloadEnvelopeInput)) {
      this.triggerGetBlobs(input);
    }
  }

  private recordFailedAttempt(blockRootHex: string): void {
    const failed = this.failedAttempts.get(blockRootHex);
    clearTimeout(failed?.retryTimer);
    this.failedAttempts.set(blockRootHex, {count: (failed?.count ?? 0) + 1, lastAttemptMs: Date.now()});
    pruneSetToMax(this.failedAttempts, MAX_TRACKED_BLOCK_ROOTS);
  }
}
