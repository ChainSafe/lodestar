import {routes} from "@lodestar/api";
import {ApiError, ApplicationMethods} from "@lodestar/api/server";
import {PayloadStatus} from "@lodestar/fork-choice";
import {
  BUILDER_INDEX_SELF_BUILD,
  ForkAll,
  ForkPostBellatrix,
  ForkPostFulu,
  ForkPostGloas,
  ForkPreBellatrix,
  ForkPreGloas,
  NUMBER_OF_COLUMNS,
  SLOTS_PER_HISTORICAL_ROOT,
  isForkPostBellatrix,
  isForkPostDeneb,
  isForkPostFulu,
  isForkPostGloas,
} from "@lodestar/params";
import {
  computeTimeAtSlot,
  isStatePostGloas,
  reconstructSignedBlockContents,
  signedBeaconBlockToBlinded,
  signedBlockToSignedHeader,
} from "@lodestar/state-transition";
import {
  BeaconBlockBody,
  ProducedBlockSource,
  RootHex,
  SignedBeaconBlock,
  SignedBlindedBeaconBlock,
  SignedBlockContents,
  SignedExecutionPayloadEnvelope,
  Slot,
  WithOptionalBytes,
  deneb,
  fulu,
  gloas,
  isDenebBlockContents,
  isSignedExecutionPayloadEnvelopeContents,
  sszTypesFor,
} from "@lodestar/types";
import {
  byteArrayEquals,
  fromHex,
  isAdversarialSlot,
  isRootHex,
  prettyGweiToEth,
  sleep,
  toHex,
  toRootHex,
} from "@lodestar/utils";
import {BlockInputSource, isBlockInputColumns} from "../../../../chain/blocks/blockInput/index.js";
import {PayloadEnvelopeInputSource} from "../../../../chain/blocks/payloadEnvelopeInput/index.js";
import {ImportBlockOpts} from "../../../../chain/blocks/types.js";
import {verifyBlocksInEpoch} from "../../../../chain/blocks/verifyBlock.js";
import {verifyExecutionPayloadEnvelope} from "../../../../chain/blocks/verifyExecutionPayloadEnvelope.js";
import {BeaconChain} from "../../../../chain/chain.js";
import {ChainEvent} from "../../../../chain/emitter.js";
import {
  BlockError,
  BlockErrorCode,
  BlockGossipError,
  EnvelopeReconstructionError,
  EnvelopeReconstructionErrorCode,
  ExecutionPayloadEnvelopeError,
  ExecutionPayloadEnvelopeErrorCode,
} from "../../../../chain/errors/index.js";
import {
  BlockType,
  ProduceFullBellatrix,
  ProduceFullDeneb,
  ProduceFullFulu,
  ProduceFullGloas,
} from "../../../../chain/produceBlock/index.js";
import {RegenCaller} from "../../../../chain/regen/index.js";
import {validateGossipBlock, verifyBlockProposerSignature} from "../../../../chain/validation/block.js";
import {validateGossipExecutionPayloadBid} from "../../../../chain/validation/executionPayloadBid.js";
import {validateApiExecutionPayloadEnvelope} from "../../../../chain/validation/executionPayloadEnvelope.js";
import {OpSource} from "../../../../chain/validatorMonitor.js";
import {GossipType, GossipTypeMap} from "../../../../network/gossip/interface.js";
import {
  computePreFuluKzgCommitmentsInclusionProof,
  kzgCommitmentToVersionedHash,
  reconstructBlobs,
} from "../../../../util/blobs.js";
import {
  getBlobKzgCommitments,
  getDataColumnSidecarsFromBlock,
  getGloasDataColumnSidecars,
} from "../../../../util/dataColumns.js";
import {isOptimisticBlock} from "../../../../util/forkChoice.js";
import {kzg} from "../../../../util/kzg.js";
import {promiseAllMaybeAsync} from "../../../../util/promises.js";
import {ApiOptions} from "../../../options.js";
import {envelopeSpamTargets} from "../../adversarial.js";
import {ValidationError} from "../../errors.js";
import {ApiModules} from "../../types.js";
import {assertUniqueItems} from "../../utils.js";
import {getBlockResponse, toBeaconHeaderResponse} from "./utils.js";

type PublishBlockOpts = ImportBlockOpts;

/**
 * Validator clock may be advanced from beacon's clock. If the validator requests a resource in a
 * future slot, wait some time instead of rejecting the request because it's in the future
 */
const MAX_API_CLOCK_DISPARITY_MS = 1000;

/**
 * PeerID of identity keypair to signal self for score reporting
 */
const IDENTITY_PEER_ID = ""; // TODO: Compute identity keypair

/**
 * ADVERSARIAL (devnet test only): with --adversarial.delay.blockAfterEnvelope, publish a deferred block anyway if its
 * envelope is not revealed through this node within this time.
 */
const DEFERRED_BLOCK_PUBLISH_FALLBACK_MS = 2000;

export function getBeaconBlockApi(
  opts: ApiOptions,
  {chain, config, metrics, network, db}: Pick<ApiModules, "chain" | "config" | "metrics" | "network" | "db">
): ApplicationMethods<routes.beacon.block.Endpoints> {
  // ADVERSARIAL (devnet test only): called once the envelope of a block with held back gossip was gossiped, by block root
  const deferredBlockReleases = new Map<RootHex, () => void>();

  const deferBlockPublish = (blockRoot: RootHex, signedBlock: SignedBeaconBlock<ForkAll>): number => {
    const {slot} = signedBlock.message;
    const deferredAtMs = Date.now();
    let envelopeFirst = false;
    let published = false;
    const publish = (): void => {
      if (published) return;
      published = true;
      deferredBlockReleases.delete(blockRoot);
      chain.logger.warn("ADVERSARIAL: delay.blockAfterEnvelope", {
        slot,
        root: blockRoot,
        delayMs: Date.now() - deferredAtMs,
        envelopeFirst,
      });
      network.publishBeaconBlock(signedBlock).catch((e) => {
        chain.logger.error("ADVERSARIAL: Failed to publish deferred block", {slot, root: blockRoot}, e as Error);
      });
    };
    deferredBlockReleases.set(blockRoot, () => {
      envelopeFirst = true;
      setTimeout(publish, chain.opts.adversarialDelayBlockAfterEnvelopeMs ?? 0);
    });
    setTimeout(publish, DEFERRED_BLOCK_PUBLISH_FALLBACK_MS);
    return 0;
  };

  /**
   * ADVERSARIAL (devnet test only): gossip an own block or envelope to a share of the peers first. Returns null if it has
   * to be gossiped to all peers at once.
   */
  const publishToFirstPeers = <K extends GossipType.beacon_block | GossipType.execution_payload>(
    type: K,
    object: GossipTypeMap[K],
    slot: Slot,
    root: RootHex
  ): Promise<number> | null => {
    const {adversarialDelayFirstPeersBps: firstPeersBps, adversarialDelayOtherPeersBps: otherPeersBps} = chain.opts;
    if (
      firstPeersBps === undefined ||
      otherPeersBps === undefined ||
      !isAdversarialSlot(chain.opts.adversarialActiveSlots, slot)
    ) {
      return null;
    }
    const delayMs =
      config.getSlotComponentDurationMs(config.getForkName(slot), otherPeersBps) - chain.clock.msFromSlot(slot);
    if (delayMs <= 0) return null;

    return network.publishToFirstPeers(type, object, slot, firstPeersBps, delayMs).then(({firstPeers, otherPeers}) => {
      if (otherPeers > 0) {
        chain.logger.warn("ADVERSARIAL: delay.firstPeersBps", {
          slot,
          root,
          message: type,
          firstPeers,
          otherPeers,
          delayMs,
        });
      }
      return firstPeers;
    });
  };

  const publishBlockV2: ApplicationMethods<routes.beacon.block.Endpoints>["publishBlockV2"] = async (
    {signedBlockContents, broadcastValidation, builderUrl},
    context,
    opts: PublishBlockOpts = {}
  ) => {
    const seenTimestampSec = Date.now() / 1000;
    const signedBlock = signedBlockContents.signedBlock;
    const slot = signedBlock.message.slot;
    const fork = config.getForkName(slot);
    if (!isForkPostFulu(fork)) {
      throw new ApiError(400, `Publishing blocks is not supported for pre-fulu fork=${fork}`);
    }
    const blockRoot = toRootHex(chain.config.getForkTypes(slot).BeaconBlock.hashTreeRoot(signedBlock.message));

    const blockForImport = chain.seenBlockInputCache.getByBlock({
      block: signedBlock,
      source: BlockInputSource.api,
      seenTimestampSec,
      blockRootHex: blockRoot,
    });

    if (isForkPostGloas(fork)) {
      chain.seenPayloadEnvelopeInputCache.add({
        blockRootHex: blockRoot,
        block: signedBlock as SignedBeaconBlock<ForkPostGloas>,
        forkName: fork,
        sampledColumns: chain.custodyConfig.sampledColumns,
        custodyColumns: chain.custodyConfig.custodyColumns,
        seenTimestampSec,
        source: PayloadEnvelopeInputSource.api,
      });
    }

    // After gloas, data columns are not published with the block but when publishing the execution payload envelope.
    let dataColumnSidecars: fulu.DataColumnSidecar[] = [];

    if (isDenebBlockContents(signedBlockContents) && isForkPostFulu(fork) && !isForkPostGloas(fork)) {
      const timer = metrics?.peerDas.dataColumnSidecarComputationTime.startTimer();
      // If the block was produced by this node, we will already have computed cells
      // Otherwise, we will compute them from the blobs in this function
      const cells =
        (chain.blockProductionCache.get(blockRoot) as ProduceFullFulu)?.cells ??
        signedBlockContents.blobs.map((blob) => kzg.computeCells(blob));
      const cellsAndProofs = cells.map((rowCells, rowIndex) => ({
        cells: rowCells,
        proofs: signedBlockContents.kzgProofs.slice(rowIndex * NUMBER_OF_COLUMNS, (rowIndex + 1) * NUMBER_OF_COLUMNS),
      }));
      dataColumnSidecars = getDataColumnSidecarsFromBlock(
        config,
        signedBlock as SignedBeaconBlock<ForkPostFulu>,
        cellsAndProofs
      ) as fulu.DataColumnSidecar[];
      timer?.();
    }

    if (isBlockInputColumns(blockForImport)) {
      for (const dataColumnSidecar of dataColumnSidecars) {
        blockForImport.addColumn(
          {
            blockRootHex: blockRoot,
            columnSidecar: dataColumnSidecar,
            source: BlockInputSource.api,
            seenTimestampSec,
          },
          // In multi-BN setups (DVT, fallback), the same block may be published to multiple nodes.
          // Data columns may arrive via gossip from another node before the API publish completes,
          // so we allow duplicates here instead of throwing an error.
          {throwOnDuplicateAdd: false}
        );
      }
    }

    // check what validations have been requested before broadcasting and publishing the block
    // TODO: add validation time to metrics
    broadcastValidation = broadcastValidation ?? routes.beacon.BroadcastValidation.gossip;
    // if block is locally produced, full or blinded, it already is 'consensus' validated as it went through
    // state transition to produce the stateRoot
    // bodyRoot should be the same to produced block
    const bodyRoot = toRootHex(chain.config.getForkTypes(slot).BeaconBlockBody.hashTreeRoot(signedBlock.message.body));
    const blockLocallyProduced = chain.blockProductionCache.has(blockRoot);
    const valLogMeta = {slot, blockRoot, bodyRoot, broadcastValidation, blockLocallyProduced};

    if (chain.forkChoice.hasBlockHex(blockRoot)) {
      // Block was already imported, e.g. published again by the validator client or received via gossip
      chain.logger.debug("Ignoring already-known block during publishing", valLogMeta);
      return;
    }

    switch (broadcastValidation) {
      case routes.beacon.BroadcastValidation.gossip: {
        try {
          if (blockLocallyProduced) {
            // Block production does not cover the proposer signature, the validator client signs the block
            await verifyBlockProposerSignature(chain, signedBlock, blockRoot);
          } else {
            await validateGossipBlock(config, chain, signedBlock, fork);
          }
        } catch (error) {
          if (error instanceof BlockGossipError) {
            switch (error.type.code) {
              case BlockErrorCode.ALREADY_KNOWN:
                // Block has already been seen, e.g. via gossip racing the publish API. Benign.
                chain.logger.debug("Ignoring already-known block during publishing", valLogMeta);
                return;
            }
          }

          chain.logger.error("Gossip validations failed while publishing the block", valLogMeta, error as Error);
          chain.persistInvalidSszValue(
            chain.config.getForkTypes(slot).SignedBeaconBlock,
            signedBlock,
            "api_reject_gossip_failure",
            blockRoot
          );
          throw error;
        }
        chain.logger.debug("Gossip checks validated while publishing the block", valLogMeta);
        break;
      }

      case routes.beacon.BroadcastValidation.consensusAndEquivocation:
      case routes.beacon.BroadcastValidation.consensus: {
        // check if this beacon node produced the block else run validations
        if (!blockLocallyProduced) {
          const verifications = chain.orbitTelemetry?.verifications(
            [blockForImport],
            chain.clTelemetry,
            undefined,
            true
          );
          const parentBlock = chain.forkChoice.getBlockDefaultStatus(signedBlock.message.parentRoot);
          if (parentBlock === null) {
            const parentUnknown = new BlockError(signedBlock, {
              code: BlockErrorCode.PARENT_BLOCK_UNKNOWN,
              parentRoot: toRootHex(signedBlock.message.parentRoot),
            });
            verifications?.get(blockForImport)?.close("not_reached", null, parentUnknown);
            chain.emitter.emit(ChainEvent.blockUnknownParent, {
              blockInput: blockForImport,
              peer: IDENTITY_PEER_ID,
              source: BlockInputSource.api,
            });
            chain.persistInvalidSszValue(
              chain.config.getForkTypes(slot).SignedBeaconBlock,
              signedBlock,
              "api_reject_parent_unknown",
              blockRoot
            );
            throw parentUnknown;
          }

          try {
            await verifyBlocksInEpoch.call(
              chain as BeaconChain,
              parentBlock,
              [blockForImport],
              null,
              {
                ...opts,
                verifyOnly: true,
                skipVerifyExecutionPayload: true,
                seenTimestampSec,
              },
              verifications
            );
          } catch (error) {
            verifications?.get(blockForImport)?.close("not_reached", null, error);
            chain.logger.error("Consensus checks failed while publishing the block", valLogMeta, error as Error);
            chain.persistInvalidSszValue(
              chain.config.getForkTypes(slot).SignedBeaconBlock,
              signedBlock,
              "api_reject_consensus_failure",
              blockRoot
            );
            throw error;
          }
        }

        chain.logger.debug("Consensus validated while publishing block", valLogMeta);

        // Non-local blocks had their proposer and block-body signatures checked by verifyBlocksInEpoch above
        // Locally produced blocks already passed block production validation, so only their proposer signature is unchecked
        // Verify that signature and observe the block root here
        if (blockLocallyProduced) {
          try {
            await verifyBlockProposerSignature(chain, signedBlock, blockRoot);
            chain.seenBlockProposers.observeBlockRoot(
              slot,
              signedBlock.message.proposerIndex,
              blockRoot,
              signedBlockToSignedHeader(config, signedBlock)
            );
          } catch (e) {
            chain.logger.error(
              "Proposer signature validation failed while publishing the block",
              valLogMeta,
              e as Error
            );
            chain.persistInvalidSszValue(
              chain.config.getForkTypes(slot).SignedBeaconBlock,
              signedBlock,
              "api_reject_consensus_failure",
              blockRoot
            );
            throw e;
          }
        }
        break;
      }

      default: {
        throw new ApiError(400, `Invalid broadcast validation level ${broadcastValidation}`);
      }
    }

    // Simple implementation of a pending block queue. Keeping the block here recycles the API logic, and keeps the
    // REST request promise without any extra infrastructure.
    const msToBlockSlot = computeTimeAtSlot(config, slot, chain.genesisTime) * 1000 - Date.now();
    if (msToBlockSlot <= MAX_API_CLOCK_DISPARITY_MS && msToBlockSlot > 0) {
      // If block is a bit early, hold it in a promise. Equivalent to a pending queue.
      await sleep(msToBlockSlot);
    }

    if (broadcastValidation === routes.beacon.BroadcastValidation.consensusAndEquivocation) {
      const conflictingRoots = chain.seenBlockProposers.getConflictingBlockRoots(
        slot,
        signedBlock.message.proposerIndex,
        blockRoot
      );
      if (conflictingRoots.length > 0) {
        chain.logger.warn("Not publishing block due to proposer equivocation", {
          ...valLogMeta,
          conflictingRoots: conflictingRoots.join(", "),
        });
        throw new ApiError(
          400,
          `Block is a proposer equivocation, conflicting block roots: ${conflictingRoots.join(", ")}`
        );
      }
      chain.logger.debug("Equivocation validated while publishing the block", valLogMeta);
    }

    // TODO: Validate block
    const delaySec = seenTimestampSec - computeTimeAtSlot(config, slot, chain.genesisTime);
    metrics?.gossipBlock.elapsedTimeTillReceived.observe({source: OpSource.api}, delaySec);
    chain.validatorMonitor?.registerBeaconBlock(OpSource.api, delaySec, signedBlock.message);

    chain.logger.info("Publishing block", valLogMeta);

    // Forward the signed block to the winning builder echoed by the validator client so it can
    // help disseminate the block and learn that its bid won without waiting for block gossip.
    // Failures are non-fatal, the builder also sees the block on gossip.
    if (isForkPostGloas(fork) && builderUrl !== undefined) {
      const gloasBlock = signedBlock as SignedBeaconBlock<ForkPostGloas>;
      if (gloasBlock.message.body.signedExecutionPayloadBid.message.builderIndex !== BUILDER_INDEX_SELF_BUILD) {
        chain.builderApiClient
          .submitSignedBeaconBlock(builderUrl, {data: gloasBlock, bytes: context?.sszBytes ?? undefined})
          .then(() => {
            chain.logger.debug("Submitted signed block to builder", {slot, builderUrl});
          })
          .catch((e) => {
            chain.logger.warn("Failed to submit signed block to builder", {...valLogMeta, builderUrl}, e);
          });
      }
    }

    chain.clTelemetry?.noteSubmission(signedBlock, blockRoot, blockLocallyProduced);
    const publishPromises = [
      // Send the block, regardless of whether or not it is valid. The API
      // specification is very clear that this is the desired behavior.
      //
      // - Publish blobs and block before importing so that network can see them asap
      // - Publish block first because
      //     a) as soon as node sees block they can start processing it while data is in transit
      //     b) getting block first allows nodes to use getBlobs from local ELs and save
      //        import latency and hopefully bandwidth
      //
      () =>
        // ADVERSARIAL (devnet test only): gossip own self-built blocks only after their envelope
        chain.opts.adversarialDelayBlockAfterEnvelope &&
        isAdversarialSlot(chain.opts.adversarialActiveSlots, slot) &&
        isForkPostGloas(fork) &&
        (signedBlock as SignedBeaconBlock<ForkPostGloas>).message.body.signedExecutionPayloadBid.message
          .builderIndex === BUILDER_INDEX_SELF_BUILD
          ? Promise.resolve(deferBlockPublish(blockRoot, signedBlock))
          : (publishToFirstPeers(GossipType.beacon_block, signedBlock, slot, blockRoot) ??
            network.publishBeaconBlock(signedBlock)),
      ...dataColumnSidecars.map((dataColumnSidecar) => () => network.publishDataColumnSidecar(dataColumnSidecar)),
      () =>
        // there is no rush to persist block since we published it to gossip anyway
        chain.processBlock(blockForImport, {...opts, retainsUnknownParent: true}).catch((e) => {
          if (e instanceof BlockError) {
            switch (e.type.code) {
              case BlockErrorCode.ALREADY_KNOWN:
                // Block was imported while publishing, e.g. received via gossip
                chain.logger.debug("Ignoring already-known block during publishing", valLogMeta);
                return;
              case BlockErrorCode.PARENT_BLOCK_UNKNOWN:
              case BlockErrorCode.PARENT_PAYLOAD_UNKNOWN:
                chain.emitter.emit(ChainEvent.blockUnknownParent, {
                  blockInput: blockForImport,
                  peer: IDENTITY_PEER_ID,
                  source: BlockInputSource.api,
                });
            }
          }
          throw e;
        }),
    ];
    const sentPeersArr = await promiseAllMaybeAsync<{sentPeers: number; alreadyPublished: boolean} | number | void>(
      publishPromises
    );

    if (isForkPostGloas(fork)) {
      // After gloas, data columns are not published with the block but when publishing the execution payload envelope
    } else if (isForkPostFulu(fork)) {
      let columnsPublishedWithZeroPeers = 0;
      // sent peers per topic are logged in network.publishGossip(), here we only track metrics for it
      // starting from fulu, we have to push to 128 subnets so need to make sure we have enough sent peers per topic
      // + 1 because we publish to beacon_block first
      for (let i = 0; i < dataColumnSidecars.length; i++) {
        // + 1 because we publish to beacon_block first
        const {sentPeers, alreadyPublished} = sentPeersArr[i + 1] as {sentPeers: number; alreadyPublished: boolean};
        // A duplicate publish (alreadyPublished=true) means the column is already propagating on the network —
        // expected in self-build flows where peers gossip columns back to us before we publish the envelope.
        // Only count and warn when we genuinely failed to reach any peer. See https://github.com/ChainSafe/lodestar/issues/9527.
        if (alreadyPublished) {
          continue;
        }
        // sent peers could be 0, data_column_sidecar opts out of the zero peers publish error, see gossipTopicAllowPublishToZeroPeers
        metrics?.dataColumns.sentPeersPerSubnet.observe(sentPeers);
        if (sentPeers === 0) {
          columnsPublishedWithZeroPeers++;
        }
      }
      if (columnsPublishedWithZeroPeers > 0) {
        chain.logger.warn("Published data columns to 0 peers, increased risk of reorg", {
          slot,
          blockRoot,
          columns: columnsPublishedWithZeroPeers,
        });
      }
    }

    chain.emitter.emit(routes.events.EventType.blockGossip, {slot, block: blockRoot});

    if (isBlockInputColumns(blockForImport)) {
      const dataColumns = blockForImport.getAllColumns();
      metrics?.dataColumns.bySource.inc({source: BlockInputSource.api}, dataColumns.length);

      if (chain.emitter.listenerCount(routes.events.EventType.dataColumnSidecar)) {
        for (const dataColumnSidecar of dataColumns) {
          chain.emitter.emit(routes.events.EventType.dataColumnSidecar, {
            blockRoot,
            slot,
            index: dataColumnSidecar.index,
            kzgCommitments: dataColumnSidecar.kzgCommitments.map(toHex),
          });
        }
      }
    }
  };

  const publishBlindedBlockV2: ApplicationMethods<routes.beacon.block.Endpoints>["publishBlindedBlockV2"] = async (
    {signedBlindedBlock, broadcastValidation},
    context,
    opts: PublishBlockOpts = {}
  ) => {
    const slot = signedBlindedBlock.message.slot;
    const blockRoot = toRootHex(
      chain.config
        .getPostBellatrixForkTypes(signedBlindedBlock.message.slot)
        .BlindedBeaconBlock.hashTreeRoot(signedBlindedBlock.message)
    );
    const fork = config.getForkName(slot);

    if (isForkPostGloas(fork)) {
      throw new ApiError(400, `Blinded blocks are not available for post-gloas fork=${fork}`);
    }

    // Either the payload/blobs are cached from i) engine locally or ii) they are from the builder
    const producedResult = chain.blockProductionCache.get(blockRoot);
    if (producedResult !== undefined && producedResult.type !== BlockType.Blinded) {
      const source = ProducedBlockSource.engine;
      chain.logger.debug("Reconstructing the full signed block contents", {slot, blockRoot, source});

      const signedBlockContents = reconstructSignedBlockContents(
        fork,
        signedBlindedBlock,
        (producedResult as ProduceFullBellatrix).executionPayload ?? null,
        (producedResult as ProduceFullDeneb).blobsBundle ?? null
      );

      chain.logger.info("Publishing assembled block", {slot, blockRoot, source});
      return publishBlockV2({signedBlockContents, broadcastValidation}, {...context, sszBytes: null}, opts);
    }

    const source = ProducedBlockSource.builder;

    if (isForkPostFulu(fork)) {
      await submitBlindedBlockToBuilder(chain, {
        data: signedBlindedBlock,
        bytes: context?.sszBytes,
      });
      chain.logger.info("Submitted blinded block to builder for publishing", {slot, blockRoot});
    } else {
      // TODO: After fulu is live and all builders support submitBlindedBlockV2, we can safely remove
      // this code block and related functions
      chain.logger.debug("Reconstructing full signed block contents", {slot, blockRoot, source});

      const signedBlockContents = await reconstructBuilderSignedBlockContents(chain, {
        data: signedBlindedBlock,
        bytes: context?.sszBytes,
      });

      // the full block is published by relay and it's possible that the block is already known to us
      // by gossip
      //
      // see: https://github.com/ChainSafe/lodestar/issues/5404
      chain.logger.info("Publishing assembled block", {slot, blockRoot, source});
      return publishBlockV2(
        {signedBlockContents, broadcastValidation},
        {...context, sszBytes: null},
        {...opts, ignoreIfKnown: true}
      );
    }
  };

  return {
    async getBlockHeaders({slot, parentRoot}) {
      // TODO - SLOW CODE: This code seems like it could be improved

      // If one block in the response contains an optimistic block, mark the entire response as optimistic
      let executionOptimistic = false;
      // If one block in the response is non finalized, mark the entire response as unfinalized
      let finalized = true;

      const result: routes.beacon.BlockHeaderResponse[] = [];
      if (parentRoot !== undefined) {
        if (!isRootHex(parentRoot)) {
          throw new ValidationError(`Invalid parent root '${parentRoot}'`, "parentRoot");
        }
        parentRoot = parentRoot.toLowerCase();
        let finalizedRoot: RootHex | null = null;
        const finalizedBlock = await db.blockArchive.getByParentRoot(fromHex(parentRoot));
        if (finalizedBlock) {
          const header = toBeaconHeaderResponse(config, finalizedBlock, true);
          finalizedRoot = toRootHex(header.root);
          if (slot === undefined || finalizedBlock.message.slot === slot) {
            result.push(header);
          }
        }
        const nonFinalizedBlocks = chain.forkChoice.getBlockSummariesByParentRoot(parentRoot);
        await Promise.all(
          nonFinalizedBlocks.map(async (summary) => {
            // The finalized block stays in fork choice as its anchor after it is archived
            if (summary.blockRoot === finalizedRoot) {
              return;
            }
            const blockResult = await chain.getBlockByRoot(summary.blockRoot);
            if (blockResult && (slot === undefined || blockResult.block.message.slot === slot)) {
              // There is no canonical block at the slot of a child that was reorged out by a later sibling
              const canonical = chain.forkChoice.getCanonicalBlockAtSlot(blockResult.block.message.slot);
              result.push(
                toBeaconHeaderResponse(config, blockResult.block, canonical?.blockRoot === summary.blockRoot)
              );
              if (isOptimisticBlock(summary)) {
                executionOptimistic = true;
              }
              if (!blockResult.finalized) {
                finalized = false;
              }
            }
          })
        );
        return {data: result, meta: {executionOptimistic, finalized}};
      }

      const headSlot = chain.forkChoice.getHead().slot;
      if (slot === undefined) {
        slot = headSlot;
      }

      // future slot
      if (slot > headSlot) {
        return {data: [], meta: {executionOptimistic: false, finalized: false}};
      }

      let canonicalRoot: RootHex | null = null;
      const canonicalBlock = await chain.getCanonicalBlockAtSlot(slot);
      if (canonicalBlock) {
        const header = toBeaconHeaderResponse(config, canonicalBlock.block, true);
        canonicalRoot = toRootHex(header.root);
        result.push(header);
        if (!canonicalBlock.finalized) {
          finalized = false;
        }
      }

      // Non-canonical blocks at the slot, also if the canonical chain skipped it
      await Promise.all(
        chain.forkChoice.getBlockSummariesAtSlot(slot).map(async (summary) => {
          if (isOptimisticBlock(summary)) {
            executionOptimistic = true;
          }

          if (summary.blockRoot !== canonicalRoot) {
            const blockResult = await chain.getBlockByRoot(summary.blockRoot);
            if (blockResult) {
              result.push(toBeaconHeaderResponse(config, blockResult.block));
              finalized = false;
            }
          }
        })
      );

      // skip slot
      if (result.length === 0) {
        return {data: [], meta: {executionOptimistic: false, finalized: false}};
      }

      return {
        data: result,
        meta: {executionOptimistic, finalized},
      };
    },

    async getBlockHeader({blockId}) {
      const {block, executionOptimistic, finalized} = await getBlockResponse(chain, blockId);
      const header = toBeaconHeaderResponse(config, block, true);
      const blockRoot = toRootHex(header.root);
      // A block that is no longer in fork choice is served from the archive, which only holds canonical blocks
      if (chain.forkChoice.hasBlockHex(blockRoot)) {
        header.canonical = chain.forkChoice.getCanonicalBlockAtSlot(block.message.slot)?.blockRoot === blockRoot;
      }
      return {
        data: header,
        meta: {executionOptimistic, finalized},
      };
    },

    async getBlockV2({blockId}) {
      const {block, executionOptimistic, finalized} = await getBlockResponse(chain, blockId);
      return {
        data: block,
        meta: {
          executionOptimistic,
          finalized,
          version: config.getForkName(block.message.slot),
        },
      };
    },

    async getBlindedBlock({blockId}) {
      const {block, executionOptimistic, finalized} = await getBlockResponse(chain, blockId);
      const fork = config.getForkName(block.message.slot);
      if (isForkPostGloas(fork)) {
        throw new ApiError(400, `Blinded blocks are not available for post-gloas fork=${fork}`);
      }
      return {
        data: isForkPostBellatrix(fork)
          ? signedBeaconBlockToBlinded(config, block as SignedBeaconBlock<ForkPostBellatrix & ForkPreGloas>)
          : (block as SignedBeaconBlock<ForkPreBellatrix>),
        meta: {
          executionOptimistic,
          finalized,
          version: fork,
        },
      };
    },

    async getBlockAttestationsV2({blockId}) {
      const {block, executionOptimistic, finalized} = await getBlockResponse(chain, blockId);
      return {
        data: block.message.body.attestations,
        meta: {executionOptimistic, finalized, version: config.getForkName(block.message.slot)},
      };
    },

    async getBlockRoot({blockId}) {
      // Fast path: From head state already available in memory get historical blockRoot.
      // A 0x id is a root. parseInt() accepts that prefix as hex and can return a slot.
      const slot =
        typeof blockId === "number"
          ? blockId
          : blockId.toLowerCase().startsWith("0x")
            ? Number.NaN
            : parseInt(blockId, 10);
      if (!Number.isNaN(slot)) {
        const head = chain.forkChoice.getHead();
        // The head can be the FULL variant, a block reports the status of the payload it builds on
        const executionOptimistic = isOptimisticBlock(
          chain.forkChoice.getBlockHexDefaultStatus(head.blockRoot) ?? head
        );

        if (slot === head.slot) {
          return {
            data: {root: fromHex(head.blockRoot)},
            meta: {executionOptimistic, finalized: false},
          };
        }

        // Needs the root of the previous slot as well, block_roots repeats the previous root for an empty slot.
        // The head state can be a checkpoint state ahead of the head block, it holds the roots of its own window.
        const state = slot > 0 && slot < head.slot ? chain.getHeadState() : null;
        if (state !== null && state.slot < slot + SLOTS_PER_HISTORICAL_ROOT) {
          const root = state.getBlockRootAtSlot(slot);
          if (byteArrayEquals(root, state.getBlockRootAtSlot(slot - 1))) {
            throw new ApiError(404, `No block found for slot ${slot}`);
          }
          return {
            data: {root},
            meta: {
              executionOptimistic,
              finalized: slot <= chain.forkChoice.getFinalizedBlock().slot,
            },
          };
        }
      } else if (blockId === "head") {
        const head = chain.forkChoice.getHead();
        return {
          data: {root: fromHex(head.blockRoot)},
          meta: {
            executionOptimistic: isOptimisticBlock(chain.forkChoice.getBlockHexDefaultStatus(head.blockRoot) ?? head),
            finalized: false,
          },
        };
      }

      // Slow path
      const {block, executionOptimistic, finalized} = await getBlockResponse(chain, blockId);
      return {
        data: {root: config.getForkTypes(block.message.slot).BeaconBlock.hashTreeRoot(block.message)},
        meta: {executionOptimistic, finalized},
      };
    },

    publishBlockV2,
    publishBlindedBlockV2,

    async publishExecutionPayloadEnvelope({signedEnvelopeOrContents, broadcastValidation}) {
      const seenTimestampSec = Date.now() / 1000;

      const blobDataIncluded = isSignedExecutionPayloadEnvelopeContents(signedEnvelopeOrContents);
      let signedExecutionPayloadEnvelope: SignedExecutionPayloadEnvelope;
      // Blobs and KZG proofs submitted alongside the envelope in the stateless flow
      let submittedContents: {kzgProofs: deneb.KZGProofs; blobs: deneb.Blobs} | null = null;

      if (blobDataIncluded) {
        signedExecutionPayloadEnvelope = signedEnvelopeOrContents.signedExecutionPayloadEnvelope;
        submittedContents = {kzgProofs: signedEnvelopeOrContents.kzgProofs, blobs: signedEnvelopeOrContents.blobs};
      } else {
        // Stateful flow, blobs and KZG proofs are attached from the block production cache below
        signedExecutionPayloadEnvelope = signedEnvelopeOrContents;
      }

      const envelope = signedExecutionPayloadEnvelope.message;
      const slot = envelope.payload.slotNumber;
      const fork = config.getForkName(slot);
      const blockRootHex = toRootHex(envelope.beaconBlockRoot);
      const blockHashHex = toRootHex(envelope.payload.blockHash);

      if (!isForkPostGloas(fork)) {
        throw new ApiError(400, `publishExecutionPayloadEnvelope not supported for pre-gloas fork=${fork}`);
      }

      let block = chain.forkChoice.getBlockHex(blockRootHex, PayloadStatus.EMPTY);
      if (block === null) {
        // Only wait if the envelope is for the current slot
        if (chain.clock.isCurrentSlotGivenGossipDisparity(slot)) {
          chain.logger.debug("Execution payload envelope received before block, waiting for block to be imported", {
            blockRoot: blockRootHex,
            slot,
          });
          await chain.waitForBlock(slot, blockRootHex);
          block = chain.forkChoice.getBlockHex(blockRootHex, PayloadStatus.EMPTY);
        }
        if (block === null) {
          throw new ApiError(404, `Block not found for beacon block root ${blockRootHex}`);
        }
      }
      if (block.slot !== slot) {
        throw new ApiError(400, `Envelope slot ${slot} does not match block slot ${block.slot}`);
      }

      const isSelfBuild = envelope.builderIndex === BUILDER_INDEX_SELF_BUILD;
      const cachedResult = chain.blockProductionCache.get(blockRootHex);
      // Only use the cached result if it contains payload data, blocks committing to a bid are cached without it
      const cachedGloasResult =
        cachedResult !== undefined &&
        isForkPostGloas(cachedResult.fork) &&
        cachedResult.type === BlockType.Full &&
        (cachedResult as ProduceFullGloas).executionPayload !== undefined
          ? (cachedResult as ProduceFullGloas)
          : undefined;

      broadcastValidation = broadcastValidation ?? routes.beacon.BroadcastValidation.gossip;
      const valLogMeta = {
        slot,
        blockRoot: blockRootHex,
        blockHash: blockHashHex,
        builderIndex: envelope.builderIndex,
        isSelfBuild,
        blobDataIncluded,
        broadcastValidation,
        ...(submittedContents !== null ? {submittedBlobs: submittedContents.blobs.length} : {}),
      };
      try {
        switch (broadcastValidation) {
          case routes.beacon.BroadcastValidation.gossip: {
            await validateApiExecutionPayloadEnvelope(chain, signedExecutionPayloadEnvelope);
            break;
          }

          case routes.beacon.BroadcastValidation.consensusAndEquivocation:
          case routes.beacon.BroadcastValidation.consensus: {
            await validateApiExecutionPayloadEnvelope(chain, signedExecutionPayloadEnvelope);

            // Verify the envelope against the post-block state
            const blockState = await chain.regen
              .getBlockSlotState(block, block.slot, {dontTransferCache: true}, RegenCaller.restApi)
              .catch((e) => {
                chain.logger.debug("Failed to regenerate block state for consensus checks", valLogMeta, e as Error);
                return null;
              });
            if (blockState === null || !isStatePostGloas(blockState)) {
              throw new ApiError(
                500,
                `Unable to regenerate block state for consensus checks slot=${slot} blockRoot=${blockRootHex}`
              );
            }
            try {
              // Signature and executionRequestsRoot are already verified by gossip validation above
              verifyExecutionPayloadEnvelope(chain.config, blockState, envelope, {verifyExecutionRequestsRoot: false});
            } catch (error) {
              chain.logger.error(
                "Consensus checks failed while publishing execution payload envelope",
                valLogMeta,
                error as Error
              );
              throw new ApiError(400, (error as Error).message);
            }
            chain.logger.debug("Consensus validated while publishing execution payload envelope", valLogMeta);
            break;
          }

          default: {
            throw new ApiError(400, `Invalid broadcast validation level ${broadcastValidation}`);
          }
        }
      } catch (error) {
        if (
          error instanceof ExecutionPayloadEnvelopeError &&
          error.type.code === ExecutionPayloadEnvelopeErrorCode.ENVELOPE_ALREADY_KNOWN
        ) {
          // The envelope may already be known, e.g. received via gossip from another node in a
          // multi node setup, this is benign and treated as a successful publish (same as blocks)
          if (submittedContents === null) {
            chain.logger.debug("Ignoring already-known execution payload envelope during publishing", valLogMeta);
            return;
          }
          // The envelope may have been gossiped without its data columns being published, e.g. if
          // another beacon node failed mid-publish, still publish columns from the submitted blobs
          chain.logger.debug("Publishing data columns of already-known execution payload envelope", valLogMeta);
        } else {
          throw error;
        }
      }

      const payloadInput = chain.seenPayloadEnvelopeInputCache.get(blockRootHex);
      if (!payloadInput) {
        // The block is awaited above (queuing if the envelope arrived first), and both the API and
        // gossip import paths seed the PayloadEnvelopeInput before importing the block, so the input
        // should exist here.
        throw new ApiError(404, `PayloadEnvelopeInput not found for slot=${slot} blockRoot=${blockRootHex}`);
      }

      let dataColumnSidecars: gloas.DataColumnSidecar[] = [];
      let cells: fulu.Cell[][] | undefined;
      let kzgProofs: deneb.KZGProofs | undefined;
      let dataColumnTimer: (() => number) | undefined;

      if (submittedContents !== null) {
        // Validate submitted blob data against bid commitments before computing data column sidecars
        const expectedBlobCount = payloadInput.getVersionedHashes().length;
        if (submittedContents.blobs.length !== expectedBlobCount) {
          throw new ApiError(
            400,
            `Submitted blob count does not match bid commitments submitted=${submittedContents.blobs.length} expected=${expectedBlobCount}`
          );
        }
        const expectedProofCount = expectedBlobCount * NUMBER_OF_COLUMNS;
        if (submittedContents.kzgProofs.length !== expectedProofCount) {
          throw new ApiError(
            400,
            `Submitted KZG proof count does not match bid commitments submitted=${submittedContents.kzgProofs.length} expected=${expectedProofCount}`
          );
        }
        if (submittedContents.blobs.length > 0) {
          // If the block was produced by this node, reuse the cached cells and only time the
          // metric when cells are actually computed from the submitted blobs
          if (cachedGloasResult?.cells) {
            cells = cachedGloasResult.cells;
          } else {
            dataColumnTimer = metrics?.peerDas.dataColumnSidecarComputationTime.startTimer();
            cells = submittedContents.blobs.map((blob) => kzg.computeCells(blob));
          }
          kzgProofs = submittedContents.kzgProofs;
        }
      } else if (cachedGloasResult !== undefined) {
        if (cachedGloasResult.cells && cachedGloasResult.blobsBundle.commitments.length > 0) {
          cells = cachedGloasResult.cells;
          kzgProofs = cachedGloasResult.blobsBundle.proofs;
        }
      } else {
        // An envelope without blob data can only be published via the beacon node that cached them at block production
        if (payloadInput.getVersionedHashes().length > 0) {
          throw new ApiError(
            400,
            `No cached blob data to attach to execution payload envelope for block root ${blockRootHex}`
          );
        }
      }

      if (cells !== undefined && kzgProofs !== undefined && cells.length > 0) {
        const proofs = kzgProofs;
        const cellsAndProofs = cells.map((rowCells, rowIndex) => ({
          cells: rowCells,
          proofs: proofs.slice(rowIndex * NUMBER_OF_COLUMNS, (rowIndex + 1) * NUMBER_OF_COLUMNS),
        }));

        dataColumnSidecars = getGloasDataColumnSidecars(slot, envelope.beaconBlockRoot, cellsAndProofs);
        dataColumnTimer?.();
      }

      // If called near a slot boundary (e.g. late in slot N-1), hold briefly so gossip aligns with slot N.
      const msToBlockSlot = computeTimeAtSlot(config, slot, chain.genesisTime) * 1000 - Date.now();
      if (msToBlockSlot <= MAX_API_CLOCK_DISPARITY_MS && msToBlockSlot > 0) {
        await sleep(msToBlockSlot);
      }

      // Keep this as the final async validation before publishing. A conflicting block may be observed while the
      // envelope, blob data, or slot timing is being validated above.
      if (broadcastValidation === routes.beacon.BroadcastValidation.consensusAndEquivocation) {
        const conflictingRoots = chain.seenBlockProposers.getConflictingBlockRoots(
          slot,
          payloadInput.proposerIndex,
          blockRootHex
        );
        if (conflictingRoots.length > 0) {
          chain.logger.warn("Not publishing execution payload envelope due to proposer equivocation", {
            ...valLogMeta,
            conflictingRoots: conflictingRoots.join(", "),
          });
          throw new ApiError(
            400,
            `Block of execution payload envelope is a proposer equivocation, conflicting block roots: ${conflictingRoots.join(", ")}`
          );
        }
        chain.logger.debug("Equivocation validated while publishing execution payload envelope", valLogMeta);
      }

      // ADVERSARIAL (devnet test only): gossip the envelope on the topic of the next fork, with the types of that fork
      const nextForkTopicMode = chain.opts.adversarialForkEnvelopeOnNextForkTopic;
      let withholdEnvelope = false;
      if (nextForkTopicMode !== undefined && isAdversarialSlot(chain.opts.adversarialActiveSlots, slot)) {
        const published = await network
          .publishSignedExecutionPayloadEnvelopeOnNextForkTopic(signedExecutionPayloadEnvelope)
          .catch((e) => {
            chain.logger.error("ADVERSARIAL: Failed to publish envelope on next fork topic", valLogMeta, e as Error);
            return null;
          });
        withholdEnvelope = published !== null && nextForkTopicMode === "instead";
        if (published !== null && (withholdEnvelope || published.sentPeers > 0)) {
          chain.logger.warn("ADVERSARIAL: fork.envelopeOnNextForkTopic", {
            slot,
            root: blockRootHex,
            mode: nextForkTopicMode,
            fork: published.fork,
            sentPeers: published.sentPeers,
          });
        }
      }

      if (withholdEnvelope) {
        // Not even this node gets the genuine envelope, so the payload has to stay EMPTY everywhere
      } else if (payloadInput.hasPayloadEnvelope()) {
        // The envelope may have been added while this request was being validated, e.g. via gossip
        chain.logger.debug("Execution payload envelope already added during publishing", valLogMeta);
      } else {
        payloadInput.addPayloadEnvelope({
          envelope: signedExecutionPayloadEnvelope,
          source: PayloadEnvelopeInputSource.api,
          seenTimestampSec,
          peerIdStr: undefined,
        });
      }

      if (dataColumnSidecars.length > 0) {
        for (const columnSidecar of dataColumnSidecars) {
          payloadInput.addColumn({
            columnSidecar,
            source: PayloadEnvelopeInputSource.api,
            seenTimestampSec,
            peerIdStr: undefined,
          });
        }
      }

      if (withholdEnvelope) {
        // The data columns are still published, a node that takes the envelope of the wrong topic can import the payload
        await promiseAllMaybeAsync(
          dataColumnSidecars.map((dataColumnSidecar) => () => network.publishDataColumnSidecar(dataColumnSidecar))
        );
        return;
      }

      const delaySec = seenTimestampSec - computeTimeAtSlot(config, slot, chain.genesisTime);
      metrics?.gossipExecutionPayloadEnvelope.elapsedTimeTillReceived.observe({source: OpSource.api}, delaySec);
      chain.validatorMonitor?.registerExecutionPayloadEnvelope(OpSource.api, delaySec, signedExecutionPayloadEnvelope);

      chain.logger.info("Publishing execution payload envelope", {
        ...valLogMeta,
        dataColumns: dataColumnSidecars.length,
      });

      // ADVERSARIAL (devnet test only): fill the target peers' queues of envelopes waiting for an unknown block right
      // before the real envelope, which reaches them ahead of its block with --adversarial.delay.blockAfterEnvelope
      if (
        chain.opts.adversarialSpamUnknownRootEnvelopes &&
        isAdversarialSlot(chain.opts.adversarialActiveSlots, slot) &&
        envelopeSpamTargets.peerIds.length > 0
      ) {
        const count = envelopeSpamTargets.count ?? chain.opts.adversarialSpamUnknownRootEnvelopesCount ?? 0;
        const spamEnvelopes = Array.from(
          {length: count},
          () =>
            ({
              ...signedExecutionPayloadEnvelope,
              message: {
                ...signedExecutionPayloadEnvelope.message,
                beaconBlockRoot: crypto.getRandomValues(new Uint8Array(32)),
              },
            }) as SignedExecutionPayloadEnvelope
        );
        const sent = await network
          .publishSignedExecutionPayloadEnvelopesToPeers(spamEnvelopes, envelopeSpamTargets.peerIds)
          .catch((e) => {
            chain.logger.error("ADVERSARIAL: Failed to send unknown-root envelopes", valLogMeta, e as Error);
            return 0;
          });
        if (sent > 0) {
          chain.logger.warn("ADVERSARIAL: spam.unknownRootEnvelopes", {
            slot,
            root: blockRootHex,
            count,
            sent,
            peers: envelopeSpamTargets.peerIds.join(","),
          });
        }
      }

      chain.clTelemetry?.noteSubmission(signedExecutionPayloadEnvelope, null, cachedGloasResult !== undefined);
      const publishPromises = [
        // Gossip the signed execution payload envelope first
        async () => {
          const sentPeers = await (publishToFirstPeers(
            GossipType.execution_payload,
            signedExecutionPayloadEnvelope,
            slot,
            blockRootHex
          ) ?? network.publishSignedExecutionPayloadEnvelope(signedExecutionPayloadEnvelope));
          deferredBlockReleases.get(blockRootHex)?.();
          return sentPeers;
        },
        // Publish all data column sidecars
        ...dataColumnSidecars.map((dataColumnSidecar) => () => network.publishDataColumnSidecar(dataColumnSidecar)),
        // Import execution payload
        () =>
          chain.processExecutionPayload(payloadInput, {
            // Signature is verified during broadcast validation only for the submitted envelope,
            // an envelope cached by another source is verified at import
            validSignature: payloadInput.getPayloadEnvelope() === signedExecutionPayloadEnvelope,
          }),
      ];

      const publishPromise = promiseAllMaybeAsync<{sentPeers: number; alreadyPublished: boolean} | number | void>(
        publishPromises
      );

      chain.emitter.emit(routes.events.EventType.executionPayloadGossip, {
        slot,
        builderIndex: envelope.builderIndex,
        blockHash: blockHashHex,
        blockRoot: blockRootHex,
      });

      const sentPeersArr = await publishPromise;

      // Track metrics for data column publishing
      if (dataColumnSidecars.length > 0) {
        let columnsPublishedWithZeroPeers = 0;
        // Skip first entry (envelope); the final entry is processExecutionPayload(), which returns void.
        for (let i = 0; i < dataColumnSidecars.length; i++) {
          const {sentPeers, alreadyPublished} = sentPeersArr[i + 1] as {sentPeers: number; alreadyPublished: boolean};
          // A duplicate publish means the column is already propagating — expected in self-build flows.
          // Only count and warn when we genuinely failed to reach any peer. See https://github.com/ChainSafe/lodestar/issues/9527.
          if (alreadyPublished) {
            continue;
          }
          metrics?.dataColumns.sentPeersPerSubnet.observe(sentPeers);
          if (sentPeers === 0) {
            columnsPublishedWithZeroPeers++;
          }
        }
        if (columnsPublishedWithZeroPeers > 0) {
          chain.logger.warn("Published data columns to 0 peers, increased risk of reorg", {
            slot,
            blockRoot: blockRootHex,
            columns: columnsPublishedWithZeroPeers,
          });
        }

        metrics?.dataColumns.bySource.inc({source: BlockInputSource.api}, dataColumnSidecars.length);

        if (chain.emitter.listenerCount(routes.events.EventType.dataColumnSidecar)) {
          for (const dataColumnSidecar of dataColumnSidecars) {
            chain.emitter.emit(routes.events.EventType.dataColumnSidecar, {
              blockRoot: blockRootHex,
              slot,
              index: dataColumnSidecar.index,
            });
          }
        }
      }

      chain.logger.info("Published execution payload envelope", {
        ...valLogMeta,
        delaySec,
        sentPeers: (sentPeersArr[0] as number) ?? 0,
      });
    },

    async publishExecutionPayloadBid({signedExecutionPayloadBid}) {
      const seenTimestampSec = Date.now() / 1000;
      const bid = signedExecutionPayloadBid.message;
      const slot = bid.slot;
      const fork = config.getForkName(slot);

      if (!isForkPostGloas(fork)) {
        throw new ApiError(400, `publishExecutionPayloadBid not supported for pre-gloas fork=${fork}`);
      }

      const elapsedSec = chain.clock.secFromSlot(slot, seenTimestampSec);
      metrics?.gossipExecutionPayloadBid.elapsedTimeTillReceived.observe({source: OpSource.api}, elapsedSec);

      if (!opts.disableBidValidation) {
        const validationTimer = metrics?.opPool.executionPayloadBidPool.apiValidationTime.startTimer();
        const {proposerIndex} = await validateGossipExecutionPayloadBid(chain, signedExecutionPayloadBid);
        validationTimer?.();

        // Gossip does not deliver our own messages back to us, so a validated bid is added to the
        // pool here to allow a proposer on this node to select it
        const insertOutcome = chain.executionPayloadBidPool.add(
          signedExecutionPayloadBid,
          Math.floor(elapsedSec * 1000)
        );
        metrics?.opPool.executionPayloadBidPool.apiInsertOutcome.inc({insertOutcome});

        chain.validatorMonitor?.registerExecutionPayloadBid(OpSource.api, proposerIndex, bid);
      }

      const sentPeers = await network.publishSignedExecutionPayloadBid(signedExecutionPayloadBid);

      chain.emitter.emit(routes.events.EventType.executionPayloadBid, {
        version: fork,
        data: signedExecutionPayloadBid,
      });

      chain.logger.info("Published execution payload bid", {
        slot,
        builderIndex: bid.builderIndex,
        blockHash: toRootHex(bid.blockHash),
        parentBlockHash: toRootHex(bid.parentBlockHash),
        value: prettyGweiToEth(bid.value),
        sentPeers,
      });
    },

    async getSignedExecutionPayloadEnvelope({blockId}, context) {
      const {block, finalized} = await getBlockResponse(chain, blockId);
      const slot = block.message.slot;
      const fork = config.getForkName(slot);

      if (!isForkPostGloas(fork)) {
        throw new ApiError(
          400,
          `Execution payload envelopes are not available for pre-gloas fork=${fork}, slot=${slot}`
        );
      }

      const blockRoot = config.getForkTypes(slot).BeaconBlock.hashTreeRoot(block.message);
      const blockRootHex = toRootHex(blockRoot);

      // A Gloas checkpoint finalizes the payload its block builds on.
      const payloadFinalized = finalized && blockRootHex !== chain.forkChoice.getFinalizedCheckpoint().rootHex;
      const fullBlock = payloadFinalized ? null : chain.forkChoice.getBlockHex(blockRootHex, PayloadStatus.FULL);
      if (!payloadFinalized && fullBlock === null) {
        throw new ApiError(404, `Execution payload envelope not found for slot=${slot}, blockRoot=${blockRootHex}`);
      }

      let data: Uint8Array | SignedExecutionPayloadEnvelope | null;
      try {
        data = context?.returnBytes
          ? await chain.getSerializedExecutionPayloadEnvelope(slot, blockRootHex)
          : await chain.getExecutionPayloadEnvelope(slot, blockRootHex);
      } catch (e) {
        if (e instanceof EnvelopeReconstructionError) {
          // The envelope is archived but our EL cannot serve it right now (EL down, or it does not
          // have the body / block access list): 503 so clients retry or ask another node, rather than
          // 500 for what is not a beacon node fault. A body root mismatch is a local inconsistency.
          const unavailable =
            e.type.code === EnvelopeReconstructionErrorCode.ENGINE_UNAVAILABLE ||
            e.type.code === EnvelopeReconstructionErrorCode.BODY_UNAVAILABLE;
          throw new ApiError(unavailable ? 503 : 500, `Failed to reconstruct execution payload envelope: ${e.message}`);
        }
        throw e;
      }

      if (!data) {
        throw new ApiError(404, `Execution payload envelope not found for slot=${slot}, blockRoot=${blockRootHex}`);
      }

      return {
        data,
        meta: {
          executionOptimistic: fullBlock !== null && isOptimisticBlock(fullBlock),
          finalized: payloadFinalized,
          version: fork,
        },
      };
    },

    async getBlobSidecars({blockId, indices}) {
      assertUniqueItems(indices, "Duplicate indices provided");

      const {block, executionOptimistic, finalized} = await getBlockResponse(chain, blockId);
      const fork = config.getForkName(block.message.slot);
      const blockRoot = sszTypesFor(fork).BeaconBlock.hashTreeRoot(block.message);
      const blockRootHex = toRootHex(blockRoot);

      if (isForkPostGloas(fork)) {
        throw new ApiError(
          400,
          `Blob sidecars are not available for post-gloas fork=${fork}, slot=${block.message.slot}, use /eth/v1/beacon/blobs instead`
        );
      }

      let data: deneb.BlobSidecars;

      if (isForkPostFulu(fork)) {
        const {targetCustodyGroupCount} = chain.custodyConfig;
        if (targetCustodyGroupCount < NUMBER_OF_COLUMNS / 2) {
          throw new ApiError(
            503,
            `Custody group count of ${targetCustodyGroupCount} is not sufficient to serve blob sidecars, must custody at least ${NUMBER_OF_COLUMNS / 2} data columns`
          );
        }

        const blobKzgCommitments = (block.message.body as deneb.BeaconBlockBody).blobKzgCommitments;
        const blobCount = blobKzgCommitments.length;

        if (blobCount > 0) {
          const dataColumnSidecars = await chain.getDataColumnSidecars(block.message.slot, blockRootHex);

          if (dataColumnSidecars.length === 0) {
            throw new ApiError(
              404,
              `dataColumnSidecars not found in db for slot=${block.message.slot} root=${toRootHex(blockRoot)} blobs=${blobCount}`
            );
          }

          for (const index of indices ?? []) {
            if (index < 0 || index >= blobCount) {
              throw new ApiError(400, `Invalid blob index ${index}, must be between 0 and ${blobCount - 1}`);
            }
          }

          const indicesToReconstruct = indices ?? Array.from({length: blobCount}, (_, i) => i);

          const timer = metrics?.recoverBlobSidecars.reconstructionTime.startTimer();
          const blobs = await reconstructBlobs(dataColumnSidecars, indicesToReconstruct);
          timer?.();
          metrics?.recoverBlobSidecars.blobsReconstructed.inc(indicesToReconstruct.length);

          const signedBlockHeader = signedBlockToSignedHeader(config, block);

          data = await Promise.all(
            indicesToReconstruct.map(async (index, i) => {
              // record per column computation time
              const compTimer = metrics?.peerDas.dataColumnSidecarComputationTime.startTimer();
              // Reconstruct blob sidecar from blob
              const kzgCommitment = blobKzgCommitments[index];
              const blob = blobs[i]; // Use i since blobs only contains requested indices
              const kzgProof = await kzg.asyncComputeBlobKzgProof(blob, kzgCommitment);
              const kzgCommitmentInclusionProof = computePreFuluKzgCommitmentsInclusionProof(
                fork,
                block.message.body as BeaconBlockBody,
                index
              );
              compTimer?.();
              return {index, blob, kzgCommitment, kzgProof, signedBlockHeader, kzgCommitmentInclusionProof};
            })
          );
        } else {
          data = [];
        }
      } else if (isForkPostDeneb(fork)) {
        const blobSidecars = await chain.getBlobSidecars(block.message.slot, blockRootHex);

        if (!blobSidecars) {
          throw new ApiError(
            404,
            `blobSidecars not found in db for slot=${block.message.slot} root=${toRootHex(blockRoot)}`
          );
        }

        data = indices ? blobSidecars.filter(({index}) => indices.includes(index)) : blobSidecars;
      } else {
        data = [];
      }

      return {
        data,
        meta: {executionOptimistic, finalized, version: fork},
      };
    },

    async getBlobs({blockId, versionedHashes}) {
      assertUniqueItems(versionedHashes, "Duplicate versioned hashes provided");

      const {block, executionOptimistic, finalized} = await getBlockResponse(chain, blockId);
      const fork = config.getForkName(block.message.slot);
      const blockRoot = sszTypesFor(fork).BeaconBlock.hashTreeRoot(block.message);
      const blockRootHex = toRootHex(blockRoot);

      let blobs: deneb.Blobs;

      if (isForkPostFulu(fork)) {
        const {targetCustodyGroupCount} = chain.custodyConfig;
        if (targetCustodyGroupCount < NUMBER_OF_COLUMNS / 2) {
          throw new ApiError(
            503,
            `Custody group count of ${targetCustodyGroupCount} is not sufficient to serve blobs, must custody at least ${NUMBER_OF_COLUMNS / 2} data columns`
          );
        }

        const blobKzgCommitments = getBlobKzgCommitments(fork, block as SignedBeaconBlock<ForkPostFulu>);
        const blobCount = blobKzgCommitments.length;

        if (blobCount > 0) {
          const dataColumnSidecars = await chain.getDataColumnSidecars(block.message.slot, blockRootHex);

          if (dataColumnSidecars.length === 0) {
            throw new ApiError(
              404,
              `dataColumnSidecars not found in db for slot=${block.message.slot} root=${toRootHex(blockRoot)} blobs=${blobCount}`
            );
          }

          let indicesToReconstruct: number[];
          if (versionedHashes) {
            const blockVersionedHashes = blobKzgCommitments.map((commitment) =>
              toHex(kzgCommitmentToVersionedHash(commitment))
            );
            indicesToReconstruct = [];
            for (const requestedHash of versionedHashes) {
              const index = blockVersionedHashes.findIndex((hash) => hash === requestedHash);
              if (index === -1) {
                throw new ApiError(400, `Versioned hash ${requestedHash} not found in block`);
              }
              indicesToReconstruct.push(index);
            }
            indicesToReconstruct.sort((a, b) => a - b);
          } else {
            indicesToReconstruct = Array.from({length: blobCount}, (_, i) => i);
          }

          const timer = metrics?.peerDas.dataColumnsReconstructionTime.startTimer();
          blobs = await reconstructBlobs(dataColumnSidecars, indicesToReconstruct);
          timer?.();
          metrics?.peerDas.reconstructedColumns.inc(indicesToReconstruct.length);
        } else {
          blobs = [];
        }
      } else if (isForkPostDeneb(fork)) {
        const blobSidecars = await chain.getBlobSidecars(block.message.slot, blockRootHex);

        if (!blobSidecars) {
          throw new ApiError(
            404,
            `blobSidecars not found in db for slot=${block.message.slot} root=${toRootHex(blockRoot)}`
          );
        }

        blobs = blobSidecars.sort((a, b) => a.index - b.index).map(({blob}) => blob);

        if (blobs.length && versionedHashes) {
          const kzgCommitments = (block as deneb.SignedBeaconBlock).message.body.blobKzgCommitments;

          const blockVersionedHashes = kzgCommitments.map((commitment) =>
            toHex(kzgCommitmentToVersionedHash(commitment))
          );

          const requestedIndices: number[] = [];
          for (const requestedHash of versionedHashes) {
            const index = blockVersionedHashes.findIndex((hash) => hash === requestedHash);
            if (index === -1) {
              throw new ApiError(400, `Versioned hash ${requestedHash} not found in block`);
            }
            requestedIndices.push(index);
          }

          blobs = requestedIndices.sort((a, b) => a - b).map((index) => blobs[index]);
        }
      } else {
        blobs = [];
      }

      let payloadExecutionOptimistic = executionOptimistic;
      let payloadFinalized = finalized;
      if (isForkPostGloas(fork)) {
        payloadFinalized = finalized && blockRootHex !== chain.forkChoice.getFinalizedCheckpoint().rootHex;
        const fullBlock = payloadFinalized ? null : chain.forkChoice.getBlockHex(blockRootHex, PayloadStatus.FULL);
        payloadExecutionOptimistic = !payloadFinalized && (fullBlock === null || isOptimisticBlock(fullBlock));
      }

      return {
        data: blobs,
        meta: {executionOptimistic: payloadExecutionOptimistic, finalized: payloadFinalized},
      };
    },
  };
}

async function reconstructBuilderSignedBlockContents(
  chain: ApiModules["chain"],
  signedBlindedBlock: WithOptionalBytes<SignedBlindedBeaconBlock>
): Promise<SignedBlockContents> {
  const executionBuilder = chain.executionBuilder;
  if (!executionBuilder) {
    throw Error("executionBuilder required to publish SignedBlindedBeaconBlock");
  }

  return executionBuilder.submitBlindedBlock(signedBlindedBlock);
}

async function submitBlindedBlockToBuilder(
  chain: ApiModules["chain"],
  signedBlindedBlock: WithOptionalBytes<SignedBlindedBeaconBlock>
): Promise<void> {
  const executionBuilder = chain.executionBuilder;
  if (!executionBuilder) {
    throw Error("executionBuilder required to submit SignedBlindedBeaconBlock to builder");
  }
  await executionBuilder.submitBlindedBlockNoResponse(signedBlindedBlock);
}
