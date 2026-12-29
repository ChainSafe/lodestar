import {routes} from "@lodestar/api";
import {BeaconConfig, ChainForkConfig} from "@lodestar/config";
import {PayloadStatus} from "@lodestar/fork-choice";
import {
  ForkAll,
  ForkName,
  ForkPostDeneb,
  ForkPostElectra,
  ForkPostGloas,
  ForkPostIzar,
  ForkPreElectra,
  ForkSeq,
  NUMBER_OF_COLUMNS,
  isForkPostElectra,
  isForkPostGloas,
  isForkPostIzar,
} from "@lodestar/params";
import {
  computeTimeAtSlot,
  getBlockHeaderProposerSignatureSetByHeaderSlot,
  signedBlockToSignedHeader,
} from "@lodestar/state-transition";
import {
  AttesterSlashing,
  Root,
  RootHex,
  SignedBeaconBlock,
  SignedBeaconBlockHeader,
  SignedExecutionPayloadEnvelope,
  SingleAttestation,
  Slot,
  SubnetID,
  UintNum64,
  fulu,
  gloas,
  isGloasBeaconBlock,
  isGloasDataColumnSidecar,
  ssz,
  sszTypesFor,
} from "@lodestar/types";
import {LogLevel, Logger, toHex, toRootHex} from "@lodestar/utils";
import {
  BlockInput,
  BlockInputColumns,
  BlockInputSource,
  IBlockInput,
  isBlockInputColumns,
} from "../../chain/blocks/blockInput/index.js";
import {PayloadError, PayloadErrorCode} from "../../chain/blocks/importExecutionPayload.js";
import {PayloadEnvelopeInput, PayloadEnvelopeInputSource} from "../../chain/blocks/payloadEnvelopeInput/index.js";
import {ChainEvent} from "../../chain/emitter.js";
import {
  AttestationError,
  AttestationErrorCode,
  BlockError,
  BlockErrorCode,
  BlockGossipError,
  DataColumnSidecarErrorCode,
  DataColumnSidecarGossipError,
  ExecutionPayloadEnvelopeError,
  ExecutionPayloadEnvelopeErrorCode,
  GossipAction,
  GossipActionError,
  PayloadAttestationError,
  PayloadAttestationErrorCode,
  SyncCommitteeError,
  SyncCommitteeErrorCode,
} from "../../chain/errors/index.js";
import {IBeaconChain} from "../../chain/interface.js";
import {ClGossipAttempt, getBlockObject, getEnvelopeObject} from "../../chain/pq/telemetry/cl.js";
import {
  validateGossipFuluDataColumnSidecar,
  validateGossipGloasDataColumnSidecar,
} from "../../chain/validation/dataColumnSidecar.js";
import {validateGossipExecutionPayloadBid} from "../../chain/validation/executionPayloadBid.js";
import {
  validateGossipExecutionPayloadEnvelope,
  validateGossipExecutionPayloadEnvelopeSerialized,
} from "../../chain/validation/executionPayloadEnvelope.js";
import {
  AggregateAndProofValidationResult,
  GossipAttestation,
  toElectraSingleAttestation,
  validateGossipAggregateAndProof,
  validateGossipAttestationsSameAttData,
  validateGossipAttesterSlashing,
  validateGossipBlock,
  validateGossipBlsToExecutionChange,
  validateGossipProposerSlashing,
  validateGossipSyncCommittee,
  validateGossipVoluntaryExit,
  validateSyncCommitteeGossipContributionAndProof,
  verifyBlockProposerSignature,
} from "../../chain/validation/index.js";
import {validateLightClientFinalityUpdate} from "../../chain/validation/lightClientFinalityUpdate.js";
import {validateLightClientOptimisticUpdate} from "../../chain/validation/lightClientOptimisticUpdate.js";
import {validateGossipPayloadAttestationMessage} from "../../chain/validation/payloadAttestationMessage.js";
import {validateGossipProposerPreferences} from "../../chain/validation/proposerPreferences.js";
import {OpSource} from "../../chain/validatorMonitor.js";
import {hasValidatorPubkey, isXmssPubkeyNotLoaded} from "../../chain/xmss.js";
import {Metrics} from "../../metrics/index.js";
import {getBlobKzgCommitments, getDataColumnSidecarSlot} from "../../util/dataColumns.js";
import {callAfterIO, callInNextEventLoop} from "../../util/eventLoop.js";
import {INetworkCore} from "../core/index.js";
import {NetworkEventBus} from "../events.js";
import {
  BatchGossipHandlers,
  GossipHandlerParamGeneric,
  GossipHandlers,
  GossipType,
  SequentialGossipHandlers,
} from "../gossip/interface.js";
import {sszDeserialize} from "../gossip/topic.js";
import {INetwork} from "../interface.js";
import {PeerAction} from "../peers/index.js";
import {AggregatorTracker} from "./aggregatorTracker.js";

/**
 * Gossip handler options as part of network options
 */
export type GossipHandlerOpts = {
  /** By default pass gossip attestations to forkchoice */
  dontSendGossipAttestationsToForkchoice?: boolean;
};

export type ValidatorFnsModules = {
  chain: IBeaconChain;
  config: BeaconConfig;
  logger: Logger;
  metrics: Metrics | null;
  events: NetworkEventBus;
  aggregatorTracker: AggregatorTracker;
  core: INetworkCore;
};

const MAX_UNKNOWN_BLOCK_ROOT_RETRIES = 1;
const BLOCK_AVAILABILITY_CUTOFF_MS = 3_000;

/**
 * Gossip handlers perform validation + handling in a single function.
 * - This gossip handlers MUST only be registered as validator functions. No handler is registered for any topic.
 * - All `chain/validation/*` functions MUST throw typed GossipActionError instances so they gossip action is captured
 *   by `getGossipValidatorFn()` try catch block.
 * - This gossip handlers should not let any handling errors propagate to the caller. Only validation errors must be thrown.
 *
 * Note: `libp2p/js-libp2p-interfaces` would normally indicate to register separate validator functions and handler functions.
 * This approach is not suitable for us because:
 * - We do expensive processing on the object in the validator function that we need to re-use in the handler function.
 * - The validator function produces extra data that is needed for the handler function. Making this data available in
 *   the handler function scope is hard to achieve without very hacky strategies
 * - Ethereum Consensus gossipsub protocol strictly defined a single topic for message
 */
export function getGossipHandlers(modules: ValidatorFnsModules, options: GossipHandlerOpts): GossipHandlers {
  return {...getSequentialHandlers(modules, options), ...getBatchHandlers(modules, options)};
}

/**
 * Default handlers validate gossip messages one by one.
 * We only have a choice to do batch validation for beacon_attestation topic.
 */
function getSequentialHandlers(modules: ValidatorFnsModules, options: GossipHandlerOpts): SequentialGossipHandlers {
  const {chain, config, metrics, logger, core} = modules;
  const incompletePayloadWaits = new WeakSet<PayloadEnvelopeInput>();

  function scheduleIncompletePayloadEnvelope(payloadInput: PayloadEnvelopeInput, peer: string): void {
    if (payloadInput.isComplete() || incompletePayloadWaits.has(payloadInput)) {
      return;
    }
    incompletePayloadWaits.add(payloadInput);

    const fork = config.getForkName(payloadInput.slot);
    const cutoffTimeMs = getCutoffTimeMs(chain, payloadInput.slot, config.getPayloadDueMs(fork));
    payloadInput.waitForEnvelopeAndAllData(cutoffTimeMs).catch(() => {
      if (
        payloadInput.isComplete() ||
        chain.seenPayloadEnvelopeInputCache.get(payloadInput.blockRootHex) !== payloadInput
      ) {
        return;
      }
      chain.logger.debug("Payload envelope incomplete at payload deadline", payloadInput.getLogMeta());
      chain.emitter.emit(ChainEvent.incompletePayloadEnvelope, {
        payloadInput,
        peer,
        source: BlockInputSource.gossip,
      });
    });
  }

  /**
   * Add a gossip block to the seen caches. The proposer signature of the block MUST be verified.
   */
  function cacheSignatureVerifiedBlock(
    signedBlock: SignedBeaconBlock<ForkAll>,
    blockRootHex: RootHex,
    fork: ForkName,
    peerIdStr: string,
    seenTimestampSec: number,
    opts?: {unvalidated?: boolean}
  ): BlockInput {
    const blockInput = chain.seenBlockInputCache.getByBlock({
      block: signedBlock,
      blockRootHex,
      source: BlockInputSource.gossip,
      seenTimestampSec,
      peerIdStr,
    });

    // Also seed the payload-envelope cache, so we have PayloadEnvelopeInput even through "PARENT_BLOCK_UNKNOWN" error
    // see https://github.com/ChainSafe/lodestar/issues/9475
    if (isForkPostGloas(fork)) {
      chain.seenPayloadEnvelopeInputCache.add(
        {
          blockRootHex,
          block: signedBlock as SignedBeaconBlock<ForkPostGloas>,
          forkName: fork,
          sampledColumns: chain.custodyConfig.sampledColumns,
          custodyColumns: chain.custodyConfig.custodyColumns,
          seenTimestampSec,
          source: PayloadEnvelopeInputSource.gossip,
        },
        opts
      );
    }

    return blockInput;
  }

  async function validateBeaconBlock(
    signedBlock: SignedBeaconBlock<ForkAll>,
    fork: ForkName,
    peerIdStr: string,
    seenTimestampSec: number
  ): Promise<IBlockInput> {
    const slot = signedBlock.message.slot;
    const forkTypes = config.getForkTypes(slot);
    const blockRootHex = toRootHex(forkTypes.BeaconBlock.hashTreeRoot(signedBlock.message));
    const delaySec = chain.clock.secFromSlot(slot, seenTimestampSec);
    const recvToValLatency = Date.now() / 1000 - seenTimestampSec;

    const logCtx = {
      slot,
      root: blockRootHex,
      currentSlot: chain.clock.currentSlot,
      peerId: peerIdStr,
      delaySec,
      recvToValLatency,
    };

    logger.debug("Received gossip block", {...logCtx});

    chain.seenBlockInputCache.markValidatingBlock(blockRootHex);

    try {
      const {skippedSlots} = await validateGossipBlock(config, chain, signedBlock, fork);
      const blockInput = cacheSignatureVerifiedBlock(signedBlock, blockRootHex, fork, peerIdStr, seenTimestampSec);

      const blockInputMeta = blockInput.getLogMeta();

      const recvToValidation = Date.now() / 1000 - seenTimestampSec;
      const validationTime = recvToValidation - recvToValLatency;

      metrics?.gossipBlock.gossipValidation.recvToValidation.observe(recvToValidation);
      metrics?.gossipBlock.gossipValidation.validationTime.observe(validationTime);
      metrics?.gossipBlock.skippedSlots.observe(skippedSlots);

      logger.debug("Validated gossip block", {
        ...blockInputMeta,
        ...logCtx,
        recvToValidation,
        validationTime,
        skippedSlots,
      });

      chain.emitter.emit(routes.events.EventType.blockGossip, {slot, block: blockRootHex});

      return blockInput;
    } catch (e) {
      if (e instanceof BlockGossipError) {
        logger.debug("Gossip block has error", {slot, root: blockRootHex, code: e.type.code});
        if (
          e.type.code === BlockErrorCode.PARENT_BLOCK_UNKNOWN ||
          e.type.code === BlockErrorCode.PARENT_PAYLOAD_UNKNOWN
        ) {
          // The block is retained for unknown parent sync without full validation. Authenticate it first, this
          // does not need the parent state
          const proposerIndex = signedBlock.message.proposerIndex;
          // An active proposer missing from the cache comes from a branch that finalized validators this node never
          // processed, range sync recovers that branch from peer status
          if (!hasValidatorPubkey(chain.pubkeyCache, proposerIndex)) {
            throw new BlockGossipError(GossipAction.REJECT, {
              code: BlockErrorCode.UNKNOWN_PROPOSER,
              slot,
              root: blockRootHex,
              proposerIndex,
            });
          }
          // The signature can not be checked yet, which is not the fault of the peer
          if (isXmssPubkeyNotLoaded(chain.pubkeyCache, fork, proposerIndex)) {
            throw e;
          }
          await verifyBlockProposerSignature(chain, signedBlock, blockRootHex);
          chain.seenBlockProposers.observeBlockRoot(
            slot,
            proposerIndex,
            blockRootHex,
            signedBlockToSignedHeader(config, signedBlock)
          );

          // Check again after the signature verification so concurrent proposals cannot both be retained
          if (chain.seenBlockProposers.isKnown(slot, proposerIndex)) {
            if (chain.seenBlockProposers.isRepeatProposal(slot, proposerIndex, blockRootHex)) {
              throw new BlockGossipError(GossipAction.IGNORE, {
                code: BlockErrorCode.REPEAT_PROPOSAL,
                proposerIndex,
                root: blockRootHex,
              });
            }
            throw new BlockGossipError(GossipAction.IGNORE, {code: BlockErrorCode.ALREADY_KNOWN, root: blockRootHex});
          }
          chain.seenBlockProposers.add(slot, proposerIndex, blockRootHex);

          const blockInput = cacheSignatureVerifiedBlock(signedBlock, blockRootHex, fork, peerIdStr, seenTimestampSec, {
            unvalidated: true,
          });
          chain.emitter.emit(ChainEvent.blockUnknownParent, {
            blockInput,
            peer: peerIdStr,
            source: BlockInputSource.gossip,
          });
          throw e;
        }

        if (e.action === GossipAction.REJECT) {
          chain.persistInvalidSszValue(
            forkTypes.SignedBeaconBlock,
            signedBlock,
            `gossip_reject_slot_${slot}`,
            blockRootHex
          );
        }
      }
      throw e;
    } finally {
      chain.seenBlockInputCache.unmarkValidatingBlock(blockRootHex);
      // The block received from the network may have established an equivocation, either by conflicting
      // with a previously observed block root (REPEAT_PROPOSAL) or with a root observed during validation
      const proposerIndex = signedBlock.message.proposerIndex;
      if (chain.seenBlockProposers.isEquivocating(slot, proposerIndex)) {
        chain.processProposerEquivocation(slot, proposerIndex);
      }
    }
  }

  async function validateBeaconDataColumn(
    dataColumnSidecar: fulu.DataColumnSidecar,
    _dataColumnBytes: Uint8Array,
    gossipSubnet: SubnetID,
    peerIdStr: string,
    seenTimestampSec: number
  ): Promise<BlockInputColumns> {
    metrics?.peerDas.dataColumnSidecarProcessingRequests.inc();
    const dataColumnBlockHeader = dataColumnSidecar.signedBlockHeader.message;
    const slot = dataColumnBlockHeader.slot;
    const blockRootHex = toRootHex(ssz.phase0.BeaconBlockHeader.hashTreeRoot(dataColumnBlockHeader));

    // check to see if block has already been processed and BlockInput has been deleted (column received via reqresp or other means)
    if (chain.forkChoice.hasBlockHex(blockRootHex)) {
      metrics?.peerDas.dataColumnSidecarProcessingSkip.inc();
      logger.debug("Already processed block for column sidecar, skipping processing", {
        slot,
        blockRoot: blockRootHex,
        index: dataColumnSidecar.index,
      });
      throw new DataColumnSidecarGossipError(GossipAction.IGNORE, {
        code: DataColumnSidecarErrorCode.ALREADY_KNOWN,
        columnIndex: dataColumnSidecar.index,
        slot,
      });
    }

    // first check if we should even process this column (we may have already processed it via getBlobsV2)
    {
      const blockInput = chain.seenBlockInputCache.get(blockRootHex);
      if (blockInput && isBlockInputColumns(blockInput) && blockInput.hasColumn(dataColumnSidecar.index)) {
        metrics?.peerDas.dataColumnSidecarProcessingSkip.inc();
        logger.debug("Already have column sidecar in BlockInput, skipping processing", {
          ...blockInput.getLogMeta(),
          index: dataColumnSidecar.index,
        });
        throw new DataColumnSidecarGossipError(GossipAction.IGNORE, {
          code: DataColumnSidecarErrorCode.ALREADY_KNOWN,
          columnIndex: dataColumnSidecar.index,
          slot,
        });
      }
    }

    // The block input may have been pruned before the block was imported
    if (
      chain.seenDataColumnSidecars.isKnown(
        slot,
        dataColumnBlockHeader.proposerIndex,
        dataColumnSidecar.index,
        blockRootHex
      )
    ) {
      metrics?.peerDas.dataColumnSidecarProcessingSkip.inc();
      throw new DataColumnSidecarGossipError(GossipAction.IGNORE, {
        code: DataColumnSidecarErrorCode.ALREADY_KNOWN,
        columnIndex: dataColumnSidecar.index,
        slot,
      });
    }

    if (isRepeatColumnProposal(chain, dataColumnSidecar, blockRootHex)) {
      await observeRepeatColumnProposal(chain, dataColumnSidecar, blockRootHex);
      throw repeatColumnProposalError(dataColumnSidecar, blockRootHex);
    }

    const verificationTimer = metrics?.peerDas.dataColumnSidecarGossipVerificationTime.startTimer();

    const delaySec = chain.clock.secFromSlot(slot, seenTimestampSec);
    const secFromSlot = chain.clock.secFromSlot(slot);
    const recvToValLatency = Date.now() / 1000 - seenTimestampSec;

    try {
      await validateGossipFuluDataColumnSidecar(chain, dataColumnSidecar, gossipSubnet, metrics);
      observeColumnBlockHeader(chain, dataColumnSidecar.signedBlockHeader, blockRootHex);
      // Another block root may have been seen for the same tuple while validating
      if (isRepeatColumnProposal(chain, dataColumnSidecar, blockRootHex)) {
        throw repeatColumnProposalError(dataColumnSidecar, blockRootHex);
      }
      chain.seenDataColumnSidecars.add(
        slot,
        dataColumnBlockHeader.proposerIndex,
        dataColumnSidecar.index,
        blockRootHex
      );
      const blockInput = chain.seenBlockInputCache.getByColumn({
        blockRootHex,
        columnSidecar: dataColumnSidecar,
        source: BlockInputSource.gossip,
        seenTimestampSec,
        peerIdStr,
      });

      const recvToValidation = Date.now() / 1000 - seenTimestampSec;
      const validationTime = recvToValidation - recvToValLatency;

      metrics?.peerDas.dataColumnSidecarProcessingSuccesses.inc();
      metrics?.gossipBlob.recvToValidation.observe(recvToValidation);
      metrics?.gossipBlob.validationTime.observe(validationTime);

      if (chain.emitter.listenerCount(routes.events.EventType.dataColumnSidecar)) {
        chain.emitter.emit(routes.events.EventType.dataColumnSidecar, {
          blockRoot: blockRootHex,
          slot,
          index: dataColumnSidecar.index,
          kzgCommitments: dataColumnSidecar.kzgCommitments.map(toHex),
        });
      }

      logger.debug("Received gossip dataColumn", {
        ...blockInput.getLogMeta(),
        currentSlot: chain.clock.currentSlot,
        peerId: peerIdStr,
        delaySec,
        secFromSlot,
        gossipSubnet,
        columnIndex: dataColumnSidecar.index,
        recvToValLatency,
        recvToValidation,
        validationTime,
      });

      return blockInput;
    } catch (e) {
      if (e instanceof DataColumnSidecarGossipError && e.action === GossipAction.REJECT) {
        chain.persistInvalidSszValue(
          ssz.fulu.DataColumnSidecar,
          dataColumnSidecar,
          `gossip_reject_slot_${slot}_index_${dataColumnSidecar.index}`
        );
        // no need to trigger `unknownBlockParent` event here, as we already did it in `validateBeaconBlock()`
        //
        // TODO(fulu): is this note above correct? Could have random column that we see that could trigger
        //        unknownBlockSync.  And duplicate addition of a block will be deduplicated by the
        //        BlockInputSync event handler. Check this!!
        // events.emit(NetworkEvent.unknownBlockParent, {blockInput, peer: peerIdStr});
      }

      throw e;
    } finally {
      verificationTimer?.();
    }
  }

  async function validatePayloadDataColumn(
    dataColumnSidecar: gloas.DataColumnSidecar,
    gossipSubnet: SubnetID,
    peerIdStr: string,
    seenTimestampSec: number
  ): Promise<PayloadEnvelopeInput> {
    metrics?.peerDas.dataColumnSidecarProcessingRequests.inc();
    const slot = dataColumnSidecar.slot;
    const blockRootHex = toRootHex(dataColumnSidecar.beaconBlockRoot);

    // check to see if payload has already been processed and PayloadEnvelopeInput has been deleted (column received via reqresp or other means)
    if (chain.forkChoice.getBlockHex(blockRootHex, PayloadStatus.FULL) !== null) {
      metrics?.peerDas.dataColumnSidecarProcessingSkip.inc();
      logger.debug("Already processed payload for column sidecar, skipping processing", {
        slot,
        blockRoot: blockRootHex,
        index: dataColumnSidecar.index,
      });
      throw new DataColumnSidecarGossipError(GossipAction.IGNORE, {
        code: DataColumnSidecarErrorCode.ALREADY_KNOWN,
        columnIndex: dataColumnSidecar.index,
        slot,
      });
    }

    const payloadInput = chain.seenPayloadEnvelopeInputCache.get(blockRootHex);

    if (!payloadInput) {
      // This should not happen for gossip because the network processor queues `data_column_sidecar`
      // until block import creates the corresponding PayloadEnvelopeInput.
      throw new DataColumnSidecarGossipError(GossipAction.IGNORE, {
        code: DataColumnSidecarErrorCode.PAYLOAD_ENVELOPE_INPUT_MISSING,
        slot,
        blockRoot: blockRootHex,
      });
    }

    // [IGNORE] The sidecar is the first sidecar for the tuple
    // (sidecar.beacon_block_root, sidecar.index) with valid kzg proof.
    if (payloadInput.hasColumn(dataColumnSidecar.index)) {
      metrics?.peerDas.dataColumnSidecarProcessingSkip.inc();
      logger.debug("Already have column sidecar in PayloadEnvelopeInput, skipping processing", {
        ...payloadInput.getLogMeta(),
        index: dataColumnSidecar.index,
      });
      throw new DataColumnSidecarGossipError(GossipAction.IGNORE, {
        code: DataColumnSidecarErrorCode.ALREADY_KNOWN,
        columnIndex: dataColumnSidecar.index,
        slot,
      });
    }

    const verificationTimer = metrics?.peerDas.dataColumnSidecarGossipVerificationTime.startTimer();

    const delaySec = chain.clock.secFromSlot(slot, seenTimestampSec);
    const secFromSlot = chain.clock.secFromSlot(slot);
    const recvToValLatency = Date.now() / 1000 - seenTimestampSec;

    try {
      await validateGossipGloasDataColumnSidecar(chain, payloadInput, dataColumnSidecar, gossipSubnet, metrics);

      const addedColumn = payloadInput.addColumn({
        columnSidecar: dataColumnSidecar,
        source: PayloadEnvelopeInputSource.gossip,
        seenTimestampSec,
        peerIdStr,
      });

      if (!addedColumn) {
        metrics?.peerDas.dataColumnSidecarProcessingSkip.inc();
        logger.debug("Already have column sidecar in PayloadEnvelopeInput, skipping processing", {
          ...payloadInput.getLogMeta(),
          index: dataColumnSidecar.index,
        });
        throw new DataColumnSidecarGossipError(GossipAction.IGNORE, {
          code: DataColumnSidecarErrorCode.ALREADY_KNOWN,
          columnIndex: dataColumnSidecar.index,
          slot,
        });
      }

      const recvToValidation = Date.now() / 1000 - seenTimestampSec;
      const validationTime = recvToValidation - recvToValLatency;

      metrics?.peerDas.dataColumnSidecarProcessingSuccesses.inc();
      metrics?.gossipBlob.recvToValidation.observe(recvToValidation);
      metrics?.gossipBlob.validationTime.observe(validationTime);

      if (chain.emitter.listenerCount(routes.events.EventType.dataColumnSidecar)) {
        chain.emitter.emit(routes.events.EventType.dataColumnSidecar, {
          blockRoot: blockRootHex,
          slot,
          index: dataColumnSidecar.index,
        });
      }

      logger.debug("Received gossip dataColumn", {
        ...payloadInput.getLogMeta(),
        currentSlot: chain.clock.currentSlot,
        peerId: peerIdStr,
        delaySec,
        secFromSlot,
        gossipSubnet,
        columnIndex: dataColumnSidecar.index,
        recvToValLatency,
        recvToValidation,
        validationTime,
      });

      return payloadInput;
    } catch (e) {
      if (e instanceof DataColumnSidecarGossipError && e.action === GossipAction.REJECT) {
        chain.persistInvalidSszValue(
          sszTypesFor(payloadInput.forkName as ForkPostGloas).DataColumnSidecar,
          dataColumnSidecar,
          `gossip_reject_slot_${slot}_index_${dataColumnSidecar.index}`
        );
      }

      throw e;
    } finally {
      verificationTimer?.();
    }
  }

  function handleValidBeaconBlock(
    blockInput: IBlockInput,
    peerIdStr: string,
    seenTimestampSec: number,
    clAttempt: ClGossipAttempt | undefined
  ): void {
    const signedBlock = blockInput.getBlock();
    const slot = signedBlock.message.slot;

    // Handler - MUST NOT `await`, to allow validation result to be propagated

    const delaySec = seenTimestampSec - computeTimeAtSlot(config, slot, chain.genesisTime);
    metrics?.gossipBlock.elapsedTimeTillReceived.observe({source: OpSource.gossip}, delaySec);
    chain.validatorMonitor?.registerBeaconBlock(OpSource.gossip, delaySec, signedBlock.message);
    const missingData = !blockInput.hasBlockAndAllData();
    if (missingData) {
      chain.logger.debug("Received gossip block, attempting fetch of unavailable data", blockInput.getLogMeta());
      // The data is not yet fully available, immediately trigger an aggressive pull via unknown block sync
      chain.emitter.emit(ChainEvent.incompleteBlockInput, {
        blockInput,
        peer: peerIdStr,
        source: BlockInputSource.gossip,
      });
      // immediately attempt fetch of data columns from execution engine
      chain.getBlobsTracker.triggerGetBlobs(blockInput);
    } else {
      metrics?.blockInputFetchStats.totalDataAvailableBlockInputs.inc();
      const blobCount = getBlobKzgCommitments(
        blockInput.forkName,
        signedBlock as SignedBeaconBlock<ForkPostDeneb>
      ).length;
      metrics?.blockInputFetchStats.totalDataAvailableBlockInputBlobs.inc(blobCount);
    }

    if (clAttempt) chain.clTelemetry?.handOver(blockInput, clAttempt);
    chain
      .processBlock(blockInput, {
        // block may be downloaded and processed by UnknownBlockSync
        ignoreIfKnown: true,
        // proposer signature already checked in validateBeaconBlock()
        validProposerSignature: true,
        // It's critical to keep a good number of mesh peers.
        // To do that, the Gossip Job Wait Time should be consistently <3s to avoid the behavior penalties in gossip
        // Gossip Job Wait Time depends on the BLS Job Wait Time
        // so `blsVerifyOnMainThread = true`: we want to verify signatures immediately without affecting the bls thread pool.
        // otherwise we can't utilize bls thread pool capacity and Gossip Job Wait Time can't be kept low consistently.
        // See https://github.com/ChainSafe/lodestar/issues/3792
        blsVerifyOnMainThread: true,
        // to track block process steps
        seenTimestampSec,
      })
      .then(() => {
        // Returns the delay between the start of `block.slot` and `current time`
        const delaySec = chain.clock.secFromSlot(slot);
        metrics?.gossipBlock.elapsedTimeTillProcessed.observe(delaySec);

        if (isForkPostGloas(blockInput.forkName)) {
          // we should have the payloadInput in the seen cache so no need getOrReload() here
          const payloadInput = chain.seenPayloadEnvelopeInputCache.get(blockInput.blockRootHex);
          // This payloadInput should have been created just after gossip validation
          if (!payloadInput) {
            throw Error(
              `PayloadEnvelopeInput not seeded for block ${blockInput.blockRootHex} during gossip processing`
            );
          }

          // Immediately attempt fetch of data columns from execution engine as the bid contains kzg commitments
          // which is all the information we need so there is no reason to delay until execution payload arrives
          // Columns fetched here feed payloadInput.addColumn, which resolves the waitForAllData of a
          // pending payload import. No processExecutionPayload trigger needed from this path.
          chain.getBlobsTracker.triggerGetBlobs(payloadInput);
        }
      })
      .catch((e) => {
        // Adjust verbosity based on error type
        let logLevel: LogLevel;

        if (e instanceof BlockError) {
          switch (e.type.code) {
            case BlockErrorCode.DATA_UNAVAILABLE:
              // Data did not arrive in time, BlockInputSync keeps pulling it and retries the import
              logLevel = LogLevel.debug;
              break;
            // ALREADY_KNOWN should not happen with ignoreIfKnown=true above
            // PARENT_BLOCK_UNKNOWN should not happen, we handled this in validateBeaconBlock() function above
            case BlockErrorCode.ALREADY_KNOWN:
            case BlockErrorCode.PARENT_BLOCK_UNKNOWN:
            case BlockErrorCode.PRESTATE_MISSING:
            case BlockErrorCode.EXECUTION_ENGINE_ERROR:
              // Errors might indicate an issue with our node or the connected EL client.
              logLevel = LogLevel.error;
              break;
            case BlockErrorCode.EXECUTION_ENGINE_INVALID:
              // Honest peers forward blocks before their EL verified the payload, they must not be downscored for it
              // https://github.com/ethereum/consensus-specs/blob/v1.7.2/specs/bellatrix/p2p-interface.md#why-allow-invalid-payloads-on-the-p2p-network
              logLevel = LogLevel.warn;
              break;
            default:
              // TODO: Should it use PeerId or string?
              core.reportPeer(peerIdStr, PeerAction.LowToleranceError, "BadGossipBlock");
              // Misbehaving peer, but could highlight an issue in another client
              logLevel = LogLevel.warn;
          }
        } else {
          // Any unexpected error
          logLevel = LogLevel.error;
        }
        metrics?.gossipBlock.processBlockErrors.inc({error: e instanceof BlockError ? e.type.code : "NOT_BLOCK_ERROR"});
        logger[logLevel]("Error processing block", {slot, root: blockInput.blockRootHex, peer: peerIdStr}, e as Error);
        // BlockInputSync retries the import of a block with missing data from this same BlockInput, pruning it here
        // would put later gossip columns into a new BlockInput that is never imported. The entry is released once the
        // block is persisted, BlockInputSync removes it, on finalization or by the cache size limit
        if (!missingData) {
          // TODO(fulu): Revisit when we prune block inputs
          chain.seenBlockInputCache.prune(blockInput.blockRootHex);
        }
      });
  }

  return {
    [GossipType.beacon_block]: async ({
      gossipData,
      topic,
      peerIdStr,
      seenTimestampSec,
    }: GossipHandlerParamGeneric<GossipType.beacon_block>) => {
      const {serializedData} = gossipData;
      const clAttempt = chain.clTelemetry?.attempt(serializedData);

      clAttempt?.onDecodeStart();
      let signedBlock: SignedBeaconBlock<ForkAll>;
      try {
        signedBlock = sszDeserialize(topic, serializedData);
      } catch (e) {
        clAttempt?.onDecodeFailed();
        throw e;
      }
      clAttempt?.onDecoded(() => getBlockObject(signedBlock.message, null));
      try {
        clAttempt?.onValidationStart();
        const blockInput = await validateBeaconBlock(signedBlock, topic.boundary.fork, peerIdStr, seenTimestampSec);
        clAttempt?.onAccepted(blockInput.getBlock(), () =>
          getBlockObject(signedBlock.message, blockInput.blockRootHex)
        );
        // Runs after the validation result is reported
        callAfterIO(() => {
          try {
            chain.serializedCache.set(signedBlock, serializedData);
            handleValidBeaconBlock(blockInput, peerIdStr, seenTimestampSec, clAttempt);
          } catch (e) {
            logger.debug(
              "Error handling gossip block",
              {slot: signedBlock.message.slot, root: blockInput.blockRootHex},
              e as Error
            );
          }
        });
      } catch (e) {
        clAttempt?.onRefused(e, signedBlock);
        // Spec: IGNORE the block, ie not to re-publish to peers
        // but we should still import an equivocating (REPEAT_PROPOSAL) block into fork choice because we don't
        // know if this block (or the 1st known block with same slot) will become canonical yet
        if (
          e instanceof BlockGossipError &&
          e.type.code === BlockErrorCode.REPEAT_PROPOSAL &&
          // Only a signature-verified sibling recorded in the seen cache is imported. The cache holds at most two
          // roots per proposer and slot, which bounds full imports over gossip to one alternate
          chain.seenBlockProposers.hasBlockSignature(
            signedBlock.message.slot,
            e.type.proposerIndex,
            e.type.root,
            signedBlock.signature
          ) &&
          // A sibling with an unknown parent cannot be imported, sync fetches it if its branch becomes relevant
          chain.forkChoice.getBlockHexDefaultStatus(toRootHex(signedBlock.message.parentRoot)) !== null &&
          (!isGloasBeaconBlock(signedBlock.message) ||
            chain.forkChoice.getBlockHexAndBlockHash(
              toRootHex(signedBlock.message.parentRoot),
              toRootHex(signedBlock.message.body.signedExecutionPayloadBid.message.parentBlockHash)
            ) !== null)
        ) {
          const blockInput = cacheSignatureVerifiedBlock(
            signedBlock,
            e.type.root,
            topic.boundary.fork,
            peerIdStr,
            seenTimestampSec,
            {unvalidated: false}
          );
          // We're returning IGNORE (thrown below), so this block is not forwarded to peers. Unlike the
          // happy path there is no rush to forward, so we don't need to wrap in callInNextEventLoop.
          chain.serializedCache.set(signedBlock, serializedData);
          // this is technically not a valid gossip block but gossip validation is a cheap subset of checks
          // this runs the full state transition, so importing an equivocating-but-valid block here is safe.
          handleValidBeaconBlock(blockInput, peerIdStr, seenTimestampSec, clAttempt);
        }
        // rethrow so gossipValidatorFn maps IGNORE -> TopicValidatorResult.Ignore (message not forwarded)
        throw e;
      }
    },

    [GossipType.data_column_sidecar]: async ({
      gossipData,
      topic,
      peerIdStr,
      seenTimestampSec,
    }: GossipHandlerParamGeneric<GossipType.data_column_sidecar>) => {
      const {fork} = topic.boundary;
      const {serializedData} = gossipData;
      const dataColumnSidecar = sszDeserialize(topic, serializedData);
      const dataColumnSlot = getDataColumnSidecarSlot(dataColumnSidecar);
      const index = dataColumnSidecar.index;
      const delaySec = chain.clock.secFromSlot(dataColumnSlot, seenTimestampSec);

      if (isForkPostGloas(fork)) {
        if (!isGloasDataColumnSidecar(dataColumnSidecar)) {
          throw new DataColumnSidecarGossipError(GossipAction.REJECT, {
            code: DataColumnSidecarErrorCode.INCORRECT_TYPE,
            slot: dataColumnSlot,
            columnIndex: index,
            fork,
          });
        }

        // After gloas, data columns are tracked in PayloadEnvelopeInput
        const payloadInput = await validatePayloadDataColumn(
          dataColumnSidecar,
          topic.subnet,
          peerIdStr,
          seenTimestampSec
        );
        // Handler - deferred to next event loop so the validation result propagates first
        callInNextEventLoop(() => {
          try {
            chain.serializedCache.set(dataColumnSidecar, serializedData);

            const payloadInputMeta = payloadInput.getLogMeta();
            const {receivedColumns} = payloadInputMeta;
            // it's not helpful to track every single column received
            // instead of that, track 1st, 8th, 16th 32th, 64th, and 128th column
            switch (receivedColumns) {
              case 1:
              case config.SAMPLES_PER_SLOT:
              case 2 * config.SAMPLES_PER_SLOT:
              case NUMBER_OF_COLUMNS / 4:
              case NUMBER_OF_COLUMNS / 2:
              case NUMBER_OF_COLUMNS:
                metrics?.dataColumns.elapsedTimeTillReceived.observe({receivedOrder: receivedColumns}, delaySec);
                break;
            }

            if (!payloadInput.hasComputedAllData()) {
              // if we've received at least half of the columns, trigger reconstruction of the rest
              if (receivedColumns >= NUMBER_OF_COLUMNS / 2) {
                chain.columnReconstructionTracker.triggerColumnReconstruction(payloadInput);
              }

              chain.logger.debug("Received gossip data column, payload envelope input not yet complete", {
                dataColumnIndex: index,
                ...payloadInputMeta,
              });
            }

            // NOTE: we do NOT call chain.processExecutionPayload here. That is triggered only by
            // envelope arrival (gossip or API). A pending payload import is awaiting
            // payloadInput.waitForAllData(); addColumn above will resolve it once hasAllData flips.

            scheduleIncompletePayloadEnvelope(payloadInput, peerIdStr);
          } catch (e) {
            logger.debug(
              "Error handling gossip data column",
              {slot: dataColumnSlot, root: payloadInput.blockRootHex, index},
              e as Error
            );
          }
        });
      } else {
        if (config.getForkSeq(dataColumnSlot) < ForkSeq.fulu) {
          throw new GossipActionError(GossipAction.REJECT, {code: "PRE_FULU_BLOCK"});
        }

        if (isGloasDataColumnSidecar(dataColumnSidecar)) {
          throw new DataColumnSidecarGossipError(GossipAction.REJECT, {
            code: DataColumnSidecarErrorCode.INCORRECT_TYPE,
            slot: dataColumnSlot,
            columnIndex: index,
            fork,
          });
        }

        // Before gloas, data columns are tracked in BlockInput
        const blockInput = await validateBeaconDataColumn(
          dataColumnSidecar,
          serializedData,
          topic.subnet,
          peerIdStr,
          seenTimestampSec
        );
        // Handler - deferred to next event loop so the validation result propagates first
        callInNextEventLoop(() => {
          try {
            chain.serializedCache.set(dataColumnSidecar, serializedData);
            const blockInputMeta = blockInput.getLogMeta();
            const {receivedColumns} = blockInputMeta;
            // it's not helpful to track every single column received
            // instead of that, track 1st, 8th, 16th 32th, 64th, and 128th column
            switch (receivedColumns) {
              case 1:
              case config.SAMPLES_PER_SLOT:
              case 2 * config.SAMPLES_PER_SLOT:
              case NUMBER_OF_COLUMNS / 4:
              case NUMBER_OF_COLUMNS / 2:
              case NUMBER_OF_COLUMNS:
                metrics?.dataColumns.elapsedTimeTillReceived.observe({receivedOrder: receivedColumns}, delaySec);
                break;
            }

            if (!blockInput.hasComputedAllData()) {
              // immediately attempt fetch of data columns from execution engine
              chain.getBlobsTracker.triggerGetBlobs(blockInput);
              // if we've received at least half of the columns, trigger reconstruction of the rest
              if (blockInput.columnCount >= NUMBER_OF_COLUMNS / 2) {
                chain.columnReconstructionTracker.triggerColumnReconstruction(blockInput);
              }
            }

            if (!blockInput.hasBlockAndAllData()) {
              const cutoffTimeMs = getCutoffTimeMs(chain, dataColumnSlot, BLOCK_AVAILABILITY_CUTOFF_MS);
              chain.logger.debug("Received gossip data column, waiting for full data availability", {
                msToWait: cutoffTimeMs,
                dataColumnIndex: index,
                ...blockInputMeta,
              });
              // do not await here to not delay gossip validation
              blockInput.waitForBlockAndAllData(cutoffTimeMs).catch((_e) => {
                chain.logger.debug(
                  "Waited for data after receiving gossip column. Cut-off reached so attempting to fetch remainder of BlockInput",
                  {
                    dataColumnIndex: index,
                    ...blockInputMeta,
                  }
                );
                chain.emitter.emit(ChainEvent.incompleteBlockInput, {
                  blockInput,
                  peer: peerIdStr,
                  source: BlockInputSource.gossip,
                });
              });
            }
          } catch (e) {
            logger.debug(
              "Error handling gossip data column",
              {slot: dataColumnSlot, root: blockInput.blockRootHex, index},
              e as Error
            );
          }
        });
      }
    },

    [GossipType.beacon_aggregate_and_proof]: async ({
      gossipData,
      topic,
      seenTimestampSec,
    }: GossipHandlerParamGeneric<GossipType.beacon_aggregate_and_proof>) => {
      const {serializedData} = gossipData;
      let validationResult: AggregateAndProofValidationResult;
      const signedAggregateAndProof = sszDeserialize(topic, serializedData);
      const {fork} = topic.boundary;

      try {
        validationResult = await validateGossipAggregateAndProof(fork, chain, signedAggregateAndProof, serializedData);
      } catch (e) {
        if (e instanceof AttestationError && e.action === GossipAction.REJECT) {
          chain.persistInvalidSszValue(
            sszTypesFor(fork).SignedAggregateAndProof,
            signedAggregateAndProof,
            "gossip_reject"
          );
        }
        throw e;
      }

      // Handler - deferred to next event loop so the validation result propagates first
      const {indexedAttestation, committeeValidatorIndices, attDataRootHex} = validationResult;
      callInNextEventLoop(() => {
        try {
          chain.validatorMonitor?.registerGossipAggregatedAttestation(
            seenTimestampSec,
            signedAggregateAndProof,
            indexedAttestation
          );
          const aggregatedAttestation = signedAggregateAndProof.message.aggregate;

          const insertOutcome = chain.aggregatedAttestationPool.add(
            aggregatedAttestation,
            attDataRootHex,
            indexedAttestation.attestingIndices.length,
            committeeValidatorIndices
          );
          metrics?.opPool.aggregatedAttestationPool.gossipInsertOutcome.inc({insertOutcome});

          if (!options.dontSendGossipAttestationsToForkchoice) {
            chain.forkChoice.onAttestation(indexedAttestation, attDataRootHex);
          }

          chain.emitter.emit(routes.events.EventType.attestation, signedAggregateAndProof.message.aggregate);
        } catch (e) {
          logger.debug(
            "Error handling gossip aggregate and proof",
            {
              slot: signedAggregateAndProof.message.aggregate.data.slot,
              root: toRootHex(signedAggregateAndProof.message.aggregate.data.beaconBlockRoot),
            },
            e as Error
          );
        }
      });
    },

    [GossipType.attester_slashing]: async ({
      gossipData,
      topic,
    }: GossipHandlerParamGeneric<GossipType.attester_slashing>) => {
      const {serializedData} = gossipData;
      const {fork} = topic.boundary;
      const attesterSlashing = sszDeserialize(topic, serializedData);
      const verifiedDomains = await validateGossipAttesterSlashing(chain, attesterSlashing);

      // Handler - deferred to next event loop so the validation result propagates first
      callInNextEventLoop(() => {
        try {
          // Only the attesting indices and the data are read until the slashing is included in a block
          chain.opPool.insertAttesterSlashing(fork, attesterSlashing as AttesterSlashing, verifiedDomains);
          chain.forkChoice.onAttesterSlashing(attesterSlashing as AttesterSlashing);
          chain.emitter.emit(routes.events.EventType.attesterSlashing, attesterSlashing);
        } catch (e) {
          logger.debug(
            "Error handling gossip attester slashing",
            {slot: attesterSlashing.attestation1.data.slot},
            e as Error
          );
        }
      });
    },

    [GossipType.proposer_slashing]: async ({
      gossipData,
      topic,
    }: GossipHandlerParamGeneric<GossipType.proposer_slashing>) => {
      const {serializedData} = gossipData;
      const proposerSlashing = sszDeserialize(topic, serializedData);
      const verifiedDomain = await validateGossipProposerSlashing(chain, proposerSlashing);

      // Handler - deferred to next event loop so the validation result propagates first
      callInNextEventLoop(() => {
        try {
          chain.opPool.insertProposerSlashing(proposerSlashing, verifiedDomain);
          chain.emitter.emit(routes.events.EventType.proposerSlashing, proposerSlashing);
        } catch (e) {
          logger.debug(
            "Error handling gossip proposer slashing",
            {
              slot: proposerSlashing.signedHeader1.message.slot,
              proposerIndex: proposerSlashing.signedHeader1.message.proposerIndex,
            },
            e as Error
          );
        }
      });
    },

    [GossipType.voluntary_exit]: async ({gossipData, topic}: GossipHandlerParamGeneric<GossipType.voluntary_exit>) => {
      const {serializedData} = gossipData;
      const voluntaryExit = sszDeserialize(topic, serializedData);
      await validateGossipVoluntaryExit(chain, voluntaryExit);

      // Handler - deferred to next event loop so the validation result propagates first
      callInNextEventLoop(() => {
        try {
          chain.opPool.insertVoluntaryExit(voluntaryExit);
          chain.emitter.emit(routes.events.EventType.voluntaryExit, voluntaryExit);
        } catch (e) {
          logger.debug(
            "Error handling gossip voluntary exit",
            {epoch: voluntaryExit.message.epoch, validatorIndex: voluntaryExit.message.validatorIndex},
            e as Error
          );
        }
      });
    },

    [GossipType.sync_committee_contribution_and_proof]: async ({
      gossipData,
      topic,
    }: GossipHandlerParamGeneric<GossipType.sync_committee_contribution_and_proof>) => {
      const {serializedData} = gossipData;
      const contributionAndProof = sszDeserialize(topic, serializedData);
      const {syncCommitteeParticipantIndices} = await validateSyncCommitteeGossipContributionAndProof(
        chain,
        contributionAndProof
      ).catch((e) => {
        if (e instanceof SyncCommitteeError && e.action === GossipAction.REJECT) {
          chain.persistInvalidSszValue(ssz.altair.SignedContributionAndProof, contributionAndProof, "gossip_reject");
        }
        throw e;
      });

      // Handler - deferred to next event loop so the validation result propagates first
      callInNextEventLoop(() => {
        try {
          chain.validatorMonitor?.registerGossipSyncContributionAndProof(
            contributionAndProof.message,
            syncCommitteeParticipantIndices
          );
          const insertOutcome = chain.syncContributionAndProofPool.add(
            contributionAndProof.message,
            syncCommitteeParticipantIndices.length
          );
          metrics?.opPool.syncContributionAndProofPool.gossipInsertOutcome.inc({insertOutcome});
          chain.emitter.emit(routes.events.EventType.contributionAndProof, contributionAndProof);
        } catch (e) {
          logger.debug(
            "Error handling gossip contribution and proof",
            {
              slot: contributionAndProof.message.contribution.slot,
              subcommitteeIndex: contributionAndProof.message.contribution.subcommitteeIndex,
            },
            e as Error
          );
        }
      });
    },

    [GossipType.sync_committee]: async ({gossipData, topic}: GossipHandlerParamGeneric<GossipType.sync_committee>) => {
      const {serializedData} = gossipData;
      const syncCommittee = sszDeserialize(topic, serializedData);
      const {subnet} = topic;
      let indicesInSubcommittee: number[] = [0];
      try {
        indicesInSubcommittee = (await validateGossipSyncCommittee(chain, syncCommittee, subnet)).indicesInSubcommittee;
      } catch (e) {
        if (e instanceof SyncCommitteeError && e.action === GossipAction.REJECT) {
          chain.persistInvalidSszValue(ssz.altair.SyncCommitteeMessage, syncCommittee, "gossip_reject");
        }
        throw e;
      }

      // Handler - deferred to next event loop so the validation result propagates first
      // add for ALL positions this validator holds in the subcommittee
      callInNextEventLoop(() => {
        try {
          for (const indexInSubcommittee of indicesInSubcommittee) {
            const insertOutcome = chain.syncCommitteeMessagePool.add(subnet, syncCommittee, indexInSubcommittee);
            metrics?.opPool.syncCommitteeMessagePoolInsertOutcome.inc({insertOutcome});
          }
        } catch (e) {
          logger.debug(
            "Error handling gossip sync committee",
            {slot: syncCommittee.slot, subnet, validatorIndex: syncCommittee.validatorIndex},
            e as Error
          );
        }
      });
    },

    [GossipType.light_client_finality_update]: async ({
      gossipData,
      topic,
    }: GossipHandlerParamGeneric<GossipType.light_client_finality_update>) => {
      const {serializedData} = gossipData;
      const lightClientFinalityUpdate = sszDeserialize(topic, serializedData);
      validateLightClientFinalityUpdate(config, chain, lightClientFinalityUpdate);
    },

    [GossipType.light_client_optimistic_update]: async ({
      gossipData,
      topic,
    }: GossipHandlerParamGeneric<GossipType.light_client_optimistic_update>) => {
      const {serializedData} = gossipData;
      const lightClientOptimisticUpdate = sszDeserialize(topic, serializedData);
      validateLightClientOptimisticUpdate(config, chain, lightClientOptimisticUpdate);
    },

    // blsToExecutionChange is to be generated and validated against GENESIS_FORK_VERSION
    [GossipType.bls_to_execution_change]: async ({
      gossipData,
      topic,
    }: GossipHandlerParamGeneric<GossipType.bls_to_execution_change>) => {
      const {serializedData} = gossipData;
      const blsToExecutionChange = sszDeserialize(topic, serializedData);
      await validateGossipBlsToExecutionChange(chain, blsToExecutionChange);

      // Handler - deferred to next event loop so the validation result propagates first
      callInNextEventLoop(() => {
        try {
          chain.opPool.insertBlsToExecutionChange(blsToExecutionChange);
          chain.emitter.emit(routes.events.EventType.blsToExecutionChange, blsToExecutionChange);
        } catch (e) {
          logger.debug(
            "Error handling gossip bls to execution change",
            {validatorIndex: blsToExecutionChange.message.validatorIndex},
            e as Error
          );
        }
      });
    },
    [GossipType.execution_payload]: async ({
      gossipData,
      topic,
      peerIdStr,
      seenTimestampSec,
    }: GossipHandlerParamGeneric<GossipType.execution_payload>) => {
      const {serializedData} = gossipData;
      const clAttempt = chain.clTelemetry?.attempt(serializedData);
      let signedEnvelope: SignedExecutionPayloadEnvelope;
      try {
        clAttempt?.onValidationStart();
        validateGossipExecutionPayloadEnvelopeSerialized(chain, serializedData);
        clAttempt?.onDecodeStart();
        signedEnvelope = sszDeserialize(topic, serializedData);
      } catch (e) {
        clAttempt?.onNotDecoded(e);
        throw e;
      }
      const envelope = signedEnvelope.message;
      clAttempt?.onDecoded(() => getEnvelopeObject(envelope));

      // unlike BlockInput, we send the envelope into UnknownBlockInput sync
      // inside the sync it'll reconcile into PayloadEnvelopeInput and share the same cache with gossip
      try {
        await validateGossipExecutionPayloadEnvelope(chain, signedEnvelope);
      } catch (e) {
        clAttempt?.onRefused(e);
        if (e instanceof ExecutionPayloadEnvelopeError) {
          const {beaconBlockRoot} = signedEnvelope.message;
          const slot = signedEnvelope.message.payload.slotNumber;
          logger.debug("Gossip envelope has error", {slot, root: toRootHex(beaconBlockRoot), code: e.type.code});

          if (e.action === GossipAction.REJECT) {
            const envelopeType = chain.config.getPostGloasForkTypes(slot).SignedExecutionPayloadEnvelope;
            chain.persistInvalidSszValue(envelopeType, signedEnvelope, `gossip_reject_slot_${slot}`);
          }
        }

        throw e;
      }

      const slot = envelope.payload.slotNumber;
      const delaySec = chain.clock.secFromSlot(slot, seenTimestampSec);

      logger.debug("Received gossip payload envelope", {
        slot,
        currentSlot: chain.clock.currentSlot,
        peerId: peerIdStr,
        blockRoot: toRootHex(envelope.beaconBlockRoot),
        delaySec,
      });

      metrics?.gossipExecutionPayloadEnvelope.elapsedTimeTillReceived.observe({source: OpSource.gossip}, delaySec);
      chain.validatorMonitor?.registerExecutionPayloadEnvelope(OpSource.gossip, delaySec, signedEnvelope);

      const blockRootHex = toRootHex(envelope.beaconBlockRoot);
      // a gossip payload cannot be `MAX_PAYLOAD_ENVELOPE_INPUT_CACHE_SIZE` slots after the block
      // otherwise it'll get to UnknownBlockInput flow
      const payloadInput = chain.seenPayloadEnvelopeInputCache.get(blockRootHex);

      if (!payloadInput) {
        // This shouldn't happen because beacon block should have been imported and thus payload input should have been created.
        const error = new ExecutionPayloadEnvelopeError(GossipAction.IGNORE, {
          code: ExecutionPayloadEnvelopeErrorCode.PAYLOAD_ENVELOPE_INPUT_MISSING,
          blockRoot: blockRootHex,
        });
        clAttempt?.onRefused(error);
        throw error;
      }
      clAttempt?.onAccepted(signedEnvelope, () => getEnvelopeObject(envelope));

      // Add the envelope in the same tick as validation, otherwise a by-root download that completes
      // before the next event loop sees no envelope, validates it again and adds it first
      if (!payloadInput.hasPayloadEnvelope()) {
        chain.serializedCache.set(signedEnvelope, serializedData);

        payloadInput.addPayloadEnvelope({
          envelope: signedEnvelope,
          source: PayloadEnvelopeInputSource.gossip,
          seenTimestampSec,
          peerIdStr,
        });
      }

      // Handler - deferred to next event loop so the validation result propagates first
      callInNextEventLoop(() => {
        try {
          scheduleIncompletePayloadEnvelope(payloadInput, peerIdStr);

          chain.emitter.emit(routes.events.EventType.executionPayloadGossip, {
            slot,
            builderIndex: envelope.builderIndex,
            blockHash: toRootHex(envelope.payload.blockHash),
            blockRoot: blockRootHex,
          });

          // Signature is verified above only for this envelope, one added by another source is verified at import
          const validSignature = payloadInput.getPayloadEnvelope() === signedEnvelope;
          chain.processExecutionPayload(payloadInput, {validSignature}).catch((e) => {
            // Adjust verbosity based on error type
            let logLevel: LogLevel;

            if (e instanceof PayloadError) {
              switch (e.type.code) {
                case PayloadErrorCode.DATA_UNAVAILABLE:
                  // Columns did not arrive in time, BlockInputSync keeps pulling them and retries the import
                  logLevel = LogLevel.debug;
                  break;
                // BLOCK_NOT_IN_FORK_CHOICE should not happen, validateGossipExecutionPayloadEnvelope above
                // already verified the block is in fork choice
                case PayloadErrorCode.BLOCK_NOT_IN_FORK_CHOICE:
                case PayloadErrorCode.MISS_BLOCK_STATE:
                case PayloadErrorCode.EXECUTION_ENGINE_ERROR:
                  // Errors might indicate an issue with our node or the connected EL client
                  logLevel = LogLevel.error;
                  break;
                case PayloadErrorCode.BLOCK_EXECUTION_INVALID:
                  logLevel = LogLevel.warn;
                  break;
                // INVALID_SIGNATURE only happens for an envelope added by another source
                case PayloadErrorCode.INVALID_SIGNATURE:
                case PayloadErrorCode.ENVELOPE_VERIFICATION_ERROR:
                case PayloadErrorCode.EXECUTION_ENGINE_INVALID:
                  // Penalize only when the stored envelope is the one this peer sent, not one added by another source.
                  // Honest peers forward payloads before their EL verified them, same as for blocks above
                  if (validSignature && e.type.code !== PayloadErrorCode.EXECUTION_ENGINE_INVALID) {
                    core.reportPeer(peerIdStr, PeerAction.LowToleranceError, "BadGossipPayload");
                  }
                  // The builder may have signed another envelope that is valid, keeping this one would make
                  // by-root and range sync reuse it and never import the payload
                  chain.seenPayloadEnvelopeInputCache.removeInvalid(payloadInput);
                  // Misbehaving peer, but could highlight an issue in another client
                  logLevel = LogLevel.warn;
                  break;
              }
            } else {
              // Any unexpected error
              logLevel = LogLevel.error;
            }
            metrics?.gossipExecutionPayloadEnvelope.processPayloadErrors.inc({
              error: e instanceof PayloadError ? e.type.code : "NOT_PAYLOAD_ERROR",
            });
            chain.logger[logLevel](
              "Error processing execution payload from gossip",
              {slot, root: blockRootHex, peer: peerIdStr},
              e as Error
            );
          });
        } catch (e) {
          logger.debug("Error handling gossip execution payload", {slot, root: blockRootHex}, e as Error);
        }
      });
    },
    [GossipType.payload_attestation_message]: async ({
      gossipData,
      topic,
      seenTimestampSec,
    }: GossipHandlerParamGeneric<GossipType.payload_attestation_message>) => {
      const {serializedData} = gossipData;
      const payloadAttestationMessage = sszDeserialize(topic, serializedData);
      const validationResult = await validateGossipPayloadAttestationMessage(chain, payloadAttestationMessage);

      // Handler - deferred to next event loop so the validation result propagates first
      callInNextEventLoop(() => {
        try {
          const delaySec = chain.clock.secFromSlot(payloadAttestationMessage.data.slot, seenTimestampSec);
          metrics?.gossipPayloadAttestationMessage.elapsedTimeTillReceived.observe({source: OpSource.gossip}, delaySec);
          // Izar blocks carry no payload attestations, only fork choice counts the votes
          if (!isForkPostIzar(topic.boundary.fork)) {
            try {
              const nextSlotProposer = chain.getHeadState().getBeaconProposer(payloadAttestationMessage.data.slot + 1);
              if (chain.beaconProposerCache.has(nextSlotProposer)) {
                const insertOutcome = chain.payloadAttestationPool.add(
                  payloadAttestationMessage,
                  validationResult.attDataRootHex,
                  validationResult.validatorCommitteeIndices
                );
                metrics?.opPool.payloadAttestationPool.gossipInsertOutcome.inc({insertOutcome});
              }
            } catch (e) {
              logger.debug(
                "Error adding to payloadAttestation pool",
                {
                  slot: payloadAttestationMessage.data.slot,
                  root: toRootHex(payloadAttestationMessage.data.beaconBlockRoot),
                },
                e as Error
              );
            }
          }

          // Gossip accepts adjacent slots within the clock disparity but fork choice only counts the current slot
          if (payloadAttestationMessage.data.slot === chain.clock.currentSlot) {
            chain.forkChoice.notifyPtcMessages(
              toRootHex(payloadAttestationMessage.data.beaconBlockRoot),
              payloadAttestationMessage.data.slot,
              validationResult.validatorCommitteeIndices,
              payloadAttestationMessage.data.payloadPresent,
              payloadAttestationMessage.data.blobDataAvailable
            );
          }

          chain.emitter.emit(routes.events.EventType.payloadAttestationMessage, {
            version: config.getForkName(payloadAttestationMessage.data.slot),
            data: payloadAttestationMessage,
          });
        } catch (e) {
          logger.debug(
            "Error handling gossip payload attestation message",
            {
              slot: payloadAttestationMessage.data.slot,
              root: toRootHex(payloadAttestationMessage.data.beaconBlockRoot),
            },
            e as Error
          );
        }
      });
    },
    [GossipType.execution_payload_bid]: async ({
      gossipData,
      topic,
      seenTimestampSec,
    }: GossipHandlerParamGeneric<GossipType.execution_payload_bid>) => {
      const {serializedData} = gossipData;
      const executionPayloadBid = sszDeserialize(topic, serializedData);
      const {proposerIndex} = await validateGossipExecutionPayloadBid(chain, executionPayloadBid);

      // negative for a bid of the next slot
      const elapsedSec = chain.clock.secFromSlot(executionPayloadBid.message.slot, seenTimestampSec);
      // Pool the bid before yielding, a builder ban in between would not find it to lower the highest value
      const insertOutcome = chain.executionPayloadBidPool.add(executionPayloadBid, Math.floor(elapsedSec * 1000));

      // Handler - deferred to next event loop so the validation result propagates first
      callInNextEventLoop(() => {
        try {
          metrics?.gossipExecutionPayloadBid.elapsedTimeTillReceived.observe({source: OpSource.gossip}, elapsedSec);
          metrics?.opPool.executionPayloadBidPool.gossipInsertOutcome.inc({insertOutcome});

          chain.validatorMonitor?.registerExecutionPayloadBid(
            OpSource.gossip,
            proposerIndex,
            executionPayloadBid.message
          );

          chain.emitter.emit(routes.events.EventType.executionPayloadBid, {
            version: config.getForkName(executionPayloadBid.message.slot),
            data: executionPayloadBid,
          });
        } catch (e) {
          logger.debug(
            "Error handling gossip execution payload bid",
            {
              slot: executionPayloadBid.message.slot,
              root: toRootHex(executionPayloadBid.message.parentBlockRoot),
              proposerIndex,
            },
            e as Error
          );
        }
      });
    },
    [GossipType.proposer_preferences]: async ({
      gossipData,
      topic,
    }: GossipHandlerParamGeneric<GossipType.proposer_preferences>) => {
      const {serializedData} = gossipData;
      const signedProposerPreferences = sszDeserialize(topic, serializedData);
      await validateGossipProposerPreferences(chain, signedProposerPreferences);

      // Handler - deferred to next event loop so the validation result propagates first
      callInNextEventLoop(() => {
        try {
          chain.emitter.emit(routes.events.EventType.proposerPreferences, {
            version: config.getForkName(signedProposerPreferences.message.proposalSlot),
            data: signedProposerPreferences,
          });
        } catch (e) {
          logger.debug(
            "Error handling gossip proposer preferences",
            {proposalSlot: signedProposerPreferences.message.proposalSlot},
            e as Error
          );
        }
      });
    },
  };
}

/**
 * For now, only beacon_attestation topic is batched.
 */
function getBatchHandlers(modules: ValidatorFnsModules, options: GossipHandlerOpts): BatchGossipHandlers {
  const {chain, metrics, logger, aggregatorTracker} = modules;
  return {
    [GossipType.beacon_attestation]: async (
      gossipHandlerParams: GossipHandlerParamGeneric<GossipType.beacon_attestation>[]
    ): Promise<(null | AttestationError)[]> => {
      const results: (null | AttestationError)[] = [];
      const attestationCount = gossipHandlerParams.length;
      if (attestationCount === 0) {
        return results;
      }
      // all attestations should have same attestation data as filtered by network processor
      const {fork} = gossipHandlerParams[0].topic.boundary;
      const validationParams = gossipHandlerParams.map((param) => ({
        attestation: null,
        serializedData: param.gossipData.serializedData,
        attSlot: param.gossipData.msgSlot,
        attDataBase64: param.gossipData.indexed,
        subnet: param.topic.subnet,
      })) as GossipAttestation[];
      const {results: validationResults, batchableBls} = await validateGossipAttestationsSameAttData(
        fork,
        chain,
        validationParams
      );
      // verdicts computed synchronously and returned immediately
      for (const validationResult of validationResults) {
        results.push(validationResult.err ? (validationResult.err as AttestationError) : null);
      }

      if (batchableBls) {
        metrics?.gossipAttestation.attestationBatchHistogram.observe(attestationCount);
      } else {
        metrics?.gossipAttestation.attestationNonBatchCount.inc(attestationCount);
      }

      // Handler - deferred to next event loop so the validation result propagates first.
      callInNextEventLoop(() => {
        for (const [i, validationResult] of validationResults.entries()) {
          if (validationResult.err) continue;
          const {
            indexedAttestation,
            attDataRootHex,
            attestation,
            committeeIndex,
            validatorCommitteeIndex,
            committeeSize,
            subnet,
          } = validationResult.result;
          try {
            chain.validatorMonitor?.registerGossipUnaggregatedAttestation(
              gossipHandlerParams[i].seenTimestampSec,
              indexedAttestation
            );

            if (isForkPostIzar(fork)) {
              // attestations are not aggregated, a proposer packs the single attestations
              try {
                chain.izarAttestationPool.add(attestation as SingleAttestation<ForkPostIzar>, attDataRootHex);
              } catch (e) {
                logger.debug(
                  "Error adding gossip single attestation to pool",
                  {slot: indexedAttestation.data.slot, committeeIndex, subnet, attDataRoot: attDataRootHex},
                  e as Error
                );
              }
            }

            try {
              // Node may be subscribe to extra subnets (long-lived random subnets). For those, validate the messages
              // but don't add to attestation pool, to save CPU and RAM
              if (!isForkPostIzar(fork) && aggregatorTracker.shouldAggregate(subnet, indexedAttestation.data.slot)) {
                const insertOutcome = chain.attestationPool.add(
                  committeeIndex,
                  attestation,
                  attDataRootHex,
                  validatorCommitteeIndex,
                  committeeSize
                );
                metrics?.opPool.attestationPool.gossipInsertOutcome.inc({insertOutcome});
              }
            } catch (e) {
              logger.debug("Error adding gossip unaggregated attestation to pool", {subnet}, e as Error);
            }

            // Collected only for vote slots that an upcoming block of a connected validator can include
            if (
              isForkPostElectra(fork) &&
              !isForkPostIzar(fork) &&
              chain.proposerTracker.shouldCollect(indexedAttestation.data.slot)
            ) {
              try {
                const insertOutcome = chain.singleAttestationPool.add(
                  attestation as SingleAttestation<ForkPostElectra>,
                  attDataRootHex,
                  validatorCommitteeIndex,
                  committeeSize
                );
                metrics?.opPool.singleAttestationPool.gossipInsertOutcome.inc({insertOutcome});
              } catch (e) {
                logger.debug(
                  "Error adding gossip single attestation to pool",
                  {
                    slot: indexedAttestation.data.slot,
                    committeeIndex,
                    validatorCommitteeIndex,
                    validatorIndex: (attestation as SingleAttestation<ForkPostElectra>).attesterIndex,
                    subnet,
                    attDataRoot: attDataRootHex,
                  },
                  e as Error
                );
              }
            }

            // Separate boundary: a pool insertion error above must not skip the fork-choice vote
            if (!options.dontSendGossipAttestationsToForkchoice) {
              try {
                chain.forkChoice.onAttestation(indexedAttestation, attDataRootHex);
              } catch (e) {
                logger.debug("Error adding gossip unaggregated attestation to forkchoice", {subnet}, e as Error);
              }
            }

            if (isForkPostElectra(fork)) {
              chain.emitter.emit(
                routes.events.EventType.singleAttestation,
                attestation as SingleAttestation<ForkPostElectra>
              );
            } else {
              chain.emitter.emit(routes.events.EventType.attestation, attestation as SingleAttestation<ForkPreElectra>);
              chain.emitter.emit(
                routes.events.EventType.singleAttestation,
                toElectraSingleAttestation(
                  attestation as SingleAttestation<ForkPreElectra>,
                  indexedAttestation.attestingIndices[0]
                )
              );
            }
          } catch (e) {
            logger.debug("Error handling gossip attestation", {slot: indexedAttestation.data.slot, subnet}, e as Error);
          }
        }
      });

      return results;
    },
  };
}

/**
 * Retry validation if the referenced block is imported in time.
 */
export async function validateGossipFnRetryUnknownRoot<T>(
  fn: () => Promise<T>,
  network: INetwork,
  chain: IBeaconChain,
  slot: Slot,
  blockRoot: Root
): Promise<T> {
  let unknownBlockRootRetries = 0;
  while (true) {
    try {
      return await fn();
    } catch (e) {
      const isUnknownAttestationRoot =
        e instanceof AttestationError && e.type.code === AttestationErrorCode.UNKNOWN_OR_PREFINALIZED_BEACON_BLOCK_ROOT;
      const isUnknownPayloadAttestationRoot =
        e instanceof PayloadAttestationError && e.type.code === PayloadAttestationErrorCode.UNKNOWN_BLOCK_ROOT;
      // Contributions check the block root before the slot. Only wait for a contribution that can still be valid.
      const isUnknownSyncCommitteeRoot =
        e instanceof SyncCommitteeError &&
        e.type.code === SyncCommitteeErrorCode.UNKNOWN_BEACON_BLOCK_ROOT &&
        chain.clock.isCurrentSlotGivenGossipDisparity(slot);

      if (isUnknownAttestationRoot || isUnknownPayloadAttestationRoot || isUnknownSyncCommitteeRoot) {
        if (unknownBlockRootRetries === 0) {
          // Trigger unknown block root search here
          const rootHex = toRootHex(blockRoot);
          network.searchUnknownBlock({slot, root: rootHex}, BlockInputSource.gossip);
        }

        if (unknownBlockRootRetries++ < MAX_UNKNOWN_BLOCK_ROOT_RETRIES) {
          const foundBlock = await chain.waitForBlock(slot, toRootHex(blockRoot));
          // Returns true if the block was found on time. In that case, try to get it from the fork-choice again.
          // Otherwise, throw the error below.
          if (foundBlock) {
            continue;
          }
        }
      }

      throw e;
    }
  }
}

function getCutoffTimeMs(
  chain: {config: ChainForkConfig; genesisTime: UintNum64; logger: Logger},
  blockSlot: Slot,
  cutoffMsFromSlotStart: number
): number {
  return Math.max(
    computeTimeAtSlot(chain.config, blockSlot, chain.genesisTime) * 1000 + cutoffMsFromSlotStart - Date.now(),
    0
  );
}

/**
 * [IGNORE] The sidecar is the first sidecar for the tuple (block_header.slot, block_header.proposer_index, sidecar.index)
 * with valid header signature, sidecar inclusion proof, and kzg proof
 */
function isRepeatColumnProposal(
  chain: IBeaconChain,
  dataColumnSidecar: fulu.DataColumnSidecar,
  blockRootHex: RootHex
): boolean {
  const {slot, proposerIndex} = dataColumnSidecar.signedBlockHeader.message;
  return chain.seenDataColumnSidecars.isRepeatProposal(slot, proposerIndex, dataColumnSidecar.index, blockRootHex);
}

function repeatColumnProposalError(
  dataColumnSidecar: fulu.DataColumnSidecar,
  blockRootHex: RootHex
): DataColumnSidecarGossipError {
  const {slot, proposerIndex} = dataColumnSidecar.signedBlockHeader.message;
  return new DataColumnSidecarGossipError(GossipAction.IGNORE, {
    code: DataColumnSidecarErrorCode.REPEAT_PROPOSAL,
    slot,
    proposerIndex,
    columnIndex: dataColumnSidecar.index,
    root: blockRootHex,
  });
}

function observeColumnBlockHeader(
  chain: IBeaconChain,
  signedBlockHeader: SignedBeaconBlockHeader<ForkAll>,
  blockRootHex: RootHex
): void {
  const {slot, proposerIndex} = signedBlockHeader.message;
  chain.seenBlockProposers.observeBlockRoot(slot, proposerIndex, blockRootHex, signedBlockHeader);
  if (chain.seenBlockProposers.isEquivocating(slot, proposerIndex)) {
    chain.processProposerEquivocation(slot, proposerIndex);
  }
}

async function observeRepeatColumnProposal(
  chain: IBeaconChain,
  dataColumnSidecar: fulu.DataColumnSidecar,
  blockRootHex: RootHex
): Promise<void> {
  const {signedBlockHeader} = dataColumnSidecar;
  const {slot, proposerIndex} = signedBlockHeader.message;
  // Only needed as slashing evidence, so verify at most one conflicting header per slot and proposer
  if (
    chain.seenBlockProposers.hasBlockRoot(slot, proposerIndex, blockRootHex) ||
    chain.seenBlockProposers.isEquivocating(slot, proposerIndex) ||
    !chain.seenDataColumnSidecars.markEvidenceCheck(slot, proposerIndex)
  ) {
    return;
  }

  const signatureSet = getBlockHeaderProposerSignatureSetByHeaderSlot(chain.config, signedBlockHeader);
  if (await chain.bls.verifySignatureSets([signatureSet])) {
    observeColumnBlockHeader(chain, signedBlockHeader, blockRootHex);
  }
}
