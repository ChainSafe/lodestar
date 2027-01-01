import {ExecutionStatus, ProtoBlock} from "@lodestar/fork-choice";
import {ForkName, ForkSeq, MAX_SEED_LOOKAHEAD, isForkPostFulu} from "@lodestar/params";
import {
  DataAvailabilityStatus,
  IBeaconStateView,
  computeEpochAtSlot,
  getBlockProposerSignatureSet,
  signedBlockToSignedHeader,
} from "@lodestar/state-transition";
import {IndexedAttestation, SignedBeaconBlock, Slot, deneb} from "@lodestar/types";
import {getBlobKzgCommitments} from "../../util/dataColumns.js";
import {callInNextEventLoop} from "../../util/eventLoop.js";
import {isQueueErrorAborted} from "../../util/queue/index.js";
import type {BeaconChain} from "../chain.js";
import {BlockError, BlockErrorCode} from "../errors/index.js";
import {attesterSlashingsDisabledAtSlot} from "../opPools/utils.js";
import {BlockProcessOpts} from "../options.js";
import {RegenCaller} from "../regen/index.js";
import {DAType, IBlockInput} from "./blockInput/index.js";
import {PayloadEnvelopeInput} from "./payloadEnvelopeInput/payloadEnvelopeInput.js";
import {ImportBlockOpts} from "./types.js";
import {DENEB_BLOWFISH_BANNER} from "./utils/blowfishBanner.js";
import {ELECTRA_GIRAFFE_BANNER} from "./utils/giraffeBanner.js";
import {CAPELLA_OWL_BANNER} from "./utils/ownBanner.js";
import {GLOAS_POLAR_BEAR_BANNER} from "./utils/polarBearBanner.js";
import {FULU_ZEBRA_BANNER} from "./utils/zebraBanner.js";
import {verifyBlocksDataAvailability} from "./verifyBlocksDataAvailability.js";
import {SegmentExecStatus, verifyBlocksExecutionPayload} from "./verifyBlocksExecutionPayloads.js";
import {verifyBlocksSignatures} from "./verifyBlocksSignatures.js";
import {verifyBlocksStateTransitionOnly} from "./verifyBlocksStateTransitionOnly.js";
import {verifyPayloadsDataAvailability} from "./verifyPayloadsDataAvailability.js";

/**
 * Verifies 1 or more blocks are fully valid; from a linear sequence of blocks.
 *
 * To relieve the main thread signatures are verified separately in workers with chain.bls worker pool.
 * In parallel it:
 * - Run full state transition in sequence
 * - Verify all block's signatures in parallel
 * - Submit execution payloads to EL in sequence
 *
 * If there's an error during one of the steps, the rest are aborted with an AbortController.
 */
export async function verifyBlocksInEpoch(
  this: BeaconChain,
  parentBlock: ProtoBlock,
  blockInputs: IBlockInput[],
  payloadEnvelopes: Map<Slot, PayloadEnvelopeInput> | null,
  opts: BlockProcessOpts & ImportBlockOpts
): Promise<{
  postStates: IBeaconStateView[];
  proposerBalanceDeltas: number[];
  segmentExecStatus: SegmentExecStatus;
  blockDAStatuses: DataAvailabilityStatus[];
  payloadDAStatuses: Map<Slot, DataAvailabilityStatus>;
  indexedAttestationsByBlock: IndexedAttestation[][];
}> {
  const blocks = blockInputs.map((blockInput) => blockInput.getBlock());
  const lastBlock = blocks.at(-1);
  if (!lastBlock) {
    throw Error("Empty partiallyVerifiedBlocks");
  }

  const block0 = blocks[0];
  const block0Epoch = computeEpochAtSlot(block0.message.slot);

  if (this.opts.rejectAttesterSlashings !== false) {
    for (const block of blocks) {
      if (
        block.message.body.attesterSlashings.length > 0 &&
        attesterSlashingsDisabledAtSlot(this.config, block.message.slot)
      ) {
        throw new BlockError(block, {code: BlockErrorCode.ATTESTER_SLASHINGS_DISABLED});
      }
    }
  }

  // Ensure all blocks are in the same epoch
  for (let i = 1; i < blocks.length; i++) {
    const blockSlot = blocks[i].message.slot;
    if (block0Epoch !== computeEpochAtSlot(blockSlot)) {
      throw Error(`Block ${i} slot ${blockSlot} not in same epoch ${block0Epoch}`);
    }
  }

  // All blocks are in the same epoch
  const fork = this.config.getForkSeq(block0.message.slot);

  // Do not regenerate a state for a block without a valid proposer signature. The states of the other blocks are derived
  // from the one of the first block
  if (
    !opts.validSignatures &&
    !opts.validProposerSignature &&
    this.regen.getPreStateSync(block0.message) === null &&
    !(await verifyProposerSignatureWithoutState(this, parentBlock, blockInputs[0]))
  ) {
    throw new BlockError(block0, {code: BlockErrorCode.INVALID_SIGNATURE, state: null});
  }

  // TODO: Skip in process chain segment
  // Retrieve preState from cache (regen)
  const preState0 = await this.regen
    // transfer cache to process faster, postState will be in block state cache
    .getPreState(block0.message, {dontTransferCache: false}, RegenCaller.processBlocksInEpoch)
    .catch((e) => {
      throw new BlockError(block0, {code: BlockErrorCode.PRESTATE_MISSING, error: e as Error});
    });

  if (!preState0.isStateValidatorsNodesPopulated()) {
    this.logger.verbose("verifyBlocksInEpoch preState0 SSZ cache stats", {
      slot: preState0.slot,
      cache: preState0.isStateValidatorsNodesPopulated(),
      clonedCount: preState0.clonedCount,
      clonedCountWithTransferCache: preState0.clonedCountWithTransferCache,
      createdWithTransferCache: preState0.createdWithTransferCache,
    });
  }

  // Ensure the state is in the same epoch as block0
  if (block0Epoch !== computeEpochAtSlot(preState0.slot)) {
    throw Error(`preState at slot ${preState0.slot} must be dialed to block epoch ${block0Epoch}`);
  }

  const abortController = new AbortController();

  try {
    // Start execution payload verification first (async request to execution client)
    const verifyExecutionPayloadsPromise =
      opts.skipVerifyExecutionPayload !== true
        ? verifyBlocksExecutionPayload(this, parentBlock, blockInputs, preState0, abortController.signal, opts)
        : Promise.resolve({
            execAborted: null,
            executionStatuses: blocks.map((_blk) => ExecutionStatus.Syncing),
          } as SegmentExecStatus);

    // Pick the data-availability source by fork:
    // - Pre-Gloas: blob/Fulu-column data lives in IBlockInput → verifyBlocksDataAvailability.
    // - Post-Gloas: verifyPayloadsDataAvailability (payload-level DA, keyed by slot).
    const daAvailabilityPromise: Promise<{
      blockDAStatuses: DataAvailabilityStatus[];
      payloadDAStatuses: Map<Slot, DataAvailabilityStatus>;
      availableTimeMs: number;
    }> =
      fork >= ForkSeq.gloas
        ? (async () => {
            // Range sync creates a PayloadEnvelopeInput for every Gloas block, but an entry without
            // an envelope represents a valid EMPTY slot and has no payload DA to verify.
            // A checkpoint-sync batch may include a payload for a slot whose block was filtered
            // out of relevantBlocks (e.g., the anchor at the finalized slot); that payload still
            // needs DA validation so it can be imported in processBlocks.
            const payloadInputsForDa: PayloadEnvelopeInput[] =
              payloadEnvelopes !== null
                ? Array.from(payloadEnvelopes.values()).filter((payloadInput) => payloadInput.hasPayloadEnvelope())
                : [];
            const {dataAvailabilityStatuses, availableTimeMs} = await verifyPayloadsDataAvailability(
              this.config,
              payloadInputsForDa,
              abortController.signal
            );

            const payloadDAStatuses = new Map<Slot, DataAvailabilityStatus>();
            for (let i = 0; i < payloadInputsForDa.length; i++) {
              payloadDAStatuses.set(payloadInputsForDa[i].slot, dataAvailabilityStatuses[i]);
            }
            return {
              // post-gloas, DataAvailabilityStatus is NotRequired for forkChoice.onBlock() ProtoBlock
              blockDAStatuses: blockInputs.map(() => DataAvailabilityStatus.NotRequired),
              payloadDAStatuses,
              availableTimeMs,
            };
          })()
        : (async () => {
            const {dataAvailabilityStatuses, availableTimeMs} = await verifyBlocksDataAvailability(
              blockInputs,
              abortController.signal
            );
            return {
              blockDAStatuses: dataAvailabilityStatuses,
              payloadDAStatuses: new Map<Slot, DataAvailabilityStatus>(),
              availableTimeMs,
            };
          })();

    // All signatures at once. Must be called before verifyBlocksStateTransitionOnly()
    // so we hand the BLS job to the worker pool before the main thread
    // is busy with the state transition.
    const signaturesPromise = verifyBlocksSignatures(this, preState0, blocks as SignedBeaconBlock[], opts);

    // Run state transition only
    const stateTransitionPromise = verifyBlocksStateTransitionOnly(
      preState0,
      blockInputs,
      // hack availability for state transition eval as availability is separately determined
      blocks.map(() => DataAvailabilityStatus.Available),
      this.serializedCache,
      this.logger,
      this.metrics,
      this.validatorMonitor,
      abortController.signal,
      opts
    );

    // batch all I/O operations to reduce overhead
    const [
      segmentExecStatus,
      {blockDAStatuses, payloadDAStatuses, availableTimeMs},
      {verifySignaturesTime, indexedAttestationsByBlock},
      {postStates, proposerBalanceDeltas, verifyStateTime},
    ] = await Promise.all([
      verifyExecutionPayloadsPromise,

      // data availability (fork-specific; see daAvailabilityPromise above)
      daAvailabilityPromise,

      signaturesPromise.catch(async (e) => {
        // Building the signature sets throws a generic error if the block refers to e.g. an unknown committee, but also
        // for reasons local to this node. Let the state transition tell if the block is invalid.
        if (!(e instanceof BlockError) && !isQueueErrorAborted(e)) {
          await stateTransitionPromise;
        }
        throw e;
      }),

      stateTransitionPromise,

      // TODO GLOAS: can verify payload signatures in batch too
      // maybe chain with the above verifyBlocksSignatures()
    ]);

    if (blockInputs.length === 1 && opts.seenTimestampSec !== undefined) {
      const consensusVerifiedTime = Math.max(verifyStateTime, verifySignaturesTime);
      this.metrics?.gossipBlock.receivedToConsensusVerifiedTime.observe(
        consensusVerifiedTime / 1000 - opts.seenTimestampSec
      );
    }

    for (const blockInput of blockInputs) {
      const block = blockInput.getBlock();
      const {slot, proposerIndex} = block.message;
      const signedBlockHeader = signedBlockToSignedHeader(this.config, block);
      this.seenBlockProposers.observeBlockRoot(slot, proposerIndex, blockInput.blockRootHex, signedBlockHeader);
      // Only produce a slashing while importing the block. A block that is verified before it is published
      // must not be treated as equivocation evidence since it may never be seen by the network
      if (opts.verifyOnly !== true && this.seenBlockProposers.isEquivocating(slot, proposerIndex)) {
        callInNextEventLoop(() => this.processProposerEquivocation(slot, proposerIndex));
      }
    }

    if (opts.verifyOnly !== true) {
      const fromForkBoundary = this.config.getForkBoundaryAtEpoch(computeEpochAtSlot(parentBlock.slot));
      const toForkBoundary = this.config.getForkBoundaryAtEpoch(computeEpochAtSlot(lastBlock.message.slot));

      // If transition through toFork, note won't happen if ${toFork}_EPOCH = 0, will log double on re-org
      if (toForkBoundary.fork !== fromForkBoundary.fork) {
        switch (toForkBoundary.fork) {
          case ForkName.capella:
            this.logger.info(CAPELLA_OWL_BANNER);
            this.logger.info("Activating withdrawals", {epoch: this.config.CAPELLA_FORK_EPOCH});
            break;

          case ForkName.deneb:
            this.logger.info(DENEB_BLOWFISH_BANNER);
            this.logger.info("Activating blobs", {epoch: this.config.DENEB_FORK_EPOCH});
            break;

          case ForkName.electra:
            this.logger.info(ELECTRA_GIRAFFE_BANNER);
            this.logger.info("Activating maxEB", {epoch: this.config.ELECTRA_FORK_EPOCH});
            break;

          case ForkName.fulu:
            this.logger.info(FULU_ZEBRA_BANNER);
            this.logger.info("Activating peerDAS", {epoch: this.config.FULU_FORK_EPOCH});
            break;

          case ForkName.gloas:
            this.logger.info(GLOAS_POLAR_BEAR_BANNER);
            this.logger.info("Activating ePBS", {epoch: this.config.GLOAS_FORK_EPOCH});
            break;

          default:
        }
      }

      if (isForkPostFulu(fromForkBoundary.fork)) {
        const fromBlobParameters = this.config.getBlobParameters(fromForkBoundary.epoch);
        const toBlobParameters = this.config.getBlobParameters(toForkBoundary.epoch);

        if (toBlobParameters.epoch !== fromBlobParameters.epoch) {
          const {epoch, maxBlobsPerBlock} = toBlobParameters;

          this.logger.info("Activating BPO fork", {epoch, maxBlobsPerBlock});
        }
      }
    }

    if (segmentExecStatus.execAborted === null) {
      const {executionStatuses, executionTime} = segmentExecStatus;
      if (
        blockInputs.length === 1 &&
        // gossip blocks have seenTimestampSec
        opts.seenTimestampSec !== undefined &&
        // PreData (pre-deneb) and NoData (gloas) carry no blob data on the block — skip metric
        blockInputs[0].type !== DAType.PreData &&
        blockInputs[0].type !== DAType.NoData &&
        executionStatuses[0] === ExecutionStatus.Valid
      ) {
        // Find the max time when the block was actually verified
        const fullyVerifiedTime = Math.max(executionTime, verifyStateTime, verifySignaturesTime);
        const recvTofullyVerifedTime = fullyVerifiedTime / 1000 - opts.seenTimestampSec;
        this.metrics?.gossipBlock.receivedToFullyVerifiedTime.observe(recvTofullyVerifedTime);

        const verifiedToBlobsAvailabiltyTime = Math.max(availableTimeMs - fullyVerifiedTime, 0) / 1000;
        const receivedToBlobsAvailabilityTime = Math.max(availableTimeMs / 1000 - opts.seenTimestampSec, 0);
        const block = blockInputs[0].getBlock();
        const numBlobs = getBlobKzgCommitments(blockInputs[0].forkName, block as deneb.SignedBeaconBlock).length;

        this.metrics?.gossipBlock.verifiedToBlobsAvailabiltyTime.observe({numBlobs}, verifiedToBlobsAvailabiltyTime);
        this.metrics?.gossipBlock.receivedToBlobsAvailabilityTime.observe({numBlobs}, receivedToBlobsAvailabilityTime);
        this.logger.verbose("Verified blockInput fully with blobs availability", {
          slot: block.message.slot,
          recvTofullyVerifedTime,
          verifiedToBlobsAvailabiltyTime,
          receivedToBlobsAvailabilityTime,
          type: blockInputs[0].type,
          numBlobs,
        });
      }
    } else {
      this.logger.verbose(
        "Block verification aborted due to execution payload",
        {},
        segmentExecStatus.execAborted.execError
      );
    }

    return {
      postStates,
      blockDAStatuses,
      payloadDAStatuses,
      proposerBalanceDeltas,
      segmentExecStatus,
      indexedAttestationsByBlock,
    };
  } finally {
    abortController.abort();
  }
}

async function verifyProposerSignatureWithoutState(
  chain: BeaconChain,
  parentBlock: ProtoBlock,
  blockInput: IBlockInput
): Promise<boolean> {
  const block = blockInput.getBlock();
  const {slot, proposerIndex} = block.message;
  if (chain.seenBlockInputCache.isVerifiedProposerSignature(slot, blockInput.blockRootHex, block.signature)) {
    return true;
  }

  if (proposerIndex >= chain.pubkeyCache.size) {
    // The pubkey cache only holds activated validators. A proposer activated at an epoch transition after the parent can
    // be active MAX_SEED_LOOKAHEAD + 1 epochs later, and its signature can only be verified with the regenerated state.
    // Only allow this on top of our head, sync could not continue after a long gap otherwise
    const epochsSinceParent = computeEpochAtSlot(slot) - computeEpochAtSlot(parentBlock.slot);
    return epochsSinceParent > MAX_SEED_LOOKAHEAD && parentBlock.blockRoot === chain.forkChoice.getHead().blockRoot;
  }

  return chain.bls.verifySignatureSets([getBlockProposerSignatureSet(chain.config, block)], {priority: true});
}
