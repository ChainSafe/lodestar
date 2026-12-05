import {BitArray} from "@chainsafe/ssz";
import {routes} from "@lodestar/api";
import {ApplicationMethods} from "@lodestar/api/server";
import {ExecutionStatus, PayloadStatus, ProtoBlock} from "@lodestar/fork-choice";
import {
  BUILDER_INDEX_SELF_BUILD,
  ForkBls,
  ForkName,
  ForkPostBellatrix,
  ForkPostDeneb,
  ForkPreDeneb,
  ForkPreGloas,
  ForkSeq,
  GENESIS_EPOCH,
  GENESIS_SLOT,
  MAX_COMMITTEES_PER_SLOT_PQ,
  SLOTS_PER_EPOCH,
  SLOTS_PER_HISTORICAL_ROOT,
  SYNC_COMMITTEE_SUBNET_SIZE,
  isForkPostBellatrix,
  isForkPostDeneb,
  isForkPostElectra,
  isForkPostFulu,
  isForkPostGloas,
  isForkPostHeze,
} from "@lodestar/params";
import {
  DataAvailabilityStatus,
  IBeaconStateView,
  IBeaconStateViewGloas,
  beaconBlockToBlinded,
  calculateCommitteeAssignments,
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
  computeTimeAtSlot,
  getCurrentSlot,
  getGloasMessageTypes,
  getInclusionListCommittee,
  isStatePostAltair,
  isStatePostGloas,
  proposerShufflingDecisionRoot,
} from "@lodestar/state-transition";
import {
  Attestation,
  BLSSignature,
  BeaconBlock,
  BlindedBeaconBlock,
  BlockContents,
  Bytes32,
  CommitteeIndex,
  Epoch,
  ProducedBlockSource,
  Root,
  Slot,
  ValidatorIndex,
  Wei,
  bellatrix,
  getValidatorStatus,
  gloas,
  phase0,
  pq,
  ssz,
  sszTypesFor,
} from "@lodestar/types";
import {
  GWEI_TO_WEI,
  TimeoutError,
  byteArrayEquals,
  defer,
  formatWeiToEth,
  fromHex,
  prettyGweiToEth,
  prettyWeiToEth,
  resolveOrRacePromises,
  sleep,
  toHex,
  toPrintableUrl,
  toRootHex,
} from "@lodestar/utils";
import {MAX_BUILDER_BOOST_FACTOR} from "@lodestar/validator";
import {BlockInputSource} from "../../../chain/blocks/blockInput/types.js";
import {InclusionListSource} from "../../../chain/blocks/types.js";
import {
  AttestationError,
  AttestationErrorCode,
  GossipAction,
  ProposerPreferencesError,
  ProposerPreferencesErrorCode,
  SyncCommitteeError,
  SyncCommitteeErrorCode,
} from "../../../chain/errors/index.js";
import {ChainEvent, CommonBlockBody} from "../../../chain/index.js";
import {PooledExecutionPayloadBid} from "../../../chain/opPools/index.js";
import {addPqAggregate} from "../../../chain/pq/index.js";
import {PREPARE_NEXT_SLOT_BPS} from "../../../chain/prepareNextSlot.js";
import {BlockType, ProduceFullDeneb, ProduceFullGloas} from "../../../chain/produceBlock/index.js";
import {RegenCaller} from "../../../chain/regen/index.js";
import {CheckpointHex} from "../../../chain/stateCache/types.js";
import {
  InclusionListValidationResult,
  validateApiAggregateAndProof,
  validateApiPqAggregate,
  validateGossipInclusionList,
} from "../../../chain/validation/index.js";
import {validateGossipProposerPreferences} from "../../../chain/validation/proposerPreferences.js";
import {validateSyncCommitteeGossipContributionAndProof} from "../../../chain/validation/syncCommitteeContributionAndProof.js";
import {ZERO_HASH} from "../../../constants/index.js";
import {BuilderApiBid, decodeBuilderUrl} from "../../../execution/builder/apiClient.js";
import {BuilderStatus, NoBidReceived} from "../../../execution/builder/http.js";
import {getBuilderBidTotalGwei, validateBuilderApiExecutionPayloadBid} from "../../../execution/builder/validateBid.js";
import {validateGossipFnRetryUnknownRoot} from "../../../network/processor/gossipHandlers.js";
import {CommitteeSubscription} from "../../../network/subnets/index.js";
import {callInNextEventLoop} from "../../../util/eventLoop.js";
import {isOptimisticBlock} from "../../../util/forkChoice.js";
import {getBlockGraffiti, toGraffitiBytes} from "../../../util/graffiti.js";
import {getLodestarClientVersion} from "../../../util/metadata.js";
import {ApiOptions} from "../../options.js";
import {getStateResponseWithRegen} from "../beacon/state/utils.js";
import {
  AggregateAlreadySeen,
  ApiError,
  FailureList,
  IndexedError,
  NodeIsSyncing,
  OnlySupportedByDVT,
} from "../errors.js";
import {ApiModules} from "../types.js";
import {notWhileSyncing} from "../utils.js";
import {
  computeSubnetForCommitteesAtSlot,
  getPubkeysForIndices,
  selectBlockProductionSource,
  selectBlockProductionSourceByBoostFactor,
} from "./utils.js";

/**
 * Cutoff time to wait from start of the slot for execution and builder block production apis to resolve.
 * Post this time, race execution and builder to pick whatever resolves first.
 *
 * Empirically the builder block resolves in ~1 second, and execution block resolves in <500 ms.
 * A cutoff of 1667 BPS (2 seconds for 12s slots) gives enough time and if there are unexpected delays
 * it ensures we publish in time as proposals after the attestation deadline will likely be orphaned
 * due to proposer boost reorg.
 */
const BLOCK_PRODUCTION_RACE_CUTOFF_BPS = 1667;
/**
 * Post-gloas cutoff, kept at 1667 BPS (2 seconds for 12s slots) for now.
 *
 * TODO GLOAS: revisit, the block propagates faster as it only commits to a bid and the attestation deadline changed
 */
export const BLOCK_PRODUCTION_RACE_CUTOFF_GLOAS_BPS = 1667;

type BidCandidate = {
  signedBid: gloas.SignedExecutionPayloadBid;
  /** Total payment in Gwei, counting the execution payment at most at the entry's cap */
  totalGwei: bigint;
  boostFactor: bigint;
  url?: string;
  /** Time in milliseconds from the slot start when the bid was received */
  receivedMs: number;
};

/**
 * Ranking value of a bid, the boosted total payment scaled by 100 as `boostFactor` is a percentage.
 * Kept scaled so bids that differ by less than a percent are not truncated into a tie.
 */
function getBoostedTotalScaled({totalGwei, boostFactor}: BidCandidate): bigint {
  return boostFactor * totalGwei;
}

/** Order bid candidates by preference, best first, used to select a bid and to log the ranking */
function compareBidCandidates(a: BidCandidate, b: BidCandidate): number {
  // Preserve max boost preference before comparing bid values
  const aIsMaxBoost = a.boostFactor === MAX_BUILDER_BOOST_FACTOR;
  const bIsMaxBoost = b.boostFactor === MAX_BUILDER_BOOST_FACTOR;
  if (aIsMaxBoost !== bIsMaxBoost) {
    return aIsMaxBoost ? -1 : 1;
  }

  const aBoostedTotal = getBoostedTotalScaled(a);
  const bBoostedTotal = getBoostedTotalScaled(b);
  if (aBoostedTotal !== bBoostedTotal) {
    return aBoostedTotal > bBoostedTotal ? -1 : 1;
  }

  // A tie prefers a builder api bid over the p2p bid
  const aIsBuilderApi = a.url !== undefined;
  const bIsBuilderApi = b.url !== undefined;
  if (aIsBuilderApi !== bIsBuilderApi) {
    return aIsBuilderApi ? -1 : 1;
  }

  // and the earlier received bid between builder api bids
  return a.receivedMs - b.receivedMs;
}

type ParentStates = {parentState: IBeaconStateView; parentStateWithPayload: IBeaconStateView};

type ProduceBlockContentsRes = {executionPayloadValue: Wei; consensusBlockValue: Wei} & {
  data: BlockContents<ForkPreGloas>;
  version: ForkPreGloas;
};
type ProduceBlindedBlockRes = {executionPayloadValue: Wei; consensusBlockValue: Wei} & {
  data: BlindedBeaconBlock;
  version: ForkPostBellatrix;
};

type ProduceBlindedBlockOrBlockContentsRes = {executionPayloadSource: ProducedBlockSource} & (
  | (ProduceBlockContentsRes & {executionPayloadBlinded: false})
  | (ProduceBlindedBlockRes & {executionPayloadBlinded: true})
);

/**
 * Engine block selection reasons tracked in metrics / logs
 */
export enum EngineBlockSelectionReason {
  BuilderDisabled = "builder_disabled",
  BuilderError = "builder_error",
  BuilderTimeout = "builder_timeout",
  BuilderPending = "builder_pending",
  BuilderNoBid = "builder_no_bid",
  BuilderCircuitBreaker = "builder_circuit_breaker",
  BuilderCensorship = "builder_censorship",
  BlockValue = "block_value",
  EnginePreferred = "engine_preferred",
}

/**
 * Builder block selection reasons tracked in metrics / logs
 */
export enum BuilderBlockSelectionReason {
  EngineDisabled = "engine_disabled",
  EngineError = "engine_error",
  EnginePending = "engine_pending",
  BlockValue = "block_value",
  BuilderPreferred = "builder_preferred",
}

export type BlockSelectionResult =
  | {
      source: ProducedBlockSource.engine;
      reason: EngineBlockSelectionReason;
    }
  | {
      source: ProducedBlockSource.builder;
      reason: BuilderBlockSelectionReason;
    };

/**
 * Server implementation for handling validator duties.
 * See `@lodestar/validator/src/api` for the client implementation).
 */
export function getValidatorApi(
  opts: ApiOptions,
  {chain, config, logger, metrics, network, sync}: ApiModules
): ApplicationMethods<routes.validator.Endpoints> {
  let genesisBlockRoot: Root | null = null;

  /**
   * Validator clock may be advanced from beacon's clock. If the validator requests a resource in a
   * future slot, wait some time instead of rejecting the request because it's in the future.
   * This value is the same to MAXIMUM_GOSSIP_CLOCK_DISPARITY.
   * For very fast networks, reduce clock disparity to half a slot.
   */
  const MAX_API_CLOCK_DISPARITY_SEC = Math.min(
    config.MAXIMUM_GOSSIP_CLOCK_DISPARITY / 1000,
    config.SLOT_DURATION_MS / 2000
  );
  const MAX_API_CLOCK_DISPARITY_MS = MAX_API_CLOCK_DISPARITY_SEC * 1000;

  /** Compute and cache the genesis block root */
  async function getGenesisBlockRoot(state: IBeaconStateView): Promise<Root> {
    if (!genesisBlockRoot) {
      // Close to genesis the genesis block may not be available in the DB
      if (state.slot === GENESIS_SLOT) {
        genesisBlockRoot = state.computeAnchorCheckpoint().checkpoint.root;
      } else if (state.slot < SLOTS_PER_HISTORICAL_ROOT) {
        genesisBlockRoot = state.getBlockRootAtSlot(GENESIS_SLOT);
      } else {
        const blockRes = await chain.getCanonicalBlockAtSlot(GENESIS_SLOT);
        if (blockRes) {
          genesisBlockRoot = config
            .getForkTypes(blockRes.block.message.slot)
            .BeaconBlock.hashTreeRoot(blockRes.block.message);
        }
      }
    }

    // If for some reason the genesisBlockRoot is not able don't prevent validators from
    // proposing or attesting. If the genesisBlockRoot is wrong, at worst it may trigger a re-fetch of the duties
    return genesisBlockRoot || ZERO_HASH;
  }

  /**
   * If advancing the local clock `MAX_API_CLOCK_DISPARITY_MS` ticks to the requested slot, wait for its start
   * Prevents the validator from getting errors from the API if the clock is a bit advanced
   */
  async function waitForSlot(slot: Slot): Promise<void> {
    if (slot <= 0) {
      return;
    }

    const slotStartSec = computeTimeAtSlot(config, slot, chain.genesisTime);
    const msToSlot = slotStartSec * 1000 - Date.now();

    if (msToSlot > MAX_API_CLOCK_DISPARITY_MS) {
      throw Error(`Requested slot ${slot} is in the future`);
    }

    if (msToSlot > 0) {
      await chain.clock.waitForSlot(slot);
    }

    // else, clock already in slot or slot is in the past
  }

  /**
   * If advancing the local clock `MAX_API_CLOCK_DISPARITY_MS` ticks to the next epoch, wait for slot 0 of the next epoch.
   * Prevents a validator from not being able to get the attestater duties correctly if the beacon and validator clocks are off
   */
  async function waitForNextClosestEpoch(): Promise<void> {
    const toNextEpochMs = msToNextEpoch();
    if (toNextEpochMs > 0 && toNextEpochMs < MAX_API_CLOCK_DISPARITY_MS) {
      const nextEpoch = chain.clock.currentEpoch + 1;
      await chain.clock.waitForSlot(computeStartSlotAtEpoch(nextEpoch));
    }
  }

  /**
   * Compute ms to the next epoch.
   */
  function msToNextEpoch(): number {
    const nextEpoch = chain.clock.currentEpoch + 1;
    const nextEpochSlot = computeStartSlotAtEpoch(nextEpoch);
    const nextEpochStartSec = computeTimeAtSlot(config, nextEpochSlot, chain.genesisTime);
    return nextEpochStartSec * 1000 - Date.now();
  }

  function currentEpochWithDisparity(): Epoch {
    return computeEpochAtSlot(getCurrentSlot(config, chain.genesisTime - MAX_API_CLOCK_DISPARITY_SEC));
  }

  function getBlockValueLogInfo(
    block: {executionPayloadValue: bigint; consensusBlockValue: bigint},
    source?: ProducedBlockSource
  ): Record<string, string> {
    const executionValue = block.executionPayloadValue;
    const consensusValue = block.consensusBlockValue;
    const totalValue = executionValue + consensusValue;

    if (source == null) {
      return {
        executionPayloadValue: prettyWeiToEth(executionValue),
        consensusBlockValue: prettyWeiToEth(consensusValue),
        blockTotalValue: prettyWeiToEth(totalValue),
      };
    }
    if (source === ProducedBlockSource.builder) {
      return {
        builderExecutionPayloadValue: prettyWeiToEth(executionValue),
        builderConsensusBlockValue: prettyWeiToEth(consensusValue),
        builderBlockTotalValue: prettyWeiToEth(totalValue),
      };
    }
    return {
      engineExecutionPayloadValue: prettyWeiToEth(executionValue),
      engineConsensusBlockValue: prettyWeiToEth(consensusValue),
      engineBlockTotalValue: prettyWeiToEth(totalValue),
    };
  }

  /**
   * This function is called 1s before next epoch, usually at that time PrepareNextSlotScheduler finishes
   * so we should have checkpoint state, otherwise wait for up to the slot 1 of epoch.
   *      slot epoch        0            1
   *           |------------|------------|
   *                    ^  ^
   *                    |  |
   *                    |  |
   *                    | waitForCheckpointState (1s before slot 0 of epoch, wait until slot 1 of epoch)
   *                    |
   *              prepareNextSlot (4s before next slot)
   */
  async function waitForCheckpointState(cpHex: CheckpointHex): Promise<IBeaconStateView | null> {
    const cpState = chain.regen.getCheckpointStateSync(cpHex);
    if (cpState) {
      return cpState;
    }
    const cp = {
      epoch: cpHex.epoch,
      root: fromHex(cpHex.rootHex),
    };
    const slot0 = computeStartSlotAtEpoch(cp.epoch);
    // if not, wait for ChainEvent.checkpoint event until slot 1 of epoch
    let listener: ((eventCp: phase0.Checkpoint) => void) | null = null;
    const foundCPState = await Promise.race([
      new Promise((resolve) => {
        listener = (eventCp) => {
          resolve(ssz.phase0.Checkpoint.equals(eventCp, cp));
        };
        chain.emitter.once(ChainEvent.checkpoint, listener);
      }),
      // in rare case, checkpoint state cache may happen up to 6s of slot 0 of epoch
      // so we wait for it until the slot 1 of epoch
      chain.clock.waitForSlot(slot0 + 1),
    ]);

    if (listener != null) {
      chain.emitter.off(ChainEvent.checkpoint, listener);
    }

    if (foundCPState === true) {
      return chain.regen.getCheckpointStateSync(cpHex);
    }

    return null;
  }

  /**
   * Post merge, the CL and EL could be out of step in the sync, and could result in
   * Syncing status of the chain head. To be precise:
   * 1. CL could be ahead of the EL, with the validity of head payload not yet verified
   * 2. CL could be on an invalid chain of execution blocks with a non-existent
   *    or non-available parent that never syncs up
   *
   * Both the above scenarios could be problematic and hence validator shouldn't participate
   * or weigh its vote on a head till it resolves to a Valid execution status.
   * Following activities should be skipped on an Optimistic head (with Syncing status):
   * 1. Attestation if the head block voted for (post-gloas the variant voted for) or the targetRoot is optimistic
   * 2. SyncCommitteeContribution if if the root for which to produce contribution is Optimistic.
   * 3. ProduceBlock if the parentRoot (chain's current head) is optimistic. Must be checked
   *    explicitly as only local payload production consults the EL, blinded blocks from an
   *    external builder or bid based blocks (gloas) can be produced without a synced EL.
   * 4. SyncCommitteeSignature (base sync committee message) is aborted in the validator client
   *    (see SyncCommitteeService) when the head root it would sign is optimistic, since it is
   *    produced from the head root without a beacon-node produce endpoint to gate here. Spec:
   *    https://github.com/ethereum/consensus-specs/blob/v1.6.1/sync/optimistic.md#participating-in-sync-committees
   */

  function notOnOptimisticBlockRoot(beaconBlockRoot: Root): void {
    const protoBeaconBlock = chain.forkChoice.getBlockDefaultStatus(beaconBlockRoot);
    if (!protoBeaconBlock) {
      throw new ApiError(404, `Block not in forkChoice, beaconBlockRoot=${toRootHex(beaconBlockRoot)}`);
    }

    if (protoBeaconBlock.executionStatus === ExecutionStatus.Syncing)
      throw new NodeIsSyncing(
        `Block's execution payload not yet validated, executionPayloadBlockHash=${protoBeaconBlock.executionPayloadBlockHash} number=${protoBeaconBlock.executionPayloadNumber}`
      );
  }

  function notOnOutOfRangeData(beaconBlockRoot: Root): void {
    const protoBeaconBlock = chain.forkChoice.getBlockDefaultStatus(beaconBlockRoot);
    if (!protoBeaconBlock) {
      throw new ApiError(404, `Block not in forkChoice, beaconBlockRoot=${toRootHex(beaconBlockRoot)}`);
    }

    if (protoBeaconBlock.dataAvailabilityStatus === DataAvailabilityStatus.OutOfRange)
      throw new NodeIsSyncing("Block's data is out of range and not validated");
  }

  async function produceBuilderBlindedBlock(
    slot: Slot,
    randaoReveal: BLSSignature,
    graffiti: Bytes32,
    // as of now fee recipient checks can not be performed because builder does not return bid recipient
    {
      commonBlockBodyPromise,
      parentBlock,
      parentStatesPromise,
    }: Omit<routes.validator.ExtraProduceBlockOpts, "builderSelection"> & {
      commonBlockBodyPromise: Promise<CommonBlockBody>;
      parentBlock: ProtoBlock;
      parentStatesPromise: Promise<ParentStates>;
    }
  ): Promise<ProduceBlindedBlockRes> {
    const version = config.getForkName(slot);
    if (!isForkPostBellatrix(version)) {
      throw Error(`Invalid fork=${version} for produceBuilderBlindedBlock`);
    }

    const source = ProducedBlockSource.builder;
    metrics?.blockProductionRequests.inc({source});

    // Error early for builder if builder flow not active
    if (!chain.executionBuilder) {
      throw Error("External builder not configured");
    }

    switch (chain.executionBuilder.status) {
      case BuilderStatus.disabled:
        throw Error("External builder disabled due to failed status check");
      case BuilderStatus.circuitBreaker:
        throw Error("External builder circuit breaker is activated");
      case BuilderStatus.enabled:
        // continue
        break;
    }

    let timer: undefined | ((opts: {source: ProducedBlockSource}) => number);
    try {
      timer = metrics?.blockProductionTime.startTimer();
      const {block, executionPayloadValue, consensusBlockValue} = await chain.produceBlindedBlock({
        slot,
        parentBlock,
        randaoReveal,
        graffiti,
        commonBlockBodyPromise,
        ...(await parentStatesPromise),
      });

      metrics?.blockProductionSuccess.inc({source});
      metrics?.blockProductionNumAggregated.observe({source}, block.body.attestations.length);
      metrics?.blockProductionConsensusBlockValue.observe({source}, Number(formatWeiToEth(consensusBlockValue)));
      metrics?.blockProductionExecutionPayloadValue.observe({source}, Number(formatWeiToEth(executionPayloadValue)));
      logger.verbose("Produced blinded block", {
        slot,
        executionPayloadValue: prettyWeiToEth(executionPayloadValue),
        consensusBlockValue: prettyWeiToEth(consensusBlockValue),
        root: toRootHex(config.getPostBellatrixForkTypes(slot).BlindedBeaconBlock.hashTreeRoot(block)),
      });

      if (chain.opts.persistProducedBlocks) {
        void chain.persistBlock(block, "produced_builder_block");
      }

      return {data: block, version, executionPayloadValue, consensusBlockValue};
    } finally {
      if (timer) timer({source});
    }
  }

  async function produceEngineBlockContents(
    slot: Slot,
    randaoReveal: BLSSignature,
    graffiti: Bytes32,
    {
      feeRecipient,
      strictFeeRecipientCheck,
      commonBlockBodyPromise,
      parentBlock,
      parentStatesPromise,
    }: Omit<routes.validator.ExtraProduceBlockOpts, "builderSelection"> & {
      commonBlockBodyPromise: Promise<CommonBlockBody>;
      parentBlock: ProtoBlock;
      parentStatesPromise: Promise<ParentStates>;
    }
  ): Promise<ProduceBlockContentsRes & {shouldOverrideBuilder?: boolean}> {
    const version = config.getForkName(slot);
    if (isForkPostGloas(version)) {
      throw Error(`produceEngineBlockContents called for post-gloas fork=${version}`);
    }
    const source = ProducedBlockSource.engine;
    metrics?.blockProductionRequests.inc({source});

    let timer: undefined | ((opts: {source: ProducedBlockSource}) => number);
    try {
      timer = metrics?.blockProductionTime.startTimer();
      const {block, executionPayloadValue, consensusBlockValue, shouldOverrideBuilder} = await chain.produceBlock({
        slot,
        parentBlock,
        randaoReveal,
        graffiti,
        feeRecipient,
        commonBlockBodyPromise,
        ...(await parentStatesPromise),
      });
      if (strictFeeRecipientCheck && feeRecipient && isForkPostBellatrix(version)) {
        const blockFeeRecipient = toHex((block as bellatrix.BeaconBlock).body.executionPayload.feeRecipient);
        if (blockFeeRecipient !== feeRecipient) {
          throw Error(`Invalid feeRecipient set in engine block expected=${feeRecipient} actual=${blockFeeRecipient}`);
        }
      }

      metrics?.blockProductionSuccess.inc({source});
      metrics?.blockProductionNumAggregated.observe({source}, block.body.attestations.length);
      metrics?.blockProductionConsensusBlockValue.observe({source}, Number(formatWeiToEth(consensusBlockValue)));
      metrics?.blockProductionExecutionPayloadValue.observe({source}, Number(formatWeiToEth(executionPayloadValue)));

      const blockRoot = toRootHex(config.getForkTypes(slot).BeaconBlock.hashTreeRoot(block));
      logger.verbose("Produced execution block", {
        slot,
        executionPayloadValue: prettyWeiToEth(executionPayloadValue),
        consensusBlockValue: prettyWeiToEth(consensusBlockValue),
        root: blockRoot,
      });
      if (chain.opts.persistProducedBlocks) {
        void chain.persistBlock(block, "produced_engine_block");
      }
      if (isForkPostDeneb(version)) {
        const produceResult = chain.blockProductionCache.get(blockRoot);
        if (produceResult === undefined) {
          throw Error("production result missing in cache");
        }
        if (!isForkPostDeneb(produceResult.fork)) {
          throw Error("production result is for pre-deneb fork");
        }
        if (produceResult.type !== BlockType.Full) {
          throw Error("production result is not full block");
        }
        const blobsBundle = (produceResult as ProduceFullDeneb).blobsBundle;

        return {
          data: {
            block: block as BeaconBlock<ForkPostDeneb & ForkPreGloas>,
            blobs: blobsBundle.blobs,
            kzgProofs: blobsBundle.proofs,
          },
          version,
          executionPayloadValue,
          consensusBlockValue,
          shouldOverrideBuilder,
        };
      }

      return {
        data: {block: block as BeaconBlock<ForkPreDeneb>},
        version,
        executionPayloadValue,
        consensusBlockValue,
        shouldOverrideBuilder,
      };
    } finally {
      if (timer) timer({source});
    }
  }

  async function produceEngineOrBuilderBlock(
    slot: Slot,
    randaoReveal: BLSSignature,
    graffiti?: string,
    // TODO deneb: skip randao verification
    _skipRandaoVerification?: boolean,
    builderBoostFactor?: bigint,
    {feeRecipient, builderSelection, strictFeeRecipientCheck}: routes.validator.ExtraProduceBlockOpts = {}
  ): Promise<ProduceBlindedBlockOrBlockContentsRes> {
    builderSelection = builderSelection ?? routes.validator.BuilderSelection.MaxProfit;
    if (builderSelection === routes.validator.BuilderSelection.BuilderOnly) {
      logger.warn("Builder selection builderonly is no longer supported, treating as builderalways");
      builderSelection = routes.validator.BuilderSelection.BuilderAlways;
    }
    builderBoostFactor = builderBoostFactor ?? BigInt(100);
    if (builderBoostFactor > MAX_BUILDER_BOOST_FACTOR) {
      throw new ApiError(400, `Invalid builderBoostFactor=${builderBoostFactor} > MAX_BUILDER_BOOST_FACTOR`);
    }

    notWhileSyncing(chain, sync.state);
    await waitForSlot(slot); // Must never request for a future slot > currentSlot

    const parentBlock = chain.getProposerHead(slot);
    const {blockRoot: parentBlockRootHex, slot: parentSlot} = parentBlock;
    const parentBlockRoot = fromHex(parentBlockRootHex);
    // An optimistic validator MUST NOT produce a block
    if (isOptimisticBlock(parentBlock)) {
      throw new NodeIsSyncing(
        `Parent block's execution payload not yet validated, executionPayloadBlockHash=${parentBlock.executionPayloadBlockHash}`
      );
    }
    notOnOutOfRangeData(parentBlockRoot);
    metrics?.blockProductionSlotDelta.set(slot - parentSlot);

    // Fetch the production state once and thread it to all downstream production calls, not awaited so each
    // block source includes it in its production time. Only reached for pre-gloas slots (produceBlockV3 rejects
    // post-gloas forks), the execution payload is part of the parent block so its state already includes it
    const parentStatesPromise: Promise<ParentStates> = chain.regen
      .getBlockSlotState(parentBlock, slot, {dontTransferCache: true}, RegenCaller.produceBlock)
      .then((parentState) => ({parentState, parentStateWithPayload: parentState}));

    const fork = config.getForkName(slot);

    const isBuilderEnabled =
      ForkSeq[fork] >= ForkSeq.bellatrix &&
      chain.executionBuilder !== undefined &&
      builderSelection !== routes.validator.BuilderSelection.ExecutionOnly;

    const graffitiBytes = toGraffitiBytes(
      getBlockGraffiti(graffiti, getLodestarClientVersion(opts), chain.executionEngine.clientVersion, {
        private: opts.private,
        graffitiAppend: chain.opts.graffitiAppend,
      })
    );

    const loggerContext = {
      slot,
      parentSlot,
      parentBlockRoot: parentBlockRootHex,
      fork,
      builderSelection,
      isBuilderEnabled,
      strictFeeRecipientCheck,
      builderBoostFactor,
    };

    logger.verbose("Assembling block with produceEngineOrBuilderBlock", loggerContext);

    // Defer common block body production to make sure we sent async builder and engine requests before
    const deferredCommonBlockBody = defer<CommonBlockBody>();
    const commonBlockBodyPromise = deferredCommonBlockBody.promise;

    // use abort controller to stop waiting for both block sources
    const controller = new AbortController();

    // Start calls for building execution and builder blocks
    const builderPromise = isBuilderEnabled
      ? produceBuilderBlindedBlock(slot, randaoReveal, graffitiBytes, {
          feeRecipient,
          // can't do fee recipient checks as builder bid doesn't return feeRecipient as of now
          strictFeeRecipientCheck: false,
          commonBlockBodyPromise,
          parentBlock,
          parentStatesPromise,
        })
      : Promise.reject(new Error("Builder disabled"));

    const enginePromise = produceEngineBlockContents(slot, randaoReveal, graffitiBytes, {
      feeRecipient,
      strictFeeRecipientCheck,
      commonBlockBodyPromise,
      parentBlock,
      parentStatesPromise,
    }).then((engineBlock) => {
      // Once the engine returns a block, in the event of either:
      // - suspected builder censorship
      // - builder boost factor set to 0 or builder selection `executionalways`
      // we don't need to wait for builder block as engine block will always be selected
      if (
        engineBlock.shouldOverrideBuilder ||
        builderBoostFactor === BigInt(0) ||
        builderSelection === routes.validator.BuilderSelection.ExecutionAlways
      ) {
        controller.abort();
      }
      return engineBlock;
    });

    // Calculate cutoff time based on start of the slot
    const cutoffMs = Math.max(
      0,
      config.getSlotComponentDurationMs(fork, BLOCK_PRODUCTION_RACE_CUTOFF_BPS) - chain.clock.msFromSlot(slot)
    );
    const blockProductionTimeoutMs = config.getSlotDurationMs(fork);

    logger.verbose("Block production race (builder vs execution) starting", {
      ...loggerContext,
      cutoffMs,
      timeoutMs: blockProductionTimeoutMs,
    });

    const blockProductionRacePromise = resolveOrRacePromises([builderPromise, enginePromise], {
      resolveTimeoutMs: cutoffMs,
      raceTimeoutMs: blockProductionTimeoutMs,
      signal: controller.signal,
    });

    // Ensure builder and engine HTTP requests are sent before starting common block body production
    // by deferring the call to next event loop iteration once the state is available, allowing pending
    // I/O operations like HTTP requests to be processed first and sent out early in slot.
    parentStatesPromise.then(
      (parentStates) =>
        callInNextEventLoop(() => {
          logger.verbose("Producing common block body", loggerContext);
          const commonBlockBodyStartedAt = Date.now();

          chain
            .produceCommonBlockBody({slot, parentBlock, randaoReveal, graffiti: graffitiBytes, ...parentStates})
            .then((commonBlockBody) => {
              deferredCommonBlockBody.resolve(commonBlockBody);
              logger.verbose("Produced common block body", {
                ...loggerContext,
                durationMs: Date.now() - commonBlockBodyStartedAt,
              });
            })
            .catch(deferredCommonBlockBody.reject);
        }),
      // Both block sources fail on the state themselves and do not await the common block body
      () => {}
    );

    const [builder, engine] = await blockProductionRacePromise;

    if (builder.status === "pending" && engine.status === "pending") {
      throw Error("Builder and engine both failed to produce the block within timeout");
    }

    if (engine.status === "pending" && !isBuilderEnabled) {
      throw Error("Engine failed to produce the block within timeout");
    }

    if (engine.status === "rejected") {
      logger.warn(
        "Engine failed to produce the block",
        {
          ...loggerContext,
          durationMs: engine.durationMs,
        },
        engine.reason
      );
    } else if (engine.status === "pending") {
      logger.warn("Engine failed to produce the block within cutoff time", {
        ...loggerContext,
        cutoffMs,
      });
    }

    if (isBuilderEnabled) {
      if (builder.status === "rejected") {
        if (builder.reason instanceof NoBidReceived) {
          logger.info("Builder did not provide a bid", {
            ...loggerContext,
            durationMs: builder.durationMs,
          });
        } else {
          logger.warn(
            "Builder failed to produce the block",
            {
              ...loggerContext,
              durationMs: builder.durationMs,
            },
            builder.reason
          );
        }
      } else if (builder.status === "pending") {
        logger.warn("Builder failed to produce the block within cutoff time", {
          ...loggerContext,
          cutoffMs,
        });
      }
    }

    if (builder.status === "rejected" && engine.status === "rejected") {
      throw Error(`${isBuilderEnabled ? "Builder and engine both" : "Engine"} failed to produce the block`);
    }

    // handle shouldOverrideBuilder separately
    if (engine.status === "fulfilled" && engine.value.shouldOverrideBuilder && isBuilderEnabled) {
      logger.warn("Selected engine block: censorship suspected in builder blocks", {
        ...loggerContext,
        durationMs: engine.durationMs,
        shouldOverrideBuilder: engine.value.shouldOverrideBuilder,
        ...getBlockValueLogInfo(engine.value),
      });

      metrics?.blockProductionSelectionResults.inc({
        source: ProducedBlockSource.engine,
        reason: EngineBlockSelectionReason.BuilderCensorship,
      });

      return {...engine.value, executionPayloadBlinded: false, executionPayloadSource: ProducedBlockSource.engine};
    }

    if (builder.status === "fulfilled" && engine.status !== "fulfilled") {
      const reason =
        engine.status === "pending"
          ? BuilderBlockSelectionReason.EnginePending
          : BuilderBlockSelectionReason.EngineError;

      logger.info("Selected builder block: no engine block produced", {
        reason,
        ...loggerContext,
        durationMs: builder.durationMs,
        ...getBlockValueLogInfo(builder.value),
      });

      metrics?.blockProductionSelectionResults.inc({
        source: ProducedBlockSource.builder,
        reason,
      });

      return {...builder.value, executionPayloadBlinded: true, executionPayloadSource: ProducedBlockSource.builder};
    }

    if (engine.status === "fulfilled" && builder.status !== "fulfilled") {
      const reason =
        isBuilderEnabled === false
          ? EngineBlockSelectionReason.BuilderDisabled
          : builder.status === "pending"
            ? EngineBlockSelectionReason.BuilderPending
            : builder.reason instanceof NoBidReceived
              ? EngineBlockSelectionReason.BuilderNoBid
              : builder.reason instanceof TimeoutError
                ? EngineBlockSelectionReason.BuilderTimeout
                : EngineBlockSelectionReason.BuilderError;

      logger.info("Selected engine block: no builder block produced", {
        reason,
        ...loggerContext,
        durationMs: engine.durationMs,
        ...getBlockValueLogInfo(engine.value),
      });

      metrics?.blockProductionSelectionResults.inc({
        source: ProducedBlockSource.engine,
        reason,
      });

      return {...engine.value, executionPayloadBlinded: false, executionPayloadSource: ProducedBlockSource.engine};
    }

    if (engine.status === "fulfilled" && builder.status === "fulfilled") {
      const result = selectBlockProductionSource({
        builderExecutionPayloadValue: builder.value.executionPayloadValue,
        engineExecutionPayloadValue: engine.value.executionPayloadValue,
        builderBoostFactor,
        builderSelection,
      });
      const executionPayloadSource = result.source;

      metrics?.blockProductionSelectionResults.inc(result);

      logger.info(`Selected ${executionPayloadSource} block`, {
        reason: result.reason,
        ...loggerContext,
        engineDurationMs: engine.durationMs,
        ...getBlockValueLogInfo(engine.value, ProducedBlockSource.engine),
        builderDurationMs: builder.durationMs,
        ...getBlockValueLogInfo(builder.value, ProducedBlockSource.builder),
      });

      if (executionPayloadSource === ProducedBlockSource.engine) {
        return {
          ...engine.value,
          executionPayloadBlinded: false,
          executionPayloadSource,
        };
      }

      return {
        ...builder.value,
        executionPayloadBlinded: true,
        executionPayloadSource,
      };
    }

    throw Error("Unreachable error occurred during the builder and execution block production");
  }

  return {
    async produceBlockV3({slot, randaoReveal, graffiti, skipRandaoVerification, builderBoostFactor, ...opts}) {
      const forkName = config.getForkName(slot);
      if (isForkPostGloas(forkName)) {
        throw new ApiError(400, `produceBlockV3 not supported for post-gloas fork=${forkName}, use produceBlockV4`);
      }
      const {data, ...meta} = await produceEngineOrBuilderBlock(
        slot,
        randaoReveal,
        graffiti,
        skipRandaoVerification,
        builderBoostFactor,
        opts
      );

      const fork = ForkSeq[meta.version];
      if (opts.blindedLocal === true && fork >= ForkSeq.bellatrix && fork < ForkSeq.gloas) {
        if (meta.executionPayloadBlinded) {
          return {data, meta};
        }

        const {block} = data as BlockContents;
        const blindedBlock = beaconBlockToBlinded(config, block as BeaconBlock<ForkPostBellatrix & ForkPreGloas>);
        return {
          data: blindedBlock,
          meta: {...meta, executionPayloadBlinded: true},
        };
      }

      return {data, meta};
    },

    async produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      strictFeeRecipientCheck,
      includePayload,
      builderConfig,
    }) {
      const fork = config.getForkName(slot);

      if (!isForkPostGloas(fork)) {
        throw new ApiError(400, `produceBlockV4 not supported for pre-gloas fork=${fork}`);
      }

      const builderBoostFactor = builderConfig.builderBoostFactor;
      if (builderBoostFactor > MAX_BUILDER_BOOST_FACTOR) {
        throw new ApiError(400, `Invalid builderBoostFactor=${builderBoostFactor} > MAX_BUILDER_BOOST_FACTOR`);
      }

      notWhileSyncing(chain, sync.state);
      await waitForSlot(slot);

      const parentBlock = chain.getProposerHead(slot);
      const {blockRoot: parentBlockRootHex, slot: parentSlot} = parentBlock;
      const parentBlockRoot = fromHex(parentBlockRootHex);
      // An optimistic validator MUST NOT produce a block
      if (isOptimisticBlock(parentBlock)) {
        throw new NodeIsSyncing(
          `Parent block's execution payload not yet validated, executionPayloadBlockHash=${parentBlock.executionPayloadBlockHash}`
        );
      }
      notOnOutOfRangeData(parentBlockRoot);
      metrics?.blockProductionSlotDelta.set(slot - parentSlot);

      const graffitiBytes = toGraffitiBytes(
        getBlockGraffiti(graffiti, getLodestarClientVersion(opts), chain.executionEngine.clientVersion, {
          private: opts.private,
          graffitiAppend: chain.opts.graffitiAppend,
        })
      );

      const isBuildingOnFull = chain.forkChoice.shouldBuildOnFull(parentBlock, slot);
      const bidParentBlockHash = isBuildingOnFull ? parentBlock.executionPayloadBlockHash : parentBlock.parentBlockHash;
      // Post-gloas every proposal parent has an execution payload hash
      if (bidParentBlockHash === null) {
        throw new ApiError(500, `Unknown parent block hash for proposal parent ${parentBlockRootHex}`);
      }
      const circuitBreakerActive = chain.builderCircuitBreaker.isActive(slot, parentBlock);

      // Fire builder API bid requests while the local payload is built, one request per entry.
      // Any entry failure yields no bid and never fails block production.
      let builderApiBidsPromise: Promise<BuilderApiBid[]> = Promise.resolve([]);
      if (builderConfig.builders.length > 0 && !circuitBreakerActive) {
        try {
          const proposerIndex = chain.getHeadState().getBeaconProposer(slot);
          const proposerPubkey = chain.pubkeyCache.getOrThrow(proposerIndex).toBytes();
          builderApiBidsPromise = chain.builderApiClient.getExecutionPayloadBids(
            builderConfig.builders,
            slot,
            fromHex(bidParentBlockHash),
            parentBlockRoot,
            proposerPubkey
          );
        } catch (e) {
          logger.warn("Unable to request builder API bids", {slot}, e as Error);
        }
      }

      // A builder bid is expected if builders are configured or a p2p bid was already received.
      // Used by the censorship override which may run before the bid deadline
      const builderBidExpected =
        builderConfig.builders.length > 0 ||
        (!circuitBreakerActive &&
          chain.executionPayloadBidPool.getBestBid(slot, bidParentBlockHash, parentBlockRootHex) !== null);

      // Cutoff time into the slot, ensures a slow local payload build does not delay the proposal when a
      // builder bid block is available (and vice versa). Each timer waits for the time left until the cutoff
      const cutoffMs = config.getSlotComponentDurationMs(fork, BLOCK_PRODUCTION_RACE_CUTOFF_GLOAS_BPS);
      const msToCutoff = (): number => Math.max(0, cutoffMs - chain.clock.msFromSlot(slot));

      // Give p2p bids the same time to bid up as granted to builder API bid requests via the advertised
      // deadline, the pool is read once the deadline passed and the bid requests settled. A late request
      // does not wait past the race cutoff, a pooled bid is still the fastest fallback if the local block fails
      const bidDeadlinePromise = circuitBreakerActive
        ? Promise.resolve()
        : sleep(Math.min(chain.builderApiClient.bidDeadline, msToCutoff()));

      let parentExecutionRequestsPromise: Promise<gloas.ExecutionRequests> | null = null;
      const getParentExecutionRequests = (): Promise<gloas.ExecutionRequests> => {
        parentExecutionRequestsPromise ??= chain.getParentExecutionRequests(parentSlot, parentBlockRootHex);
        return parentExecutionRequestsPromise;
      };

      // Candidates are ranked by their boosted counted total payment, the p2p bid is governed
      // by the top-level factors and each builder API bid by its own entry. Ties prefer the
      // earliest received builder API bid, so the signed block can be routed back to its
      // builder directly.
      const bestBidPromise: Promise<BidCandidate | null> = (async () => {
        // Past the race cutoff a pooled p2p bid is used right away rather than waiting for pending
        // builder API requests, the local block is selected at the cutoff anyway if it is ready
        let [builderApiBids] = await Promise.all([
          Promise.race([builderApiBidsPromise, sleep(msToCutoff()).then(() => null)]),
          bidDeadlinePromise,
        ]);

        let p2pBid: PooledExecutionPayloadBid | null = circuitBreakerActive
          ? null
          : chain.executionPayloadBidPool.getBestBid(slot, bidParentBlockHash, parentBlockRootHex);
        // Discard p2p bids below the proposer's configured floor on the total payment.
        // A p2p bid's total is just its value since gossip validation enforces executionPayment=0.
        if (p2pBid !== null && BigInt(p2pBid.signedBid.message.value) < builderConfig.minBid) {
          logger.info("Best p2p bid below configured minimum", {
            slot,
            bidValue: prettyGweiToEth(p2pBid.signedBid.message.value),
            minBid: prettyGweiToEth(builderConfig.minBid),
          });
          p2pBid = null;
        }
        if (builderApiBids === null) {
          builderApiBids = p2pBid !== null ? [] : await builderApiBidsPromise;
        }

        const candidates = (
          await Promise.all(
            builderApiBids.map(async ({url, entry, signedBid, receivedMs}): Promise<BidCandidate | null> => {
              try {
                await validateBuilderApiExecutionPayloadBid(chain, signedBid, {
                  slot,
                  parentBlock,
                  parentBlockHash: bidParentBlockHash,
                  parentBlockRoot: parentBlockRootHex,
                  entry,
                  getParentExecutionRequests,
                });
                return {
                  signedBid,
                  totalGwei: getBuilderBidTotalGwei(signedBid.message, entry.maxExecutionPayment),
                  boostFactor: entry.builderBoostFactor,
                  url,
                  receivedMs,
                };
              } catch (e) {
                metrics?.builderApi.bidsDiscarded.inc();
                logger.warn("Ignoring invalid builder API bid", {slot, builder: toPrintableUrl(url)}, e as Error);
                return null;
              }
            })
          )
        ).filter((candidate): candidate is BidCandidate => candidate !== null);

        if (p2pBid !== null) {
          candidates.push({
            signedBid: p2pBid.signedBid,
            totalGwei: BigInt(p2pBid.signedBid.message.value),
            boostFactor: builderConfig.builderBoostFactor,
            receivedMs: p2pBid.receivedMs,
          });
        }

        if (candidates.length === 0) {
          return null;
        }

        const rankedCandidates = candidates.toSorted(compareBidCandidates);
        for (const [index, candidate] of rankedCandidates.entries()) {
          logger.debug("Builder bid candidate", {
            slot,
            rank: index + 1,
            source: candidate.url !== undefined ? toPrintableUrl(candidate.url) : "p2p",
            builder: candidate.signedBid.message.builderIndex,
            value: prettyGweiToEth(candidate.signedBid.message.value),
            executionPayment: prettyGweiToEth(candidate.signedBid.message.executionPayment),
            total: prettyGweiToEth(candidate.totalGwei),
            boost: candidate.boostFactor,
            boosted: prettyGweiToEth(getBoostedTotalScaled(candidate) / 100n),
            receivedMs: candidate.receivedMs,
          });
        }
        return rankedCandidates[0];
      })();

      metrics?.blockProductionRequests.inc({source: ProducedBlockSource.engine});

      const timed = <T>(source: ProducedBlockSource, fn: () => Promise<T>): Promise<T> => {
        const t = metrics?.blockProductionTime.startTimer();
        return fn().finally(() => t?.({source}));
      };

      // Fetch the production state once and apply the parent execution payload once here, so all
      // downstream consumers share a single state: the un-applied `parentState` (for `computeNewStateRoot`)
      // and the applied `parentStateWithPayload` (for attestation scoring and execution-payload prep).
      // Not awaited, the race below covers it and both blocks are produced from it
      const baseAttrsPromise = (async () => {
        const parentState = await chain.regen.getBlockSlotState(
          parentBlock,
          slot,
          {dontTransferCache: true},
          RegenCaller.produceBlock
        );
        // Fetch the parent's execution requests once here and thread them via blockAttributes: they are
        // used both to apply the parent payload below and as the block's `parentExecutionRequests` field
        // (so both are guaranteed consistent). Only needed when building on FULL; empty parent has none.
        const parentExecutionRequests =
          isBuildingOnFull && isStatePostGloas(parentState)
            ? await getParentExecutionRequests()
            : isForkPostGloas(fork)
              ? (sszTypesFor(fork).ExecutionRequests.defaultValue() as gloas.ExecutionRequests)
              : ssz.gloas.ExecutionRequests.defaultValue();
        // When building on EMPTY there is nothing to apply, so it stays the same view as parentState
        // (the availability bit for parentSlot stays false, which is correct).
        const parentStateWithPayload =
          isBuildingOnFull && isStatePostGloas(parentState)
            ? parentState.withParentPayloadApplied(parentExecutionRequests)
            : parentState;

        const commonBlockBodyPromise = chain.produceCommonBlockBody({
          slot,
          parentBlock,
          randaoReveal,
          graffiti: graffitiBytes,
          parentState,
          parentStateWithPayload,
        });

        return {
          slot,
          parentBlock,
          randaoReveal,
          graffiti: graffitiBytes,
          feeRecipient,
          strictFeeRecipientCheck,
          commonBlockBodyPromise,
          parentState,
          parentStateWithPayload,
          parentExecutionRequests,
        };
      })();

      // use abort controller to stop waiting for the bid block if the engine block will be selected
      const controller = new AbortController();

      const enginePromise: ReturnType<typeof chain.produceBlock> = timed(ProducedBlockSource.engine, async () =>
        chain.produceBlock(await baseAttrsPromise)
      ).then((engineBlock) => {
        // No need to wait for the bid block if the engine block will always be selected, either
        // due to suspected builder censorship, or because no builders are configured and the
        // boost factor of 0 always prefers the local block over p2p bids
        if (engineBlock.shouldOverrideBuilder || (builderConfig.builders.length === 0 && builderBoostFactor === 0n)) {
          controller.abort();
        }
        return engineBlock;
      });
      const bidBlockPromise: ReturnType<typeof chain.produceBlock> = bestBidPromise.then((candidate) => {
        if (candidate === null) {
          throw new NoBidReceived();
        }
        metrics?.blockProductionRequests.inc({source: ProducedBlockSource.builder});
        return timed(ProducedBlockSource.builder, async () =>
          chain.produceBlock({...(await baseAttrsPromise), builderBid: candidate.signedBid})
        );
      });

      const [engineResult, bidBlockResult] = await resolveOrRacePromises([enginePromise, bidBlockPromise], {
        resolveTimeoutMs: msToCutoff(),
        raceTimeoutMs: config.getSlotDurationMs(fork),
        signal: controller.signal,
      });

      let bestResult: typeof engineResult | null = null;
      let source: ProducedBlockSource = ProducedBlockSource.engine;

      // Resolved instantly whenever the bid branch produced a block
      const bestBid = bidBlockResult.status === "fulfilled" ? await bestBidPromise : null;

      const logCtx = {
        slot,
        parentSlot,
        parentBlockRoot: parentBlockRootHex,
        parentBlockHash: parentBlock.executionPayloadBlockHash,
        fork,
        builderBoostFactor,
        strictFeeRecipientCheck,
        circuitBreakerActive,
        builderEntries: builderConfig.builders.length,
        ...(bestBid !== null
          ? {
              bidSource: bestBid.url !== undefined ? toPrintableUrl(bestBid.url) : "p2p",
              bidValue: prettyGweiToEth(bestBid.signedBid.message.value),
              bidExecutionPayment: prettyGweiToEth(bestBid.signedBid.message.executionPayment),
              // The full bid total and the counted total used during bid selection
              bidTotal: prettyGweiToEth(
                BigInt(bestBid.signedBid.message.value) + bestBid.signedBid.message.executionPayment
              ),
              bidCountedTotal: prettyGweiToEth(bestBid.totalGwei),
              bidBoostFactor: bestBid.boostFactor,
              builderIndex: bestBid.signedBid.message.builderIndex,
              bidBlockHash: toRootHex(bestBid.signedBid.message.blockHash),
              bidReceivedMs: bestBid.receivedMs,
            }
          : {}),
      };

      if (circuitBreakerActive && engineResult.status === "fulfilled") {
        source = ProducedBlockSource.engine;
        bestResult = engineResult;
        metrics?.blockProductionSelectionResults.inc({
          source: ProducedBlockSource.engine,
          reason: EngineBlockSelectionReason.BuilderCircuitBreaker,
        });
        logger.info("Selected local block: builder circuit breaker is active", {
          reason: EngineBlockSelectionReason.BuilderCircuitBreaker,
          ...logCtx,
          durationMs: engineResult.durationMs,
          ...getBlockValueLogInfo(engineResult.value),
        });
      } else if (
        // handle shouldOverrideBuilder separately
        engineResult.status === "fulfilled" &&
        engineResult.value.shouldOverrideBuilder &&
        (builderBidExpected || bidBlockResult.status === "fulfilled")
      ) {
        source = ProducedBlockSource.engine;
        bestResult = engineResult;
        metrics?.blockProductionSelectionResults.inc({
          source: ProducedBlockSource.engine,
          reason: EngineBlockSelectionReason.BuilderCensorship,
        });
        logger.warn("Selected local block: censorship suspected in builder bid", {
          ...logCtx,
          durationMs: engineResult.durationMs,
          ...getBlockValueLogInfo(engineResult.value),
        });
      } else if (engineResult.status === "fulfilled" && bidBlockResult.status === "fulfilled") {
        const result = selectBlockProductionSourceByBoostFactor({
          builderBoostFactor: bestBid?.boostFactor ?? builderBoostFactor,
          engineExecutionPayloadValue: engineResult.value.executionPayloadValue,
          // The bid total payment is its value plus its counted executionPayment, in Gwei
          builderExecutionPayloadValue: (bestBid?.totalGwei ?? 0n) * GWEI_TO_WEI,
        });
        source = result.source;
        metrics?.blockProductionSelectionResults.inc(result);
        logger.info(`Selected ${source} block`, {
          reason: result.reason,
          ...logCtx,
          engineDurationMs: engineResult.durationMs,
          ...getBlockValueLogInfo(engineResult.value, ProducedBlockSource.engine),
          builderDurationMs: bidBlockResult.durationMs,
        });
        bestResult = source === ProducedBlockSource.builder ? bidBlockResult : engineResult;
      } else if (bidBlockResult.status === "fulfilled") {
        source = ProducedBlockSource.builder;
        bestResult = bidBlockResult;
        const reason =
          engineResult.status === "pending"
            ? BuilderBlockSelectionReason.EnginePending
            : BuilderBlockSelectionReason.EngineError;
        metrics?.blockProductionSelectionResults.inc({source: ProducedBlockSource.builder, reason});
        logger.info("Selected builder bid block: no local block produced", {
          reason,
          ...logCtx,
          durationMs: bidBlockResult.durationMs,
          ...getBlockValueLogInfo(bidBlockResult.value),
          error: engineResult.status === "rejected" ? (engineResult.reason as Error).message : undefined,
        });
      } else if (engineResult.status === "fulfilled") {
        source = ProducedBlockSource.engine;
        bestResult = engineResult;
        const reason =
          bidBlockResult.status === "rejected" && bidBlockResult.reason instanceof NoBidReceived
            ? EngineBlockSelectionReason.BuilderNoBid
            : bidBlockResult.status === "pending"
              ? EngineBlockSelectionReason.BuilderPending
              : EngineBlockSelectionReason.BuilderError;
        metrics?.blockProductionSelectionResults.inc({source: ProducedBlockSource.engine, reason});
        logger.info("Selected local block: no builder bid block produced", {
          reason,
          ...logCtx,
          durationMs: engineResult.durationMs,
          ...getBlockValueLogInfo(engineResult.value),
          error: bidBlockResult.status === "rejected" ? (bidBlockResult.reason as Error).message : undefined,
        });
      }

      if (bestResult === null || bestResult.status !== "fulfilled") {
        const engineReason = engineResult.status === "rejected" ? engineResult.reason : engineResult.status;
        const bidReason = bidBlockResult.status === "rejected" ? bidBlockResult.reason : bidBlockResult.status;
        logger.error(
          "Block production failed",
          {
            ...logCtx,
            engineReason: String(engineReason),
            bidReason: String(bidReason),
          },
          engineReason instanceof Error ? engineReason : undefined
        );
        throw Error(`Block production failed: engine=${String(engineReason)} builder=${String(bidReason)}`);
      }

      const {block, executionPayloadValue, consensusBlockValue} = bestResult.value;

      metrics?.blockProductionSuccess.inc({source});
      metrics?.blockProductionNumAggregated.observe({source}, block.body.attestations.length);
      metrics?.blockProductionConsensusBlockValue.observe({source}, Number(formatWeiToEth(consensusBlockValue)));
      metrics?.blockProductionExecutionPayloadValue.observe({source}, Number(formatWeiToEth(executionPayloadValue)));

      const blockRoot = toRootHex(config.getForkTypes(slot).BeaconBlock.hashTreeRoot(block));
      logger.verbose("Produced block", {
        ...logCtx,
        executionPayloadValue: prettyWeiToEth(executionPayloadValue),
        consensusBlockValue: prettyWeiToEth(consensusBlockValue),
        root: blockRoot,
      });
      if (chain.opts.persistProducedBlocks) {
        void chain.persistBlock(
          block,
          source === ProducedBlockSource.builder ? "produced_builder_block" : "produced_engine_block"
        );
      }

      // Include the payload for self-builds unless disabled (stateless flow)
      const isSelfBuild = source === ProducedBlockSource.engine;
      if (isSelfBuild && includePayload) {
        const produceResult = chain.blockProductionCache.get(blockRoot);
        if (
          produceResult === undefined ||
          !isForkPostGloas(produceResult.fork) ||
          produceResult.type !== BlockType.Full
        ) {
          throw Error(`Missing cached block production result for produced block slot=${slot} blockRoot=${blockRoot}`);
        }
        const {executionPayload, executionRequests, blobsBundle, parentBlockRoot} = produceResult as ProduceFullGloas;

        const blockContents: gloas.BlockContents = {
          block: block as gloas.BeaconBlock,
          executionPayloadEnvelope: {
            payload: executionPayload,
            executionRequests,
            builderIndex: BUILDER_INDEX_SELF_BUILD,
            beaconBlockRoot: fromHex(blockRoot),
            parentBeaconBlockRoot: parentBlockRoot,
          },
          kzgProofs: blobsBundle.proofs,
          blobs: blobsBundle.blobs,
        };

        if (chain.opts.persistProducedPayloadEnvelopes) {
          chain.persistExecutionPayloadEnvelope(blockContents.executionPayloadEnvelope);
        }

        return {
          data: blockContents,
          meta: {version: fork, consensusBlockValue, executionPayloadValue, executionPayloadIncluded: true},
        };
      }

      return {
        data: block as gloas.BeaconBlock,
        meta: {
          version: fork,
          consensusBlockValue,
          executionPayloadValue,
          executionPayloadIncluded: false,
          builderUrl: source === ProducedBlockSource.builder ? bestBid?.url : undefined,
        },
      };
    },

    async produceAttestationData({committeeIndex, slot}) {
      notWhileSyncing(chain, sync.state);

      await waitForSlot(slot); // Must never request for a future slot > currentSlot

      // This needs a state in the same epoch as `slot` such that state.currentJustifiedCheckpoint is correct.
      // Note: This may trigger an epoch transition if there skipped slots at the beginning of the epoch.
      const headState = chain.getHeadState();
      const headSlot = headState.slot;
      const attEpoch = computeEpochAtSlot(slot);
      const headBlockRootHex = chain.forkChoice.getHead().blockRoot;
      const headBlockRoot = fromHex(headBlockRootHex);
      const fork = config.getForkName(slot);

      const beaconBlockRoot =
        slot >= headSlot
          ? // When attesting to the head slot or later, always use the head of the chain.
            headBlockRoot
          : // Permit attesting to slots *prior* to the current head. This is desirable when
            // the VC and BN are out-of-sync due to time issues or overloading.
            headState.getBlockRootAtSlot(slot);

      let index: CommitteeIndex;
      if (isForkPostGloas(fork)) {
        const canonicalBlock = chain.forkChoice.getCanonicalBlockByRoot(beaconBlockRoot);
        if (!canonicalBlock) {
          // This should never happen
          throw Error(`Block not found in fork choice for slot=${slot}, root=${toRootHex(beaconBlockRoot)}`);
        }
        // After Gloas, attestation.data.index signals payload status in fork-choice:
        // - 0 = EMPTY / not present, 1 = FULL / present
        // - same-slot attestations must always use index = 0
        // Validator shouldn't vote on an optimistic head, post-gloas that is the variant voted for
        if (canonicalBlock.slot !== slot) {
          index = canonicalBlock.payloadStatus === PayloadStatus.FULL ? 1 : 0;
          if (isOptimisticBlock(canonicalBlock)) {
            throw new NodeIsSyncing(
              `Head block's execution payload not yet validated, executionPayloadBlockHash=${canonicalBlock.executionPayloadBlockHash}`
            );
          }
        } else {
          index = 0;
          // Same-slot votes support the PENDING variant, which does not depend on the block's own payload
          notOnOptimisticBlockRoot(beaconBlockRoot);
        }
      } else if (isForkPostElectra(fork)) {
        index = 0;
      } else {
        if (committeeIndex === undefined) {
          throw new ApiError(400, `Committee index must be provided for pre-electra fork=${fork}`);
        }
        index = committeeIndex;
      }

      const targetSlot = computeStartSlotAtEpoch(attEpoch);
      const targetRoot =
        targetSlot >= headSlot
          ? // If the state is earlier than the target slot then the target *must* be the head block root.
            headBlockRoot
          : headState.getBlockRootAtSlot(targetSlot);

      // Check the execution status as validator shouldn't vote on an optimistic head, post-gloas the
      // variant voted for is checked above. Check on target is sufficient for a valid source
      if (!isForkPostGloas(fork)) {
        notOnOptimisticBlockRoot(beaconBlockRoot);
      }
      notOnOptimisticBlockRoot(targetRoot);
      notOnOutOfRangeData(targetRoot);

      // To get the correct source we must get a state in the same epoch as the attestation's epoch.
      // An epoch transition may change state.currentJustifiedCheckpoint
      const attEpochState = await chain.getHeadStateAtEpoch(attEpoch, RegenCaller.produceAttestationData);

      // TODO confirm if the below is correct assertion
      // notOnOutOfRangeData(attEpochState.currentJustifiedCheckpoint.root);

      return {
        data: {
          slot,
          index,
          beaconBlockRoot,
          source: attEpochState.currentJustifiedCheckpoint,
          target: {epoch: attEpoch, root: targetRoot},
        },
      };
    },

    async producePayloadAttestationData({slot}) {
      const fork = config.getForkName(slot);
      if (!isForkPostGloas(fork)) {
        throw new ApiError(400, `producePayloadAttestationData is not supported before Gloas fork=${fork}`);
      }

      notWhileSyncing(chain, sync.state);
      await waitForSlot(slot);

      const block = chain.forkChoice.getCanonicalBlockAtSlot(slot);
      if (!block) {
        // No canonical block is seen at slot. Return 204 so vc can skip casting payload attestation.
        return {data: undefined, meta: {version: fork}, status: 204};
      }

      const payloadInput = chain.seenPayloadEnvelopeInputCache.get(block.blockRoot);
      // Spec: set payload_present only if the envelope was seen before get_payload_due_ms()
      // into the slot. Use the envelope's own arrival time (getPayloadEnvelopeSource), not
      // the input's creation time.
      const payloadDueSec = config.getPayloadDueMs(fork) / 1000;
      const payloadSeenSec =
        payloadInput?.hasPayloadEnvelope() === true
          ? chain.clock.secFromSlot(slot, payloadInput.getPayloadEnvelopeSource().seenTimestampSec)
          : null;
      const payloadPresent = payloadSeenSec !== null && payloadSeenSec < payloadDueSec;
      const blobDataAvailable = payloadInput?.hasAllData() === true;

      logger.debug("Produced payload attestation data", {
        slot,
        blockRoot: block.blockRoot,
        blockSlot: block.slot,
        payloadPresent,
        blobDataAvailable,
        hasPayloadInput: payloadInput !== undefined,
        payloadSeenSec,
        payloadDueSec,
      });

      return {
        data: {
          beaconBlockRoot: fromHex(block.blockRoot),
          slot,
          payloadPresent,
          blobDataAvailable,
        },
        meta: {version: fork},
      };
    },

    /**
     * GET `/eth/v1/validator/sync_committee_contribution`
     *
     * Requests that the beacon node produce a sync committee contribution.
     *
     * https://github.com/ethereum/beacon-APIs/pull/138
     *
     * @param slot The slot for which a sync committee contribution should be created.
     * @param subcommitteeIndex The subcommittee index for which to produce the contribution.
     * @param beaconBlockRoot The block root for which to produce the contribution.
     */
    async produceSyncCommitteeContribution({slot, subcommitteeIndex, beaconBlockRoot}) {
      // when a validator is configured with multiple beacon node urls, this beaconBlockRoot may come from another beacon node
      // and it hasn't been in our forkchoice since we haven't seen / processing that block
      // see https://github.com/ChainSafe/lodestar/issues/5063
      if (!chain.forkChoice.hasBlock(beaconBlockRoot)) {
        const rootHex = toRootHex(beaconBlockRoot);
        network.searchUnknownBlock({slot, root: rootHex}, BlockInputSource.api);
        // if result of this call is false, i.e. block hasn't seen after 1 slot then the below notOnOptimisticBlockRoot call will throw error
        await chain.waitForBlock(slot, rootHex);
      }

      // Check the execution status as validator shouldn't contribute on an optimistic head
      notOnOptimisticBlockRoot(beaconBlockRoot);
      notOnOutOfRangeData(beaconBlockRoot);

      const contribution = chain.syncCommitteeMessagePool.getContribution(subcommitteeIndex, slot, beaconBlockRoot);
      if (!contribution) {
        throw new ApiError(
          404,
          `No sync committee contribution for slot=${slot}, subnet=${subcommitteeIndex}, beaconBlockRoot=${toRootHex(beaconBlockRoot)}`
        );
      }

      metrics?.production.producedSyncContributionParticipants.observe(
        contribution.aggregationBits.getTrueBitIndexes().length
      );

      return {data: contribution};
    },

    async getProposerDuties({epoch}, _context, opts?: {v2?: boolean}) {
      notWhileSyncing(chain, sync.state);

      const currentEpoch = currentEpochWithDisparity();
      const nextEpoch = currentEpoch + 1;
      const startSlot = computeStartSlotAtEpoch(epoch);
      const prepareFork = config.getForkName(computeStartSlotAtEpoch(nextEpoch) - 1);
      const prepareNextSlotLookAheadMs =
        config.getSlotDurationMs(prepareFork) - config.getSlotComponentDurationMs(prepareFork, PREPARE_NEXT_SLOT_BPS);
      const toNextEpochMs = msToNextEpoch();
      const nearNextEpoch = toNextEpochMs < prepareNextSlotLookAheadMs;
      // Post-Fulu the proposer lookahead is deterministic and known a full epoch ahead, so
      // close to the boundary `currentEpoch + 2` is serveable from the upcoming-epoch
      // checkpoint state (its `nextProposers`). Pre-Fulu / mid-epoch: `currentEpoch + 1` max.
      const isPostFulu = isForkPostFulu(config.getForkName(startSlot));
      const maxFutureEpoch = isPostFulu && nearNextEpoch && opts?.v2 ? nextEpoch + 1 : nextEpoch;
      if (currentEpoch >= 0 && epoch > maxFutureEpoch) {
        throw new ApiError(
          400,
          `Requested epoch ${epoch} must not be more than ${maxFutureEpoch}, currentEpoch=${currentEpoch}, v2=${opts?.v2 ?? false}`
        );
      }

      const head = chain.forkChoice.getHead();
      let state: IBeaconStateView | undefined = undefined;
      // validators may request next epoch's duties when it's close to next epoch
      // this is to avoid missed block proposal due to 0 epoch look ahead.
      // Post-Fulu, `nextEpoch + 1` is served from the same upcoming-epoch (`nextEpoch`)
      // checkpoint state via its `nextProposers` (deterministic proposer lookahead).
      if (nearNextEpoch && (epoch === nextEpoch || (isPostFulu && epoch === nextEpoch + 1))) {
        // wait for maximum 1 slot for cp state which is the timeout of validator api
        const cpState = await waitForCheckpointState({
          rootHex: head.blockRoot,
          epoch: nextEpoch,
        });
        if (cpState) {
          state = cpState;
          metrics?.duties.requestNextEpochProposalDutiesHit.inc();
        } else {
          metrics?.duties.requestNextEpochProposalDutiesMiss.inc();
        }
      }

      if (!state) {
        if (epoch >= currentEpoch - 1) {
          // Cached beacon state stores proposers for previous, current and next epoch. The
          // requested epoch is within that range, we can use the head state at current epoch
          state = await chain.getHeadStateAtCurrentEpoch(RegenCaller.getDuties);
        } else {
          const res = await getStateResponseWithRegen(chain, sync, startSlot);

          state = res.state instanceof Uint8Array ? chain.getHeadState().loadOtherState(res.state) : res.state;

          if (state.epoch !== epoch) {
            throw Error(`Loaded state epoch ${state.epoch} does not match requested epoch ${epoch}`);
          }
        }
      }

      const stateEpoch = state.epoch;
      let indexes: ValidatorIndex[] = [];

      switch (epoch) {
        case stateEpoch:
          indexes = state.currentProposers;
          break;

        case stateEpoch + 1: {
          // make sure shuffling is calculated and ready for next call to calculate nextProposers
          const nextEpoch = state.epoch + 1;
          await chain.shufflingCache.get(nextEpoch, state.nextDecisionRoot);
          // Requesting duties for next epoch is allowed since they can be predicted with high probabilities.
          // @see `epochCtx.getBeaconProposersNextEpoch` JSDocs for rationale.
          indexes = state.nextProposers;
          break;
        }

        case stateEpoch - 1: {
          const indexesPrevEpoch = state.previousProposers;
          if (indexesPrevEpoch === null) {
            // Should not happen as previous proposer duties should be initialized for head state
            // and if we load state from `Uint8Array` it will always be the state of requested epoch
            throw Error(`Proposer duties for previous epoch ${epoch} not yet initialized`);
          }
          indexes = indexesPrevEpoch;
          break;
        }

        default:
          // Should never happen, epoch is checked to be in bounds above
          throw Error(`Proposer duties for epoch ${epoch} not supported, current epoch ${stateEpoch}`);
      }

      // NOTE: this is the fastest way of getting compressed pubkeys.
      //       See benchmark -> packages/lodestar/test/perf/api/impl/validator/attester.test.ts
      // After dropping the flat caches attached to the CachedBeaconState it's no longer available.
      // TODO: Add a flag to just send 0x00 as pubkeys since the Lodestar validator does not need them.
      const pubkeys = getPubkeysForIndices(state, indexes);

      const duties: routes.validator.ProposerDuty[] = [];
      for (let i = 0; i < SLOTS_PER_EPOCH; i++) {
        duties.push({slot: startSlot + i, validatorIndex: indexes[i], pubkey: pubkeys[i]});
      }

      // In v2 the dependent root is different after fulu due to deterministic proposer lookahead
      let dependentRoot = proposerShufflingDecisionRoot(
        opts?.v2 ? config.getForkName(startSlot) : ForkName.phase0,
        state,
        epoch
      );
      const logCtx = {
        epoch,
        stateSlot: state.slot,
        stateEpoch: state.epoch,
        v2: opts?.v2 ?? false,
      };
      if (dependentRoot === null) {
        // fallback to get_proposer_duties() v1, also in lodestar v1.43
        logger.verbose("Proposer duties decision root not in state, falling back to state epoch", logCtx);
        dependentRoot = proposerShufflingDecisionRoot(ForkName.phase0, state, state.epoch);
      }
      if (dependentRoot === null) {
        logger.verbose("Proposer duties decision root not in state, falling back to genesis block root", logCtx);
        dependentRoot = await getGenesisBlockRoot(state);
      }

      const dependentRootHex = toRootHex(dependentRoot);
      logger.verbose("Computed proposer duties decision root", {...logCtx, dependentRoot: dependentRootHex});

      return {
        data: duties,
        meta: {
          dependentRoot: dependentRootHex,
          executionOptimistic: isOptimisticBlock(head),
        },
      };
    },

    async getProposerDutiesV2(args, context) {
      return this.getProposerDuties(args, context, {v2: true});
    },

    async getAttesterDuties({epoch, indices}) {
      notWhileSyncing(chain, sync.state);

      if (indices.length === 0) {
        throw new ApiError(400, "No validator to get attester duties");
      }

      // May request for an epoch that's in the future
      await waitForNextClosestEpoch();

      // should not compare to headEpoch in order to handle skipped slots
      // Check if the epoch is in the future after waiting for requested slot
      // Before genesis the clock epoch is negative, treat it as GENESIS_EPOCH so the next epoch can be requested
      if (epoch > Math.max(chain.clock.currentEpoch, GENESIS_EPOCH) + 1) {
        throw new ApiError(400, "Cannot get duties for epoch more than one ahead");
      }

      const head = chain.forkChoice.getHead();
      const state = await chain.getHeadStateAtCurrentEpoch(RegenCaller.getDuties);

      // TODO: Determine what the current epoch would be if we fast-forward our system clock by
      // `MAXIMUM_GOSSIP_CLOCK_DISPARITY`.
      //
      // Most of the time, `tolerantCurrentEpoch` will be equal to `currentEpoch`. However, during
      // the first `MAXIMUM_GOSSIP_CLOCK_DISPARITY` duration of the epoch `tolerantCurrentEpoch`
      // will equal `currentEpoch + 1`

      // Check that all validatorIndex belong to the state before calling getCommitteeAssignments()
      const pubkeys = getPubkeysForIndices(state, indices);
      const decisionRoot = state.getShufflingDecisionRoot(epoch);
      const shuffling = await chain.shufflingCache.get(epoch, decisionRoot);
      if (!shuffling) {
        throw new ApiError(
          500,
          `No shuffling found to calculate committee assignments for epoch: ${epoch} and decisionRoot: ${decisionRoot}`
        );
      }
      const committeeAssignments = calculateCommitteeAssignments(shuffling, indices);
      // From pq aggregators do not select themselves: the state names each committee's
      const isPq = config.getForkName(computeStartSlotAtEpoch(epoch)) === ForkName.pq;
      const duties: routes.validator.AttesterDuty[] = [];
      for (let i = 0, len = indices.length; i < len; i++) {
        const validatorIndex = indices[i];
        const duty = committeeAssignments.get(validatorIndex) as routes.validator.AttesterDuty | undefined;
        if (duty) {
          // Mutate existing object instead of re-creating another new object with spread operator
          // Should be faster and require less memory
          duty.pubkey = pubkeys[i];
          const aggregatorPosition = isPq
            ? (state as IBeaconStateViewGloas)
                .getAggregationCommittee(duty.slot, duty.committeeIndex)
                .indexOf(validatorIndex)
            : -1;
          duty.isAggregator = aggregatorPosition !== -1;
          duty.aggregatorPosition = Math.max(aggregatorPosition, 0);
          duties.push(duty);
        }
      }

      const dependentRoot = fromHex(state.getShufflingDecisionRoot(epoch));

      return {
        data: duties,
        meta: {
          dependentRoot: toRootHex(dependentRoot),
          executionOptimistic: isOptimisticBlock(head),
        },
      };
    },

    async getPtcDuties({epoch, indices}) {
      notWhileSyncing(chain, sync.state);

      if (indices.length === 0) {
        throw new ApiError(400, "No validator to get PTC duties");
      }

      const startSlot = computeStartSlotAtEpoch(epoch);
      const fork = config.getForkName(startSlot);
      if (!isForkPostGloas(fork)) {
        throw new ApiError(400, `PTC duties are not supported before Gloas fork=${fork}`);
      }

      await waitForNextClosestEpoch();

      if (epoch > Math.max(chain.clock.currentEpoch, GENESIS_EPOCH) + 1) {
        throw new ApiError(400, "Cannot get PTC duties for epoch more than one ahead");
      }

      const head = chain.forkChoice.getHead();
      const state = await chain.getHeadStateAtCurrentEpoch(RegenCaller.getDuties);
      if (!isStatePostGloas(state)) {
        throw new ApiError(400, `PTC duties are not available before Gloas fork=${state.forkName}`);
      }

      const pubkeys = getPubkeysForIndices(state, indices);
      const ptcs = state.getEpochPTCs(epoch);
      const duties: routes.validator.PtcDuty[] = [];
      for (let i = 0, len = indices.length; i < len; i++) {
        const validatorIndex = indices[i];
        for (let j = 0; j < SLOTS_PER_EPOCH; j++) {
          if (ptcs[j].indexOf(validatorIndex) !== -1) {
            duties.push({pubkey: pubkeys[i], validatorIndex, slot: j + startSlot});
            break;
          }
        }
      }

      // The fork epoch PTC is computed at the fork from effective balances updated at the end of the
      // last pre-fork epoch, so its dependent root is one epoch later than for other epochs
      const dependentRootEpoch = epoch === config.GLOAS_FORK_EPOCH ? epoch + 1 : epoch;
      const dependentRoot = fromHex(state.getShufflingDecisionRoot(dependentRootEpoch));

      return {
        data: duties,
        meta: {
          dependentRoot: toRootHex(dependentRoot),
          executionOptimistic: isOptimisticBlock(head),
        },
      };
    },

    /**
     * `POST /eth/v1/validator/duties/sync/{epoch}`
     *
     * Requests the beacon node to provide a set of sync committee duties for a particular epoch.
     * - Although pubkey can be inferred from the index we return it to keep this call analogous with the one that
     *   fetches attester duties.
     * - `sync_committee_index` is the index of the validator in the sync committee. This can be used to infer the
     *   subnet to which the contribution should be broadcast. Note, there can be multiple per validator.
     *
     * https://github.com/ethereum/beacon-APIs/pull/134
     *
     * @param validatorIndices an array of the validator indices for which to obtain the duties.
     */
    async getSyncCommitteeDuties({epoch, indices}) {
      notWhileSyncing(chain, sync.state);

      if (indices.length === 0) {
        throw new ApiError(400, "No validator to get attester duties");
      }
      if (epoch < config.ALTAIR_FORK_EPOCH) {
        throw new ApiError(400, "Sync committee duties are not supported before Altair");
      }

      // May request for an epoch that's in the future
      await waitForNextClosestEpoch();

      // sync committee duties have a lookahead of 1 day. Assuming the validator only requests duties for upcoming
      // epochs, the head state will very likely have the duties available for the requested epoch.
      // Note: does not support requesting past duties
      const head = chain.forkChoice.getHead();
      const state = chain.getHeadState();
      if (!isStatePostAltair(state)) {
        throw new ApiError(400, "Sync committee duties are not available before Altair");
      }

      // Check that all validatorIndex belong to the state before calling getCommitteeAssignments()
      const pubkeys = getPubkeysForIndices(state, indices);
      // Ensures `epoch // EPOCHS_PER_SYNC_COMMITTEE_PERIOD <= current_epoch // EPOCHS_PER_SYNC_COMMITTEE_PERIOD + 1`
      const syncCommitteeCache = state.getIndexedSyncCommitteeAtEpoch(epoch);
      const validatorSyncCommitteeIndexMap = syncCommitteeCache.validatorIndexMap;

      const duties: routes.validator.SyncDuty[] = [];
      for (let i = 0, len = indices.length; i < len; i++) {
        const validatorIndex = indices[i];
        const validatorSyncCommitteeIndices = validatorSyncCommitteeIndexMap.get(validatorIndex);
        if (validatorSyncCommitteeIndices) {
          duties.push({
            pubkey: pubkeys[i],
            validatorIndex,
            validatorSyncCommitteeIndices,
          });
        }
      }

      return {
        data: duties,
        meta: {executionOptimistic: isOptimisticBlock(head)},
      };
    },

    async getAggregatedAttestationV2({attestationDataRoot, slot, committeeIndex}) {
      notWhileSyncing(chain, sync.state);

      await waitForSlot(slot); // Must never request for a future slot > currentSlot

      const dataRootHex = toRootHex(attestationDataRoot);

      // From pq, aggregating is proving the signatures of the committee's attestations
      if (config.getForkName(slot) === ForkName.pq) {
        const proven = await chain.pqAttestationPool.getAggregate(slot, dataRootHex, committeeIndex);
        if (!proven) {
          chain.pqTelemetry?.endCommitteeDuty(slot, committeeIndex, "no_inputs");
          throw new ApiError(
            404,
            `No attestation to aggregate for slot=${slot}, dataRoot=${dataRootHex}, committeeIndex=${committeeIndex}`
          );
        }
        const {aggregationBits, aggregate} = proven.aggregate;
        // The check gossip ignores an aggregate by
        if (
          chain.seenAggregatedAttestations.isKnown(
            proven.data.target.epoch,
            committeeIndex,
            dataRootHex,
            aggregationBits
          )
        ) {
          chain.pqTelemetry?.endCommitteeDuty(slot, committeeIndex, "suppressed");
          throw new AggregateAlreadySeen(
            `An aggregate seen includes every attester for slot=${slot}, dataRoot=${dataRootHex}, committeeIndex=${committeeIndex}`
          );
        }
        metrics?.production.producedAggregateParticipants.observe(aggregationBits.getTrueBitIndexes().length);
        const committeeBits = BitArray.fromSingleBit(MAX_COMMITTEES_PER_SLOT_PQ, committeeIndex);
        const data: pq.AggregatedAttestation = {
          aggregate: {aggregationBits, data: proven.data, committeeBits},
          proof: aggregate.proof,
        };
        return {data, meta: {version: ForkName.pq}};
      }

      const aggregate = chain.attestationPool.getAggregate(slot, dataRootHex, committeeIndex);

      if (!aggregate) {
        throw new ApiError(
          404,
          `No aggregated attestation for slot=${slot}, dataRoot=${dataRootHex}, committeeIndex=${committeeIndex}`
        );
      }

      metrics?.production.producedAggregateParticipants.observe(aggregate.aggregationBits.getTrueBitIndexes().length);

      return {
        data: aggregate,
        meta: {version: config.getForkName(slot)},
      };
    },

    async publishAggregateAndProofsV2({signedAggregateAndProofs}) {
      notWhileSyncing(chain, sync.state);

      const seenTimestampSec = Date.now() / 1000;
      const failures: FailureList = [];
      const fork = chain.config.getForkName(chain.clock.currentSlot);

      if (fork === ForkName.pq) {
        throw new ApiError(400, "From pq aggregates are published as signed headers via publishPqAggregates");
      }

      await Promise.all(
        signedAggregateAndProofs.map(async (signedAggregateAndProof, i) => {
          try {
            // TODO: Validate in batch
            const validateFn = () => validateApiAggregateAndProof(fork, chain, signedAggregateAndProof);
            const {slot, beaconBlockRoot} = signedAggregateAndProof.message.aggregate.data;
            // when a validator is configured with multiple beacon node urls, this attestation may come from another beacon node
            // and the block hasn't been in our forkchoice since we haven't seen / processing that block
            // see https://github.com/ChainSafe/lodestar/issues/5098
            const {indexedAttestation, committeeValidatorIndices, attDataRootHex} =
              await validateGossipFnRetryUnknownRoot(validateFn, network, chain, slot, beaconBlockRoot);

            const {message} = signedAggregateAndProof;
            const insertOutcome =
              "proof" in message
                ? addPqAggregate(
                    chain.config,
                    chain.pqAttestationPool,
                    message as unknown as pq.AggregateAndProof,
                    attDataRootHex,
                    indexedAttestation.attestingIndices
                  )
                : chain.aggregatedAttestationPool.add(
                    message.aggregate as Attestation<ForkBls>,
                    attDataRootHex,
                    indexedAttestation.attestingIndices.length,
                    committeeValidatorIndices
                  );
            metrics?.opPool.aggregatedAttestationPool.apiInsertOutcome.inc({insertOutcome});

            const sentPeers = await network.publishBeaconAggregateAndProof(signedAggregateAndProof);
            chain.validatorMonitor?.onPoolSubmitAggregatedAttestation(seenTimestampSec, indexedAttestation, sentPeers);
          } catch (e) {
            const logCtx = {
              slot: signedAggregateAndProof.message.aggregate.data.slot,
              index: signedAggregateAndProof.message.aggregate.data.index,
            };

            if (e instanceof AttestationError && e.type.code === AttestationErrorCode.AGGREGATOR_ALREADY_KNOWN) {
              logger.debug("Ignoring known signedAggregateAndProof", logCtx);
              return; // Ok to submit the same aggregate twice
            }

            failures.push({index: i, message: (e as Error).message});
            logger.verbose(`Error on publishAggregateAndProofs [${i}]`, logCtx, e as Error);
            if (e instanceof AttestationError && e.action === GossipAction.REJECT) {
              chain.persistInvalidSszValue(ssz.phase0.SignedAggregateAndProof, signedAggregateAndProof, "api_reject");
            }
          }
        })
      );

      if (failures.length > 0) {
        throw new IndexedError("Error processing aggregate and proofs", failures);
      }
    },

    async publishPqAggregates({signedPqAggregates}) {
      notWhileSyncing(chain, sync.state);

      const seenTimestampSec = Date.now() / 1000;
      const failures: FailureList = [];

      await Promise.all(
        signedPqAggregates.map(async (signedPqAggregate, i) => {
          const {message} = signedPqAggregate.signedAggregateHeader;
          try {
            const {indexedAttestation, attDataRootHex} = await validateApiPqAggregate(chain, signedPqAggregate);

            const insertOutcome = addPqAggregate(
              chain.config,
              chain.pqAttestationPool,
              {aggregatorIndex: message.aggregatorIndex, aggregate: message.aggregate, proof: signedPqAggregate.proof},
              attDataRootHex,
              indexedAttestation.attestingIndices
            );
            metrics?.opPool.aggregatedAttestationPool.apiInsertOutcome.inc({insertOutcome});

            await network.publishPqAggregate(signedPqAggregate);
            chain.validatorMonitor?.onPoolSubmitAggregatedAttestation(seenTimestampSec, indexedAttestation, 0);
          } catch (e) {
            const logCtx = {slot: message.aggregate.data.slot, index: message.aggregate.data.index};

            if (e instanceof AttestationError && e.type.code === AttestationErrorCode.AGGREGATOR_ALREADY_KNOWN) {
              logger.debug("Ignoring known pq aggregate", logCtx);
              return;
            }

            failures.push({index: i, message: (e as Error).message});
            logger.verbose(`Error on publishPqAggregates [${i}]`, logCtx, e as Error);
            if (e instanceof AttestationError && e.action === GossipAction.REJECT) {
              chain.persistInvalidSszValue(ssz.pq.SignedPqAggregate, signedPqAggregate, "api_reject");
            }
          }
        })
      );

      if (failures.length > 0) {
        throw new IndexedError("Error processing pq aggregates", failures);
      }
    },

    /**
     * POST `/eth/v1/validator/contribution_and_proofs`
     *
     * Publish multiple signed sync committee contribution and proofs
     *
     * https://github.com/ethereum/beacon-APIs/pull/137
     */
    async publishContributionAndProofs({contributionAndProofs}) {
      notWhileSyncing(chain, sync.state);

      const failures: FailureList = [];

      await Promise.all(
        contributionAndProofs.map(async (contributionAndProof, i) => {
          try {
            // TODO: Validate in batch
            const {syncCommitteeParticipantIndices} = await validateSyncCommitteeGossipContributionAndProof(
              chain,
              contributionAndProof,
              true // skip known participants check
            );
            const insertOutcome = chain.syncContributionAndProofPool.add(
              contributionAndProof.message,
              syncCommitteeParticipantIndices.length,
              true
            );
            metrics?.opPool.syncContributionAndProofPool.apiInsertOutcome.inc({insertOutcome});
            await network.publishContributionAndProof(contributionAndProof);
          } catch (e) {
            const logCtx = {
              slot: contributionAndProof.message.contribution.slot,
              subcommitteeIndex: contributionAndProof.message.contribution.subcommitteeIndex,
            };

            if (
              e instanceof SyncCommitteeError &&
              e.type.code === SyncCommitteeErrorCode.SYNC_COMMITTEE_AGGREGATOR_ALREADY_KNOWN
            ) {
              logger.debug("Ignoring known contributionAndProof", logCtx);
              return; // Ok to submit the same aggregate twice
            }

            failures.push({index: i, message: (e as Error).message});
            logger.verbose(`Error on publishContributionAndProofs [${i}]`, logCtx, e as Error);
            if (e instanceof SyncCommitteeError && e.action === GossipAction.REJECT) {
              chain.persistInvalidSszValue(ssz.altair.SignedContributionAndProof, contributionAndProof, "api_reject");
            }
          }
        })
      );

      if (failures.length > 0) {
        throw new IndexedError("Error processing contribution and proofs", failures);
      }
    },

    async prepareBeaconCommitteeSubnet({subscriptions}) {
      // The subscribing validators use this node for duties regardless of its sync state and
      // the subscription must not fail on the tracking, e.g. if the finalized state is unavailable
      try {
        await chain.updateAttachedValidators(
          chain.clock.currentEpoch,
          Array.from(new Set(subscriptions.map(({validatorIndex}) => validatorIndex)))
        );
      } catch (e) {
        logger.warn("Error tracking attached validators", {count: subscriptions.length}, e as Error);
      }

      notWhileSyncing(chain, sync.state);

      for (const {validatorIndex, slot, isAggregator, committeeIndex} of subscriptions) {
        if (isAggregator) chain.pqAggregationScheduler.addAggregator(slot, committeeIndex, validatorIndex);
      }

      await network.prepareBeaconCommitteeSubnets(
        subscriptions.map(({validatorIndex, slot, isAggregator, committeesAtSlot, committeeIndex}) => ({
          validatorIndex: validatorIndex,
          subnet: computeSubnetForCommitteesAtSlot(config, slot, committeesAtSlot, committeeIndex),
          slot: slot,
          isAggregator: isAggregator,
        }))
      );

      // TODO:
      // If the discovery mechanism isn't disabled, attempt to set up a peer discovery for the
      // required subnets.

      if (metrics) {
        for (const subscription of subscriptions) {
          chain.validatorMonitor?.registerLocalValidator(subscription.validatorIndex);
        }
      }
    },

    /**
     * POST `/eth/v1/validator/sync_committee_subscriptions`
     *
     * Subscribe to a number of sync committee subnets.
     * Sync committees are not present in phase0, but are required for Altair networks.
     * Subscribing to sync committee subnets is an action performed by VC to enable network participation in Altair networks,
     * and only required if the VC has an active validator in an active sync committee.
     *
     * https://github.com/ethereum/beacon-APIs/pull/136
     */
    async prepareSyncCommitteeSubnets({subscriptions}) {
      notWhileSyncing(chain, sync.state);

      // A `validatorIndex` can be in multiple subnets, so compute the CommitteeSubscription with double for loop
      const subs: CommitteeSubscription[] = [];
      for (const sub of subscriptions) {
        for (const committeeIndex of sub.syncCommitteeIndices) {
          const subnet = Math.floor(committeeIndex / SYNC_COMMITTEE_SUBNET_SIZE);
          subs.push({
            validatorIndex: sub.validatorIndex,
            subnet: subnet,
            // Subscribe until the end of `untilEpoch`: https://github.com/ethereum/beacon-APIs/pull/136#issuecomment-840315097
            slot: computeStartSlotAtEpoch(sub.untilEpoch + 1),
            isAggregator: true,
          });
        }
      }

      await network.prepareSyncCommitteeSubnets(subs);

      if (metrics) {
        for (const subscription of subscriptions) {
          chain.validatorMonitor?.registerLocalValidatorInSyncCommittee(
            subscription.validatorIndex,
            subscription.untilEpoch
          );
        }
      }
    },

    async prepareBeaconProposer({proposers}) {
      if (isForkPostGloas(config.getForkName(chain.clock.currentSlot))) {
        throw new ApiError(
          410,
          "prepareBeaconProposer is no longer supported from gloas, submit signed proposer preferences via POST /eth/v1/validator/proposer_preferences instead"
        );
      }

      await chain.updateBeaconProposerData(chain.clock.currentEpoch, proposers);
    },

    async submitBeaconCommitteeSelections() {
      throw new OnlySupportedByDVT();
    },

    async submitSyncCommitteeSelections() {
      throw new OnlySupportedByDVT();
    },

    async getLiveness({epoch, indices}) {
      if (indices.length === 0) {
        return {
          data: [],
        };
      }
      const currentEpoch = chain.clock.currentEpoch;
      if (epoch < currentEpoch - 1 || epoch > currentEpoch + 1) {
        throw new ApiError(
          400,
          `Request epoch ${epoch} is more than one epoch before or after the current epoch ${currentEpoch}`
        );
      }

      return {
        data: indices.map((index) => ({
          index,
          isLive: chain.validatorSeenAtEpoch(index, epoch),
        })),
      };
    },

    async registerValidator({registrations}) {
      if (isForkPostGloas(config.getForkName(chain.clock.currentSlot))) {
        throw new ApiError(
          410,
          "registerValidator is no longer supported from gloas, submit builder preferences via POST /eth/v1/validator/builder_preferences instead"
        );
      }

      if (!chain.executionBuilder) {
        throw Error("External builder not configured");
      }

      // should only send active or pending validator to builder
      // Spec: https://ethereum.github.io/builder-specs/#/Builder/registerValidator
      const headState = chain.getHeadState();
      const currentEpoch = chain.clock.currentEpoch;

      const filteredRegistrations = registrations.filter((registration) => {
        const {pubkey} = registration.message;
        const validatorIndex = chain.pubkeyCache.getIndex(pubkey);
        if (validatorIndex === null || validatorIndex >= headState.validatorCount) return false;

        const validator = headState.getValidator(validatorIndex);
        const status = getValidatorStatus(validator, headState.getBalance(validatorIndex), currentEpoch);
        return (
          status === "active_exiting" ||
          status === "active_ongoing" ||
          status === "active_slashed" ||
          status === "pending_initialized" ||
          status === "pending_queued"
        );
      });

      await chain.executionBuilder.registerValidator(currentEpoch, filteredRegistrations);

      logger.debug("Forwarded validator registrations to connected builder", {
        epoch: currentEpoch,
        count: filteredRegistrations.length,
      });
    },

    async submitProposerPreferences({signedProposerPreferences}) {
      const failures: FailureList = [];
      // Preferences submitted here are signed by validators using this node, gossiped ones are not
      const attachedValidatorIndices: ValidatorIndex[] = [];

      await Promise.all(
        signedProposerPreferences.map(async (signed, i) => {
          try {
            await validateGossipProposerPreferences(chain, signed);
            attachedValidatorIndices.push(signed.message.validatorIndex);

            chain.proposerPreferencesPool.add(signed);
            await network.publishProposerPreferences(signed);
            chain.emitter.emit(routes.events.EventType.proposerPreferences, {
              version: config.getForkName(signed.message.proposalSlot),
              data: signed,
            });
          } catch (e) {
            const logCtx = {
              slot: signed.message.proposalSlot,
              validatorIndex: signed.message.validatorIndex,
              dependentRoot: toRootHex(signed.message.dependentRoot),
            };

            if (e instanceof ProposerPreferencesError && e.type.code === ProposerPreferencesErrorCode.ALREADY_KNOWN) {
              attachedValidatorIndices.push(signed.message.validatorIndex);
              logger.debug("Ignoring known signed proposer preferences", logCtx);
              return;
            }

            failures.push({index: i, message: (e as Error).message});
            logger.verbose(`Error on submitProposerPreferences [${i}]`, logCtx, e as Error);
            if (e instanceof ProposerPreferencesError && e.action === GossipAction.REJECT) {
              chain.persistInvalidSszValue(
                getGloasMessageTypes(config, signed.message.proposalSlot).SignedProposerPreferences,
                signed,
                "api_reject"
              );
            }
          }
        })
      );

      if (attachedValidatorIndices.length > 0) {
        try {
          await chain.updateAttachedValidators(chain.clock.currentEpoch, attachedValidatorIndices);
        } catch (e) {
          logger.warn("Error tracking attached validators", {count: attachedValidatorIndices.length}, e as Error);
        }
      }

      if (failures.length > 0) {
        throw new IndexedError("Error processing signed proposer preferences", failures);
      }
    },

    async submitBuilderPreferences({builderPreferences}) {
      const failures: FailureList = [];

      await Promise.all(
        builderPreferences.map(async (entry, i) => {
          let builder = Buffer.from(entry.url).toString("utf8");
          try {
            const url = decodeBuilderUrl(entry.url);
            builder = toPrintableUrl(url);
            const proposerIndex = chain.getHeadState().getBeaconProposer(entry.auth.message.slot);
            const expectedProposerPubkey = chain.pubkeyCache.getOrThrow(proposerIndex).toBytes();
            if (!byteArrayEquals(entry.proposerPubkey, expectedProposerPubkey)) {
              throw new ApiError(
                400,
                `Invalid proposer pubkey for builder preferences slot=${entry.auth.message.slot}`
              );
            }
            await chain.builderApiClient.submitBuilderPreferences(url, entry.proposerPubkey, {
              preferences: {maxExecutionPayment: entry.maxExecutionPayment},
              auth: entry.auth,
            });
          } catch (e) {
            failures.push({index: i, message: `${builder}: ${(e as Error).message}`});
            logger.verbose(
              `Error on submitBuilderPreferences [${i}]`,
              {slot: entry.auth.message.slot, builder},
              e as Error
            );
          }
        })
      );

      if (failures.length > 0) {
        throw new IndexedError("Error submitting builder preferences", failures);
      }
    },

    async produceInclusionList({slot}) {
      notWhileSyncing(chain, sync.state);

      if (!isForkPostHeze(chain.config.getForkName(slot))) {
        throw new ApiError(400, `Producing inclusion list for pre-heze slot: ${slot}`);
      }

      await waitForSlot(slot); // Must never request for a future slot > currentSlot

      const timer = metrics?.getInclusionListV1RequestsDuration.startTimer();
      const transactions = await chain.executionEngine.getInclusionList();
      timer?.();
      metrics?.getInclusionListV1Requests.inc();

      return {data: transactions, meta: {version: chain.config.getForkName(slot)}};
    },

    async getInclusionListCommitteeDuties({epoch, indices}) {
      notWhileSyncing(chain, sync.state);

      if (indices.length === 0) {
        throw new ApiError(400, "No validator to get inclusion list committee duties");
      }

      if (!isForkPostHeze(chain.config.getForkName(computeStartSlotAtEpoch(epoch)))) {
        throw new ApiError(400, `Requesting pre-heze inclusion list committee duties epoch: ${epoch}`);
      }

      // May request for an epoch that's in the future
      await waitForNextClosestEpoch();

      if (epoch > chain.clock.currentEpoch + 1) {
        throw new ApiError(400, "Cannot get duties for epoch more than one ahead");
      }

      const head = chain.forkChoice.getHead();
      const state = await chain.getHeadStateAtCurrentEpoch(RegenCaller.getDuties);

      const pubkeys = getPubkeysForIndices(state, indices);
      const requestedIndices = new Set(indices);
      const epochStartSlot = computeStartSlotAtEpoch(epoch);
      const shuffling = state.getShufflingAtEpoch(epoch);

      // Validators set this as `dependent_root` on their inclusion lists
      const dependentRoot = fromHex(state.getShufflingDecisionRoot(epoch));

      // A validator can be on several slots' committees in an epoch; report the earliest, as for attester duties
      const dutySlotByValidator = new Map<ValidatorIndex, Slot>();
      for (let i = 0; i < SLOTS_PER_EPOCH; i++) {
        const slot = epochStartSlot + i;
        for (const validatorIndex of getInclusionListCommittee(shuffling, slot).validatorIndices) {
          if (requestedIndices.has(validatorIndex) && !dutySlotByValidator.has(validatorIndex)) {
            dutySlotByValidator.set(validatorIndex, slot);
          }
        }
      }

      const duties: routes.validator.InclusionListDuty[] = [];
      for (let i = 0; i < indices.length; i++) {
        const validatorIndex = indices[i];
        const slot = dutySlotByValidator.get(validatorIndex);
        if (slot !== undefined) {
          duties.push({pubkey: pubkeys[i], validatorIndex, slot, dependentRoot});
        }
      }

      return {
        data: duties,
        meta: {
          dependentRoot: toRootHex(dependentRoot),
          executionOptimistic: isOptimisticBlock(head),
        },
      };
    },

    async publishInclusionList({signedInclusionList}) {
      notWhileSyncing(chain, sync.state);

      const {slot} = signedInclusionList.message;
      if (!isForkPostHeze(chain.config.getForkName(slot))) {
        throw new ApiError(400, `Publishing pre-heze inclusion list slot: ${slot}`);
      }

      // Timeliness is judged on receipt, as for gossip, so a list submitted in time stays timely if validation is slow
      const secFromSlot = chain.clock.secFromSlot(slot, Date.now() / 1000);
      metrics?.inclusionListsReceived.inc({source: InclusionListSource.api});
      metrics?.inclusionListTransactionsReceived.inc(
        {source: InclusionListSource.api},
        signedInclusionList.message.transactions.length
      );

      const timer = metrics?.inclusionListsValidationTime.startTimer();
      let validationResult: InclusionListValidationResult;
      try {
        validationResult = await validateGossipInclusionList(chain, signedInclusionList);
      } finally {
        timer?.({source: InclusionListSource.api});
      }
      const {committeeIndices, totalBytes} = validationResult;
      metrics?.inclusionListsValid.inc({source: InclusionListSource.api});
      metrics?.inclusionListsValidSize.inc(totalBytes);

      const isTimely = secFromSlot * 1000 < chain.config.getInclusionListDueMs(chain.config.getForkName(slot));
      chain.inclusionListStore.process(signedInclusionList, committeeIndices, isTimely);

      chain.emitter.emit(routes.events.EventType.inclusionList, {
        version: chain.config.getForkName(slot),
        data: signedInclusionList,
      });

      await network.publishInclusionList(signedInclusionList);
      metrics?.inclusionListsPublished.inc();
    },

    async getExecutionPayloadEnvelope({slot, beaconBlockRoot}) {
      const fork = config.getForkName(slot);

      if (!isForkPostGloas(fork)) {
        throw new ApiError(400, `getExecutionPayloadEnvelope not supported for pre-gloas fork=${fork}`);
      }

      notWhileSyncing(chain, sync.state);
      await waitForSlot(slot);

      const blockRootHex = toRootHex(beaconBlockRoot);
      const produceResult = chain.blockProductionCache.get(blockRootHex);

      if (produceResult === undefined) {
        throw new ApiError(404, `No cached block production result found for block root ${blockRootHex}`);
      }
      if (!isForkPostGloas(produceResult.fork)) {
        throw Error(`Cached block production result is for pre-gloas fork=${produceResult.fork}`);
      }
      if (produceResult.type !== BlockType.Full) {
        throw Error("Cached block production result is not full block");
      }

      const {executionPayload, executionRequests, parentBlockRoot} = produceResult as ProduceFullGloas;

      if (executionPayload === undefined) {
        // Blocks committing to a builder bid are cached as full but without payload data
        throw new ApiError(404, `No local execution payload cached for block root ${blockRootHex}`);
      }

      if (executionPayload.slotNumber !== slot) {
        throw new ApiError(
          404,
          `Cached execution payload is for slot=${executionPayload.slotNumber}, requested slot=${slot}`
        );
      }

      const envelope: gloas.ExecutionPayloadEnvelope = {
        payload: executionPayload,
        executionRequests: executionRequests,
        builderIndex: BUILDER_INDEX_SELF_BUILD,
        beaconBlockRoot,
        parentBeaconBlockRoot: parentBlockRoot,
      };

      logger.info("Produced execution payload envelope", {
        slot,
        blockRoot: blockRootHex,
        transactions: executionPayload.transactions.length,
        blockHash: toRootHex(executionPayload.blockHash),
      });

      if (chain.opts.persistProducedPayloadEnvelopes) {
        chain.persistExecutionPayloadEnvelope(envelope);
      }

      return {
        data: envelope,
        meta: {
          version: fork,
        },
      };
    },
  };
}
