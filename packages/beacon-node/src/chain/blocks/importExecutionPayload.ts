import {SerializedList} from "@chainsafe/ssz";
import {routes} from "@lodestar/api";
import {
  ExecutionStatus,
  ForkChoiceError,
  ForkChoiceErrorCode,
  InvalidBlockCode,
  LVHInvalidJudged,
  PayloadExecutionStatus,
  PayloadStatus,
  getFinalizedExecutionBlockHash,
  getSafeExecutionBlockHash,
} from "@lodestar/fork-choice";
import {INCLUSION_LIST_COMMITTEE_SIZE, isForkPostHeze} from "@lodestar/params";
import {DataAvailabilityStatus, computeEpochAtSlot, isStatePostGloas} from "@lodestar/state-transition";
import {RootHex, heze} from "@lodestar/types";
import {isErrorAborted, toRootHex} from "@lodestar/utils";
import {ExecutionPayloadStatus, IExecutionEngine, InclusionListCheck} from "../../execution/index.js";
import {getShufflingDependentRoot} from "../../util/dependentRoot.js";
import {isQueueErrorAborted} from "../../util/queue/index.js";
import {BeaconChain} from "../chain.js";
import {ExecutionInvalidSource} from "../forkChoice/index.js";
import {RegenCaller} from "../regen/interface.js";
import {PayloadEnvelopeInput} from "../seenCache/seenPayloadEnvelopeInput.js";
import {PayloadEnvelopeInputSource} from "./payloadEnvelopeInput/index.js";
import {ImportPayloadOpts} from "./types.js";
import {
  verifyExecutionPayloadEnvelope,
  verifyExecutionPayloadEnvelopeSignature,
} from "./verifyExecutionPayloadEnvelope.js";

const EVENTSTREAM_EMIT_RECENT_EXECUTION_PAYLOAD_SLOTS = 64;

export enum PayloadErrorCode {
  EXECUTION_ENGINE_INVALID = "PAYLOAD_ERROR_EXECUTION_ENGINE_INVALID",
  EXECUTION_ENGINE_ERROR = "PAYLOAD_ERROR_EXECUTION_ENGINE_ERROR",
  BLOCK_NOT_IN_FORK_CHOICE = "PAYLOAD_ERROR_BLOCK_NOT_IN_FORK_CHOICE",
  BLOCK_EXECUTION_INVALID = "PAYLOAD_ERROR_BLOCK_EXECUTION_INVALID",
  MISS_BLOCK_STATE = "PAYLOAD_ERROR_MISS_BLOCK_STATE",
  ENVELOPE_VERIFICATION_ERROR = "PAYLOAD_ERROR_ENVELOPE_VERIFICATION_ERROR",
  INVALID_SIGNATURE = "PAYLOAD_ERROR_INVALID_SIGNATURE",
  DATA_UNAVAILABLE = "PAYLOAD_ERROR_DATA_UNAVAILABLE",
}

export type PayloadErrorType =
  | {
      code: PayloadErrorCode.EXECUTION_ENGINE_INVALID;
      execStatus: ExecutionPayloadStatus;
      errorMessage: string;
    }
  | {
      code: PayloadErrorCode.EXECUTION_ENGINE_ERROR;
      execStatus: ExecutionPayloadStatus;
      errorMessage: string;
    }
  | {
      code: PayloadErrorCode.BLOCK_NOT_IN_FORK_CHOICE;
      blockRootHex: string;
    }
  | {
      code: PayloadErrorCode.BLOCK_EXECUTION_INVALID;
      blockRootHex: string;
    }
  | {
      code: PayloadErrorCode.MISS_BLOCK_STATE;
      blockRootHex: string;
    }
  | {
      code: PayloadErrorCode.ENVELOPE_VERIFICATION_ERROR;
      message: string;
    }
  | {
      code: PayloadErrorCode.INVALID_SIGNATURE;
    }
  | {
      code: PayloadErrorCode.DATA_UNAVAILABLE;
    };

export class PayloadError extends Error {
  constructor(
    readonly payloadInput: PayloadEnvelopeInput,
    readonly type: PayloadErrorType,
    message?: string
  ) {
    super(message ?? type.code);
  }
}

function toForkChoiceExecutionStatus(status: ExecutionPayloadStatus): PayloadExecutionStatus {
  switch (status) {
    case ExecutionPayloadStatus.VALID:
      return ExecutionStatus.Valid;
    case ExecutionPayloadStatus.SYNCING:
    case ExecutionPayloadStatus.ACCEPTED:
      return ExecutionStatus.Syncing;
    default:
      throw new Error(`Unexpected execution payload status for fork choice: ${status}`);
  }
}

/**
 * Import an execution payload envelope after all data is available.
 *
 * The envelope is only verified here, no state mutation. State effects from the payload
 * are applied on the next block via processParentExecutionPayload.
 *
 * The DA wait must have run upstream (range sync awaits DA in `verifyBlocksInEpoch` for the
 * whole segment; the gossip / API / unknown-payload sync path waits in `PayloadEnvelopeProcessor`
 * before the import is queued).
 *
 * Steps:
 * 1. Emit `execution_payload_available` event for payload attestation
 * 2. Get the ProtoBlock from fork choice
 * 3. Regenerate state for envelope verification
 * 4. Verify envelope (fields against state, signature, and EL in parallel where possible)
 * 5. Persist verified payload envelope to hot DB (waits for write-queue space for backpressure)
 * 6. Update fork choice (transitions the block's PENDING variant to FULL) and emit head events if the head changed
 * 7. Queue notifyForkchoiceUpdate to engine api
 * 8. Record metrics for payload envelope and column sources
 * 9. Emit `execution_payload` event
 */
export async function importExecutionPayload(
  this: BeaconChain,
  payloadInput: PayloadEnvelopeInput,
  dataAvailabilityStatus: DataAvailabilityStatus,
  opts: ImportPayloadOpts = {}
): Promise<void> {
  const signedEnvelope = payloadInput.getPayloadEnvelope();
  const envelope = signedEnvelope.message;
  const slot = envelope.payload.slotNumber;
  const blockRootHex = payloadInput.blockRootHex;
  const blockHashHex = payloadInput.getBlockHashHex();
  const fork = this.config.getForkName(slot);

  // 1. Emit `execution_payload_available` event at the start of import. At this point the
  // payload input is already complete, so the payload and required data are available for
  // payload attestation. This event only signals availability (not validity), so we can emit
  // it before getting a response from the EL on whether the payload is valid or not.
  if (this.clock.currentSlot - slot < EVENTSTREAM_EMIT_RECENT_EXECUTION_PAYLOAD_SLOTS) {
    this.emitter.emit(routes.events.EventType.executionPayloadAvailable, {
      slot,
      blockRoot: blockRootHex,
    });
  }

  // 2. Get ProtoBlock for parent root lookup
  const protoBlock = this.forkChoice.getBlockHexDefaultStatus(blockRootHex);
  if (!protoBlock) {
    throw new PayloadError(payloadInput, {
      code: PayloadErrorCode.BLOCK_NOT_IN_FORK_CHOICE,
      blockRootHex,
    });
  }
  // The payload chain this block builds on was invalidated, a VALID verdict here would contradict it
  if (protoBlock.executionStatus === ExecutionStatus.Invalid) {
    throw new PayloadError(payloadInput, {
      code: PayloadErrorCode.BLOCK_EXECUTION_INVALID,
      blockRootHex,
    });
  }

  // 3. Regenerate state for envelope verification
  const blockState = await this.regen
    .getBlockSlotState(protoBlock, protoBlock.slot, {dontTransferCache: true}, RegenCaller.importExecutionPayload)
    .catch(() =>
      // only happen at the 1st batch of skipped slot checkpoint sync
      this.regen.getClosestHeadState(protoBlock)
    );

  if (blockState == null) {
    throw new PayloadError(payloadInput, {
      code: PayloadErrorCode.MISS_BLOCK_STATE,
      blockRootHex: protoBlock.blockRoot,
    });
  }
  if (!isStatePostGloas(blockState)) {
    throw new PayloadError(payloadInput, {
      code: PayloadErrorCode.ENVELOPE_VERIFICATION_ERROR,
      message: `Expected gloas+ state for payload import, got fork=${blockState.forkName}`,
    });
  }

  // 4. Verify envelope fields against state first to fail fast before the EL + BLS work.
  // When validSignature is true, gossip/API has already verified both the signature and the
  // executionRequestsRoot, so we skip those checks here.
  try {
    verifyExecutionPayloadEnvelope(this.config, blockState, envelope, {
      verifyExecutionRequestsRoot: !opts.validSignature,
    });
  } catch (e) {
    throw new PayloadError(
      payloadInput,
      {
        code: PayloadErrorCode.ENVELOPE_VERIFICATION_ERROR,
        message: (e as Error).message,
      },
      `Envelope verification error: ${(e as Error).message}`
    );
  }

  // Timely inclusion lists of the preceding slot, keyed by that slot's dependent root on the block's branch and
  // resolved from the parent, which is at or before that slot. Gossip validation only accepts lists whose dependent
  // block is in fork choice, so a dependent root fork choice cannot resolve (below the anchor after checkpoint sync)
  // keys no stored list
  // Decided by the fork of the envelope, the state can be past its block's slot and across the heze boundary
  let inclusionListCheck: InclusionListCheck | undefined;
  if (isForkPostHeze(fork)) {
    const inclusionListSlot = protoBlock.slot - 1;
    let dependentRoot: RootHex | null = null;
    const parentBlock = this.forkChoice.getBlockHexDefaultStatus(protoBlock.parentRoot);
    if (parentBlock !== null) {
      try {
        dependentRoot = getShufflingDependentRoot(
          this.forkChoice,
          computeEpochAtSlot(inclusionListSlot),
          computeEpochAtSlot(parentBlock.slot),
          parentBlock
        );
      } catch (e) {
        this.logger.debug(
          "Inclusion list dependent root not in fork choice, importing payload without lists",
          {slot, root: blockRootHex},
          e as Error
        );
      }
    }
    inclusionListCheck = {
      inclusionLists:
        dependentRoot === null
          ? Array.from({length: INCLUSION_LIST_COMMITTEE_SIZE}, () => SerializedList.empty())
          : this.inclusionListStore.getInclusionLists(inclusionListSlot, dependentRoot, true),
      omissionClaims: (envelope as heze.ExecutionPayloadEnvelope).omissionClaims,
    };
  }

  // 4a. Run EL and signature verification in parallel
  const logCtx = {slot, root: blockRootHex, executionBlock: envelope.payload.blockNumber};
  this.logger.debug("Call engine api newPayload", logCtx);
  const verifyStartSec = Date.now() / 1000;
  // From heze the engine validates the payload and checks the inclusion list constraints in this one call
  const newPayloadArgs: Parameters<IExecutionEngine["notifyNewPayload"]> = [
    fork,
    envelope.payload,
    payloadInput.getVersionedHashes(),
    envelope.parentBeaconBlockRoot,
    envelope.executionRequests,
    inclusionListCheck,
  ];
  const [execResult, signatureValid] = await Promise.all([
    this.executionEngine.notifyNewPayload(...newPayloadArgs),

    opts.validSignature === true
      ? Promise.resolve(true)
      : verifyExecutionPayloadEnvelopeSignature(
          this.config,
          blockState,
          signedEnvelope,
          payloadInput.proposerIndex,
          this.bls
        ),
  ]);
  this.logger.debug("Receive engine api newPayload result", {...logCtx, status: execResult.status});
  this.metrics?.engineNotifyNewPayloadResult.inc({result: execResult.status});

  // 4b. Check signature verification result
  if (!signatureValid) {
    throw new PayloadError(payloadInput, {code: PayloadErrorCode.INVALID_SIGNATURE});
  }

  // 4c. Handle EL response
  switch (execResult.status) {
    case ExecutionPayloadStatus.VALID:
      break;

    case ExecutionPayloadStatus.INVALID: {
      // An LVH above the parent means the payload chain this block builds on is invalid too. The rejected payload
      // itself never enters fork choice, so an LVH equal to the parent hash changes nothing
      const parentHashHex = toRootHex(envelope.payload.parentHash);
      if (execResult.latestValidHash !== null && execResult.latestValidHash !== parentHashHex) {
        this.executionEngine.invalidateExecutionPayloads(
          {
            executionStatus: ExecutionStatus.Invalid,
            latestValidExecHash: execResult.latestValidHash,
            invalidateFromBlockRoot: protoBlock.parentRoot,
            invalidateFromBlockHash: parentHashHex,
            judged: LVHInvalidJudged.ChildPayload,
          },
          ExecutionInvalidSource.newPayload,
          {slot, root: blockRootHex, payloadBlockHash: blockHashHex}
        );
      }
      throw new PayloadError(payloadInput, {
        code: PayloadErrorCode.EXECUTION_ENGINE_INVALID,
        execStatus: execResult.status,
        errorMessage: execResult.validationError ?? "",
      });
    }

    case ExecutionPayloadStatus.ACCEPTED:
    case ExecutionPayloadStatus.SYNCING:
      break;

    case ExecutionPayloadStatus.INVALID_BLOCK_HASH:
    case ExecutionPayloadStatus.ELERROR:
    case ExecutionPayloadStatus.UNAVAILABLE:
      throw new PayloadError(payloadInput, {
        code: PayloadErrorCode.EXECUTION_ENGINE_ERROR,
        execStatus: execResult.status,
        errorMessage: execResult.validationError ?? "",
      });
  }

  const {source, seenTimestampSec} = payloadInput.getPayloadEnvelopeSource();
  if (execResult.status === ExecutionPayloadStatus.VALID && source === PayloadEnvelopeInputSource.gossip) {
    const nowSec = Date.now() / 1000;
    this.metrics?.gossipExecutionPayloadEnvelope.executionPayload.recvToValidation.observe(nowSec - seenTimestampSec);
    // same metric as pre-gloas, it tracks EL verification time regardless of fork
    this.metrics?.gossipBlock.executionPayload.validationTime.observe(nowSec - verifyStartSec);
  }

  // 5. Persist payload envelope to hot DB. Wait for write-queue space here to apply backpressure
  // on the import pipeline during sync, then perform the write asynchronously to avoid blocking.
  await this.unfinalizedPayloadEnvelopeWrites.waitForSpace();
  this.unfinalizedPayloadEnvelopeWrites.push(payloadInput).catch((e) => {
    if (!isQueueErrorAborted(e)) {
      this.logger.error(
        "Error pushing payload envelope to unfinalized write queue",
        {slot, blockRoot: blockRootHex},
        e as Error
      );
    }
  });

  // A VALID payload that does not satisfy the inclusion list constraints is still imported, fork choice
  // only records the verdict so should_extend_payload moves the head to the EMPTY variant, which the next
  // proposer builds on.
  // Recorded before the payload enters fork choice. A VALID response must carry a verdict. For an
  // optimistically imported payload the verdict stays pending, which does not permit extending the payload,
  // until the engine validates it. A VALID response without a verdict violates the engine API. Only a
  // completed verdict counts as satisfaction, so such a payload stays pending and is not extended either
  if (inclusionListCheck !== undefined) {
    let satisfied: boolean | null = null;
    if (execResult.status === ExecutionPayloadStatus.VALID) {
      if (execResult.inclusionListSatisfied == null) {
        this.logger.warn(
          "Execution engine reported VALID without an inclusion list verdict, not extending the payload",
          logCtx
        );
      }
      satisfied = execResult.inclusionListSatisfied ?? null;
    }
    this.forkChoice.recordPayloadInclusionListSatisfaction(blockRootHex, satisfied);
    if (satisfied !== true) {
      this.logger.verbose("Payload not recorded as satisfying the inclusion list constraints", {
        ...logCtx,
        blockHash: blockHashHex,
        status: execResult.status,
        satisfied,
        inclusionLists: inclusionListCheck.inclusionLists.filter((list) => list.length > 0).length,
        omissionClaims: inclusionListCheck.omissionClaims.length,
      });
    }
  }

  // 6. Update fork choice, transitions the block's PENDING variant to FULL
  const execStatus = toForkChoiceExecutionStatus(execResult.status);
  const prevHead = this.forkChoice.getHead();
  try {
    this.forkChoice.onExecutionPayload(
      blockRootHex,
      blockHashHex,
      envelope.payload.blockNumber,
      envelope.payload.gasLimit,
      execStatus,
      dataAvailabilityStatus
    );
  } catch (e) {
    // The payload chain can be invalidated by a forkchoiceUpdated verdict while the engine was awaited
    if (
      e instanceof ForkChoiceError &&
      e.type.code === ForkChoiceErrorCode.INVALID_BLOCK &&
      e.type.err.code === InvalidBlockCode.PARENT_EXECUTION_INVALID
    ) {
      throw new PayloadError(payloadInput, {code: PayloadErrorCode.BLOCK_EXECUTION_INVALID, blockRootHex});
    }
    throw e;
  }
  const head = this.forkChoice.getHead();
  this.emitHeadEvents(prevHead, head);
  if (head.blockRoot !== prevHead.blockRoot) {
    this.onHeadChanged(prevHead, head);
  }

  if (inclusionListCheck !== undefined) {
    if (execResult.status === ExecutionPayloadStatus.VALID) {
      this.executionEngine.retryPendingInclusionListVerdicts().catch((e) => {
        this.logger.error("Error retrying pending inclusion list verdicts", logCtx, e as Error);
      });
    } else {
      this.executionEngine.retainPendingInclusionListVerdict(blockRootHex, blockHashHex, newPayloadArgs);
    }
  }

  // 7. Queue notifyForkchoiceUpdate to engine api
  if (
    !this.opts.disableImportExecutionFcU &&
    blockRootHex === head.blockRoot &&
    head.payloadStatus === PayloadStatus.FULL &&
    // Skip a payload that does not satisfy the inclusion list constraints, fork choice keeps the EMPTY
    // variant as head and the next prepare fcU keeps the engine on the parent payload. A payload with a
    // pending verdict is still sent, the engine needs it as its sync target
    this.forkChoice.getPayloadInclusionListSatisfaction(blockRootHex) !== false
  ) {
    const safeBlockHash = getSafeExecutionBlockHash(this.forkChoice, this.logger);
    const finalizedBlockHash = getFinalizedExecutionBlockHash(this.forkChoice);
    this.executionEngine
      .notifyForkchoiceUpdate(fork, blockRootHex, blockHashHex, safeBlockHash, finalizedBlockHash)
      .catch((e) => {
        if (!isErrorAborted(e) && !isQueueErrorAborted(e)) {
          this.logger.error("Error pushing notifyForkchoiceUpdate()", {blockHashHex, finalizedBlockHash}, e);
        }
      });
  }

  // 8. Record metrics for payload envelope and column sources
  const delaySec = this.clock.secFromSlot(slot);
  this.metrics?.importPayload.elapsedTimeTillImported.observe(
    {source: payloadInput.getPayloadEnvelopeSource().source},
    delaySec
  );
  for (const {source} of payloadInput.getSampledColumnsWithSource()) {
    this.metrics?.importPayload.columnsBySource.inc({source});
  }

  // 9. Emit event after payload is fully verified and imported to fork choice, only for recent enough payloads
  if (this.clock.currentSlot - slot < EVENTSTREAM_EMIT_RECENT_EXECUTION_PAYLOAD_SLOTS) {
    this.emitter.emit(routes.events.EventType.executionPayload, {
      slot,
      builderIndex: envelope.builderIndex,
      blockHash: blockHashHex,
      blockRoot: blockRootHex,
      executionOptimistic: execStatus === ExecutionStatus.Syncing,
    });
  }

  this.logger.verbose("Execution payload imported", {
    slot,
    builderIndex: envelope.builderIndex,
    blockRoot: blockRootHex,
    blockHash: blockHashHex,
    delaySec,
  });
}
