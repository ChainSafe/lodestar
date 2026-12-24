import {PayloadStatus} from "@lodestar/fork-choice";
import {ForkAll} from "@lodestar/params";
import {DataAvailabilityStatus, computeEpochAtSlot} from "@lodestar/state-transition";
import {SignedBeaconBlock, Slot} from "@lodestar/types";
import {isErrorAborted} from "@lodestar/utils";
import {Metrics} from "../../metrics/metrics.js";
import {nextEventLoop} from "../../util/eventLoop.js";
import {JobItemQueue, QueueError, isQueueErrorAborted} from "../../util/queue/index.js";
import type {BeaconChain} from "../chain.js";
import {BlockError, BlockErrorCode, isBlockErrorAborted} from "../errors/index.js";
import {ExecutionInvalidSource, ForkchoiceCaller} from "../forkChoice/index.js";
import {BlockProcessOpts} from "../options.js";
import type {ClGossipAttempt, ClJobAttempts, ClJobRetries} from "../pq/telemetry/cl.js";
import {IBlockInput} from "./blockInput/types.js";
import {importBlock, importsBlockAttestations} from "./importBlock.js";
import {PayloadError, importExecutionPayload} from "./importExecutionPayload.js";
import {PayloadEnvelopeInput} from "./payloadEnvelopeInput/payloadEnvelopeInput.js";
import {FullyVerifiedBlock, ImportBlockOpts, ProcessBlocksResult} from "./types.js";
import {OrphanedPayloadEnvelope, assertLinearChainSegment} from "./utils/chainSegment.js";
import {verifyBlocksInEpoch} from "./verifyBlock.js";
import {verifyBlocksSanityChecks} from "./verifyBlocksSanityChecks.js";
import {verifyPayloadsDataAvailability} from "./verifyPayloadsDataAvailability.js";

export {AttestationImportOpt, type ImportBlockOpts} from "./types.js";

const QUEUE_MAX_LENGTH = 256;

type BlocksJob = [
  IBlockInput[],
  Map<Slot, PayloadEnvelopeInput> | null,
  ImportBlockOpts,
  ClJobAttempts | undefined,
  ClJobRetries | undefined,
];

/**
 * BlockProcessor processes block jobs in a queued fashion, one after the other.
 */
export class BlockProcessor {
  readonly jobQueue: JobItemQueue<BlocksJob, ProcessBlocksResult>;

  constructor(
    private readonly chain: BeaconChain,
    metrics: Metrics | null,
    opts: BlockProcessOpts,
    signal: AbortSignal
  ) {
    this.jobQueue = new JobItemQueue<BlocksJob, ProcessBlocksResult>(
      (job, payloadEnvelopes, importOpts, clAttempts, clRetries) => {
        return processBlocks.call(chain, job, payloadEnvelopes, {...opts, ...importOpts}, clAttempts, clRetries);
      },
      {maxLength: QUEUE_MAX_LENGTH, noYieldIfOneItem: true, signal},
      metrics?.blockProcessorQueue ?? undefined
    );
  }

  async processBlocksJob(
    job: IBlockInput[],
    payloadEnvelopes: Map<Slot, PayloadEnvelopeInput> | null,
    opts: ImportBlockOpts = {}
  ): Promise<ProcessBlocksResult> {
    const cl = this.chain.clTelemetry;
    const retries = cl?.blockRetries(job) ?? new Map<IBlockInput, ClGossipAttempt>();
    try {
      const result = this.jobQueue.push(job, payloadEnvelopes, opts, cl?.jobAttempts(job, retries), retries);
      for (const retry of retries.values()) retry.onQueued(null);
      return await result;
    } catch (e) {
      // processBlocks throws no QueueError of its own, this is the queue refusing the job
      if (e instanceof QueueError) {
        // A retry the queue took already is not refused by a later abort of it
        for (const retry of retries.values()) retry.onQueued(isQueueErrorAborted(e) ? "shutdown" : "queue_full");
        cl?.blocksNotImported(job, e, (root) => this.chain.forkChoice.hasBlockHex(root), retries);
      }
      throw e;
    }
  }
}

/**
 * Validate and process a block
 *
 * The only effects of running this are:
 * - forkChoice update, in the case of a valid block
 * - various events emitted: checkpoint, forkChoice:*, head, block, error:block
 * - (state cache update, from state regeneration)
 *
 * All other effects are provided by downstream event handlers
 */
export async function processBlocks(
  this: BeaconChain,
  blocks: IBlockInput[],
  payloadEnvelopes: Map<Slot, PayloadEnvelopeInput> | null,
  opts: BlockProcessOpts & ImportBlockOpts,
  clAttempts?: ClJobAttempts,
  clRetries?: ClJobRetries
): Promise<ProcessBlocksResult> {
  const emptyResult: ProcessBlocksResult = {orphaned: [], skipped: false};
  if (blocks.length === 0) {
    return emptyResult; // TODO: or throw?
  }

  const verifications = this.orbitTelemetry?.verifications(
    blocks,
    this.clTelemetry,
    clAttempts,
    opts.retainsUnknownParent
  );
  this.clTelemetry?.blocksValidating(blocks, clRetries);
  let blocksToImport = blocks;
  if (payloadEnvelopes !== null) {
    // The ancestors of an unfinalized anchor are in fork choice without a state, their payloads can't be imported
    payloadEnvelopes = new Map(payloadEnvelopes);
    for (const {slot, blockRootHex} of payloadEnvelopes.values()) {
      if (slot < this.anchorStateLatestBlockSlot) {
        payloadEnvelopes.delete(slot);
        // never validated, drop it from the shared cache so it is not served to peers
        this.seenPayloadEnvelopeInputCache.remove(blockRootHex);
      }
    }
  }

  try {
    const {relevantBlocks, parentSlots, parentBlock} = verifyBlocksSanityChecks(this, blocks, payloadEnvelopes, opts);
    blocksToImport = relevantBlocks;
    for (const [blockInput, verification] of verifications ?? []) {
      if (!relevantBlocks.includes(blockInput)) verification.discard();
    }

    // No relevant blocks, skip verifyBlocksInEpoch()
    if (relevantBlocks.length === 0 || parentBlock === null) {
      // parentBlock can only be null if relevantBlocks are empty
      return await importPayloadEnvelopesOfKnownBlocks.call(this, payloadEnvelopes, opts);
    }

    const {warnings: orphanedPayloads} = assertLinearChainSegment(
      this.config,
      relevantBlocks,
      payloadEnvelopes,
      parentBlock
    );
    // Orphaned payloads of recent blocks are still imported, a reorg of the child could make the payload canonical
    // again and later blocks build on it. Older ones are skipped: without the block attestations the orphaned FULL
    // variant has no descendants and ties at zero weight with the EMPTY variant carrying the chain, the payload
    // status tiebreaker then picks FULL and parks the head there.
    const blockEpoch = computeEpochAtSlot(relevantBlocks[0].getBlock().message.slot);
    const importsAttestations = importsBlockAttestations(opts, blockEpoch, this.clock.currentEpoch);
    const skipped = orphanedPayloads != null && payloadEnvelopes !== null && !importsAttestations;
    let payloadEnvelopesToImport = payloadEnvelopes;
    if (skipped) {
      payloadEnvelopesToImport = new Map(payloadEnvelopes);
      for (const orphaned of orphanedPayloads ?? []) {
        payloadEnvelopesToImport.delete(orphaned.slot);
        // never validated, drop it from the shared cache so it is not served to peers, by-root sync reloads the
        // entry from db if the payload is ever needed
        this.seenPayloadEnvelopeInputCache.remove(orphaned.payloadEnvelopeInput.blockRootHex);
      }
    }

    // Fully verify a block to be imported immediately after. Does not produce any side-effects besides adding intermediate
    // states in the state cache through regen.
    const {
      postStates,
      blockDAStatuses,
      payloadDAStatuses,
      proposerBalanceDeltas,
      segmentExecStatus,
      indexedAttestationsByBlock,
    } = await verifyBlocksInEpoch.call(
      this,
      parentBlock,
      relevantBlocks,
      payloadEnvelopesToImport,
      opts,
      verifications
    );

    // If segmentExecStatus has lvhForkchoice then, the entire segment should be invalid
    // and we need to further propagate
    if (segmentExecStatus.execAborted !== null) {
      if (segmentExecStatus.invalidSegmentLVH !== undefined) {
        this.executionEngine.invalidateExecutionPayloads(
          segmentExecStatus.invalidSegmentLVH,
          ExecutionInvalidSource.blockSegment
        );
      }
      throw segmentExecStatus.execAborted.execError;
    }
    this.clTelemetry?.blocksVerified(relevantBlocks, clRetries);

    for (const blockInput of relevantBlocks) {
      const block = blockInput.getBlock().message;
      this.seenBlockProposers.add(block.slot, block.proposerIndex, blockInput.blockRootHex);
    }

    const {executionStatuses} = segmentExecStatus;
    const verifiedBlocksBySlot = new Map<Slot, FullyVerifiedBlock>();
    for (let i = 0; i < relevantBlocks.length; i++) {
      const block = relevantBlocks[i];
      verifiedBlocksBySlot.set(block.getBlock().message.slot, {
        blockInput: block,
        postState: postStates[i],
        parentBlockSlot: parentSlots[i],
        executionStatus: executionStatuses[i],
        // start supporting optimistic syncing/processing
        dataAvailabilityStatus: blockDAStatuses[i],
        proposerBalanceDelta: proposerBalanceDeltas[i],
        indexedAttestations: indexedAttestationsByBlock[i],
        // TODO: Make this param mandatory and capture in gossip
        seenTimestampSec: opts.seenTimestampSec ?? Date.now() / 1000,
      });
    }

    const slotSet = new Set<Slot>(blocks.map((b) => b.getBlock().message.slot));
    if (payloadEnvelopesToImport) {
      for (const slot of payloadEnvelopesToImport.keys()) slotSet.add(slot);
    }
    const slots = Array.from(slotSet).sort((a, b) => a - b);
    for (const slot of slots) {
      const fullyVerifiedBlock = verifiedBlocksBySlot.get(slot);
      if (fullyVerifiedBlock !== undefined) {
        // TODO: Consider batching importBlock too if it takes significant time
        await importBlock.call(this, fullyVerifiedBlock, opts);
      }

      // PayloadEnvelopeInput is shared and may receive an envelope after the DA snapshot was taken.
      const payloadDA = payloadDAStatuses.get(slot);
      if (payloadDA !== undefined) {
        const payloadInput = payloadEnvelopesToImport?.get(slot);
        if (payloadInput === undefined) {
          throw new Error(`Missing payload input for slot ${slot} after DA verification`);
        }
        if (!payloadInput.isComplete()) {
          // we validated DA before reaching this
          throw new Error(`Payload envelope for slot ${slot} not complete after DA verification`);
        }
        await importPayloadOfSegment.call(this, payloadInput, payloadDA);
      }

      await nextEventLoop();
    }

    return {orphaned: orphanedPayloads ?? [], skipped};
  } catch (e) {
    for (const attempt of verifications?.values() ?? []) attempt.close("not_reached", null, e);
    this.clTelemetry?.blocksNotImported(blocksToImport, e, (root) => this.forkChoice.hasBlockHex(root), clRetries);

    if (isErrorAborted(e) || isQueueErrorAborted(e) || isBlockErrorAborted(e)) {
      return emptyResult; // Ignore
    }

    // above functions should only throw BlockError, or PayloadError from the gloas payload import
    const err = getBlockOrPayloadError(e, blocks[0].getBlock());

    // TODO: De-duplicate with logic above
    // ChainEvent.errorBlock
    if (!(err instanceof BlockError) && !(err instanceof PayloadError)) {
      this.logger.debug("Neither BlockError nor PayloadError received", {}, err);
    } else if (err instanceof PayloadError) {
      if (!opts.disableOnBlockError) {
        this.logger.debug(
          "Payload error",
          {slot: err.payloadInput.slot, blockRoot: err.payloadInput.blockRootHex},
          err
        );
      }
    } else if (!opts.disableOnBlockError) {
      this.logger.debug("Block error", {slot: err.signedBlock.message.slot}, err);

      if (err.type.code === BlockErrorCode.INVALID_SIGNATURE) {
        void this.persistInvalidSignature(err.type.state, err.signedBlock);
      } else if (err.type.code === BlockErrorCode.INVALID_STATE_ROOT) {
        void this.persistInvalidStateRoot(err.type.preState, err.type.postState, err.signedBlock);
      }
    }

    throw err;
  } finally {
    if (verifications) {
      for (const attempt of verifications.values()) attempt.close("not_reached");
    }
    this.clTelemetry?.blocksSettled(blocks, (root) => this.forkChoice.hasBlockHex(root), clRetries);
  }
}

/**
 * A peer can serve a block without its envelope, the block is then imported with a PENDING payload. Later batches
 * carry the envelope but all their blocks are known, without importing it here every child building on the FULL
 * variant fails with PARENT_PAYLOAD_UNKNOWN and range sync never progresses. If our head already descends from the
 * block's EMPTY variant the chain did not build on the payload, importing it would only add a dead FULL leaf. As for
 * orphaned payloads in a segment this only applies while the block attestations are not imported, a recent payload
 * is imported anyway so a reorg building on it does not have to fetch it through unknown block sync.
 */
async function importPayloadEnvelopesOfKnownBlocks(
  this: BeaconChain,
  payloadEnvelopes: Map<Slot, PayloadEnvelopeInput> | null,
  opts: ImportBlockOpts
): Promise<ProcessBlocksResult> {
  if (payloadEnvelopes === null) {
    return {orphaned: [], skipped: false};
  }

  const head = this.forkChoice.getHead();
  const currentEpoch = this.clock.currentEpoch;
  const payloadInputs: PayloadEnvelopeInput[] = [];
  const orphaned: OrphanedPayloadEnvelope[] = [];
  for (const payloadInput of payloadEnvelopes.values()) {
    const {blockRootHex, slot} = payloadInput;
    if (
      !payloadInput.hasPayloadEnvelope() ||
      !this.forkChoice.hasBlockHex(blockRootHex) ||
      this.forkChoice.getBlockHexAndBlockHash(blockRootHex, payloadInput.getBlockHashHex()) !== null
    ) {
      continue;
    }
    if (
      head.blockRoot !== blockRootHex &&
      !importsBlockAttestations(opts, computeEpochAtSlot(slot), currentEpoch) &&
      this.forkChoice.isDescendant(blockRootHex, PayloadStatus.EMPTY, head.blockRoot, head.payloadStatus)
    ) {
      // never validated, see processBlocks()
      this.seenPayloadEnvelopeInputCache.remove(blockRootHex);
      orphaned.push({slot, payloadEnvelopeInput: payloadInput});
      continue;
    }
    payloadInputs.push(payloadInput);
  }

  // orphaned envelopes on this path are always skipped, range sync logs them with peer/client context
  const result: ProcessBlocksResult = {orphaned, skipped: orphaned.length > 0};

  if (payloadInputs.length === 0) {
    return result;
  }

  const {dataAvailabilityStatuses} = await verifyPayloadsDataAvailability(
    this.config,
    payloadInputs,
    new AbortController().signal,
    this.clTelemetry
  );
  for (let i = 0; i < payloadInputs.length; i++) {
    this.logger.debug("Importing payload envelope of known block", {
      slot: payloadInputs[i].slot,
      blockRoot: payloadInputs[i].blockRootHex,
    });
    await importPayloadOfSegment.call(this, payloadInputs[i], dataAvailabilityStatuses[i]);
  }
  this.recomputeForkChoiceHead(ForkchoiceCaller.importBlock);

  return result;
}

/** Imports the payload of a segment, what it throws is the failure of that envelope's import */
async function importPayloadOfSegment(
  this: BeaconChain,
  payloadInput: PayloadEnvelopeInput,
  dataAvailabilityStatus: DataAvailabilityStatus
): Promise<void> {
  try {
    await importExecutionPayload.call(this, payloadInput, dataAvailabilityStatus, {validSignature: false});
  } catch (e) {
    if (payloadInput.hasPayloadEnvelope()) {
      this.clTelemetry?.envelopeNotImported(payloadInput.getPayloadEnvelope(), e, (root) =>
        this.forkChoice.hasPayloadHexUnsafe(root)
      );
    }
    throw e;
  }
}

function getBlockOrPayloadError(e: unknown, block: SignedBeaconBlock<ForkAll>): BlockError | PayloadError {
  if (e instanceof BlockError) {
    return e;
  }

  if (e instanceof PayloadError) {
    return e;
  }

  if (e instanceof Error) {
    const blockError = new BlockError(block, {code: BlockErrorCode.BEACON_CHAIN_ERROR, error: e});
    blockError.stack = e.stack;
    return blockError;
  }

  return new BlockError(block, {code: BlockErrorCode.BEACON_CHAIN_ERROR, error: e as Error});
}
