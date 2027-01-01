import {isForkPostIzar} from "@lodestar/params";
import {
  AttestationSignatureStats,
  DataAvailabilityStatus,
  ExecutionPayloadStatus,
  IBeaconStateView,
  StateHashTreeRootSource,
} from "@lodestar/state-transition";
import {ErrorAborted, Logger, byteArrayEquals} from "@lodestar/utils";
import {Metrics} from "../../metrics/index.js";
import {nextEventLoop} from "../../util/eventLoop.js";
import {SerializedCache} from "../../util/serializedCache.js";
import {BlockError, BlockErrorCode} from "../errors/index.js";
import {BlockProcessOpts} from "../options.js";
import type {OrbitVerification} from "../pq/telemetry/index.js";
import {ValidatorMonitor} from "../validatorMonitor.js";
import {IBlockInput} from "./blockInput/index.js";
import {ImportBlockOpts} from "./types.js";

/** Depend on the memory available to this node, not on the block, so they must not mark the block as invalid */
const NATIVE_ALLOCATION_ERRORS = new Set(["PoolExhausted", "OutOfMemory"]);

/**
 * Verifies 1 or more blocks are fully valid running the full state transition; from a linear sequence of blocks.
 *
 * - Advance state to block's slot - per_slot_processing()
 * - For each block:
 *   - STFN - per_block_processing()
 *   - Check state root matches
 *
 * `attestationSignatureStats` has an entry for each post state: null unless the transition verified the signatures
 * of an Izar block.
 */
export async function verifyBlocksStateTransitionOnly(
  preState0: IBeaconStateView,
  blocks: IBlockInput[],
  dataAvailabilityStatuses: DataAvailabilityStatus[],
  serializedCache: SerializedCache,
  logger: Logger,
  metrics: Metrics | null,
  validatorMonitor: ValidatorMonitor | null,
  signal: AbortSignal,
  opts: BlockProcessOpts & ImportBlockOpts,
  verifications?: Map<IBlockInput, OrbitVerification>
): Promise<{
  postStates: IBeaconStateView[];
  proposerBalanceDeltas: number[];
  verifyStateTime: number;
}> {
  const postStates: IBeaconStateView[] = [];
  const proposerBalanceDeltas: number[] = [];
  const recvToValLatency = Date.now() / 1000 - (opts.seenTimestampSec ?? Date.now() / 1000);

  for (let i = 0; i < blocks.length; i++) {
    const {validProposerSignature, validSignatures} = opts;
    const blockInput = blocks[i];
    const block = blockInput.getBlock();
    const preState = i === 0 ? preState0 : postStates[i - 1];
    const dataAvailabilityStatus = dataAvailabilityStatuses[i];

    // STFN - per_slot_processing() + per_block_processing()
    // NOTE: `regen.getPreState()` should have dialed forward the state already caching checkpoint states
    const useBlsBatchVerify = !opts?.disableBlsBatchVerify && !isForkPostIzar(blockInput.forkName);
    const verifySignatures = !useBlsBatchVerify && !validSignatures;
    const verification = verifications?.get(blockInput);
    const signatureStats: AttestationSignatureStats | null =
      verification !== undefined && verifySignatures && isForkPostIzar(blockInput.forkName)
        ? {inputSignatures: 0, freshVerifications: 0, started: null, finished: null}
        : null;
    let postState: IBeaconStateView;
    try {
      postState = preState.stateTransition(
        {block, ssz: serializedCache.get(block)},
        {
          // NOTE: Assume valid for now while sending payload to execution engine in parallel
          // Latter verifyBlocksInEpoch() will make sure that payload is indeed valid
          executionPayloadStatus: ExecutionPayloadStatus.valid,
          dataAvailabilityStatus,
          // false because it's verified below with better error typing
          verifyStateRoot: false,
          // if block is trusted don't verify proposer or op signature
          verifyProposer: verifySignatures && !validProposerSignature,
          verifySignatures,
          dontTransferCache: false,
          attestationSignatureStats: signatureStats ?? undefined,
        },
        {metrics: metrics?.stateTransition, validatorMonitor}
      );
    } catch (e) {
      verification?.close("error", signatureStats, e);
      if (NATIVE_ALLOCATION_ERRORS.has((e as {code?: string}).code ?? "")) {
        throw e;
      }
      throw new BlockError(block, {
        code: BlockErrorCode.PER_BLOCK_PROCESSING_ERROR,
        blockRoot: blocks[i].blockRootHex,
        error: e as Error,
      });
    }

    verification?.close("valid", signatureStats);

    const hashTreeRootTimer = metrics?.stateHashTreeRootTime.startTimer({
      source: StateHashTreeRootSource.blockTransition,
    });
    const stateRoot = postState.hashTreeRoot();
    hashTreeRootTimer?.();

    // Check state root matches
    if (!byteArrayEquals(block.message.stateRoot, stateRoot)) {
      throw new BlockError(block, {
        code: BlockErrorCode.INVALID_STATE_ROOT,
        root: postState.hashTreeRoot(),
        expectedRoot: block.message.stateRoot,
        preState,
        postState,
      });
    }

    postStates[i] = postState;

    // For metric block profitability
    const proposerIndex = block.message.proposerIndex;
    proposerBalanceDeltas[i] = postState.getBalance(proposerIndex) - preState.getBalance(proposerIndex);

    // If blocks are invalid in execution the main promise could resolve before this loop ends.
    // In that case stop processing blocks and return early.
    if (signal.aborted) {
      throw new ErrorAborted("verifyBlockStateTransitionOnly");
    }

    // this avoids keeping our node busy processing blocks
    if (i < blocks.length - 1) {
      await nextEventLoop();
    }
  }

  const verifyStateTime = Date.now();
  if (blocks.length === 1 && opts.seenTimestampSec !== undefined) {
    const slot = blocks[0].getBlock().message.slot;
    const recvToValidation = verifyStateTime / 1000 - opts.seenTimestampSec;
    const validationTime = recvToValidation - recvToValLatency;

    metrics?.gossipBlock.stateTransition.recvToValidation.observe(recvToValidation);
    metrics?.gossipBlock.stateTransition.validationTime.observe(validationTime);

    logger.debug("Verified block state transition", {slot, recvToValLatency, recvToValidation, validationTime});
  }

  return {postStates, proposerBalanceDeltas, verifyStateTime};
}
