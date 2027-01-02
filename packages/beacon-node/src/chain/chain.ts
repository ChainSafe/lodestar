import path from "node:path";
import {PrivateKey} from "@libp2p/interface";
import {Type} from "@chainsafe/ssz";
import {routes} from "@lodestar/api";
import {BeaconConfig} from "@lodestar/config";
import {
  AncestorStatus,
  CheckpointWithHex,
  EpochDifference,
  ExecutionStatus,
  ForkChoice,
  ForkChoiceError,
  ForkChoiceErrorCode,
  ForkChoiceStateGetter,
  IForkChoice,
  PayloadStatus,
  ProtoBlock,
  UpdateHeadOpt,
  getFinalizedExecutionBlockHash,
  getSafeExecutionBlockHash,
} from "@lodestar/fork-choice";
import {LoggerNode} from "@lodestar/logger/node";
import {type PubkeyCache} from "@lodestar/native/pubkeys";
import {
  EFFECTIVE_BALANCE_INCREMENT,
  ForkAll,
  type ForkPostFulu,
  type ForkPostGloas,
  type ForkPreIzar,
  GENESIS_SLOT,
  SLOTS_PER_EPOCH,
  ZERO_HASH_HEX,
  isForkPostFulu,
  isForkPostGloas,
  isForkPostHeze,
} from "@lodestar/params";
import {
  EffectiveBalanceIncrements,
  EpochShuffling,
  IBeaconStateView,
  computeEndSlotAtEpoch,
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
  getBlobDataRetentionStartEpoch,
  getEffectiveBalancesFromStateBytes,
  isStatePostAltair,
  isStatePostElectra,
  isStatePostGloas,
  proposerShufflingDecisionRoot,
} from "@lodestar/state-transition";
import {
  BeaconBlock,
  BlindedBeaconBlock,
  BlindedBeaconBlockBody,
  DataColumnSidecar,
  Epoch,
  ExecutionPayloadEnvelope,
  ExecutionRequests,
  Root,
  RootHex,
  SignedBeaconBlock,
  SignedExecutionPayloadEnvelope,
  SignedExecutionPayloadHeaderEnvelope,
  Slot,
  Status,
  UintNum64,
  ValidatorIndex,
  Wei,
  deneb,
  isBlindedBeaconBlock,
  phase0,
  rewards,
  ssz,
  sszTypesFor,
} from "@lodestar/types";
import {
  Logger,
  fromHex,
  gweiToWei,
  isErrorAborted,
  pruneSetToMax,
  sleep,
  toRootHex,
  withTimeout,
} from "@lodestar/utils";
import {ProcessShutdownCallback} from "@lodestar/validator";
import {GENESIS_EPOCH, HALF_SLOT_BPS, ZERO_HASH} from "../constants/index.js";
import {IBeaconDb} from "../db/index.js";
import {decodeArchivedEnvelope} from "../db/repositories/index.js";
import {BuilderApiClient, BuilderApiClientOpts} from "../execution/builder/apiClient.js";
import {BuilderStatus} from "../execution/builder/http.js";
import {isTooDeepReorgError} from "../execution/engine/jsonRpcHttpClient.js";
import {IExecutionBuilder, IExecutionEngine} from "../execution/index.js";
import {Metrics} from "../metrics/index.js";
import {computeNodeIdFromPrivateKey} from "../network/subnets/interface.js";
import {BufferPool} from "../util/bufferPool.js";
import {Clock, ClockEvent, IClock} from "../util/clock.js";
import {CustodyConfig, getValidatorsCustodyRequirement} from "../util/dataColumns.js";
import {callInNextEventLoop} from "../util/eventLoop.js";
import {ReconstructMissPolicy, isRebuildMiss, reconstructExecutionPayloadEnvelopes} from "../util/execution.js";
import {ensureDir, writeIfNotExist} from "../util/file.js";
import {isOptimisticBlock} from "../util/forkChoice.js";
import {isQueueErrorAborted} from "../util/queue/index.js";
import {JobItemQueue} from "../util/queue/itemQueue.js";
import {SerializedCache} from "../util/serializedCache.js";
import {getSlotFromSignedBeaconBlockSerialized} from "../util/sszBytes.js";
import {ArchiveStore} from "./archiveStore/archiveStore.js";
import {CheckpointBalancesCache} from "./balancesCache.js";
import {BeaconProposerCache} from "./beaconProposerCache.js";
import {IBlockInput, isBlockInputColumns} from "./blocks/blockInput/index.js";
import {BlockProcessor, ImportBlockOpts} from "./blocks/index.js";
import {PayloadEnvelopeInputSource} from "./blocks/payloadEnvelopeInput/index.js";
import {PayloadEnvelopeProcessor} from "./blocks/payloadEnvelopeProcessor.js";
import {ImportPayloadOpts, ProcessBlocksResult} from "./blocks/types.js";
import {BLOB_AVAILABILITY_TIMEOUT} from "./blocks/verifyBlocksDataAvailability.js";
import {persistBlockInput} from "./blocks/writeBlockInputToDb.js";
import {persistPayloadEnvelopeInput} from "./blocks/writePayloadEnvelopeInputToDb.js";
import {BlsMultiThreadWorkerPool, BlsSingleThreadVerifier, IBlsVerifier} from "./bls/index.js";
import {BuilderCircuitBreaker} from "./builderCircuitBreaker.js";
import {ColumnReconstructionTracker, RECONSTRUCTED_COLUMNS_WAIT_BPS} from "./ColumnReconstructionTracker.js";
import {ChainEvent, ChainEventEmitter, ReorgEventData} from "./emitter.js";
import {ForkchoiceCaller, initializeForkChoice, initializeForkChoiceFromSnapshot} from "./forkChoice/index.js";
import {
  ForkChoiceRestoreResult,
  RestoredForkChoice,
  advanceRestoredForkChoice,
} from "./forkChoice/loadPersistedForkChoice.js";
import {ForkChoicePersister, PersistForkChoiceReason} from "./forkChoice/persistForkChoice.js";
import {ForkChoiceSnapshotStore} from "./forkChoice/snapshotStore.js";
import {ForkChoiceExecutionEngine} from "./forkChoiceExecutionEngine.js";
import {GetBlobsTracker} from "./GetBlobsTracker.js";
import {CommonBlockBody, FindHeadFnName, IBeaconChain, ProposerPreparationData, StateGetOpts} from "./interface.js";
import {LightClientServer} from "./lightClient/index.js";
import {
  AggregatedAttestationPool,
  AttestationPool,
  DeferredVoluntaryExitPool,
  ExecutionPayloadBidPool,
  OpPool,
  PayloadAttestationPool,
  ProposerPreferencesPool,
  SingleAttestationPool,
  SyncCommitteeMessagePool,
  SyncContributionAndProofPool,
} from "./opPools/index.js";
import {IChainOptions} from "./options.js";
import {PrepareNextSlotScheduler} from "./prepareNextSlot.js";
import {computeNewStateRoot} from "./produceBlock/computeNewStateRoot.js";
import {AssembledBlockType, BlockType, ProduceResult} from "./produceBlock/index.js";
import {BlockAttributes, produceBlockBody, produceCommonBlockBody} from "./produceBlock/produceBlockBody.js";
import {ProposerTracker} from "./proposerTracker.js";
import {QueuedStateRegenerator, RegenCaller, RegenError, RegenErrorCode} from "./regen/index.js";
import {ReprocessController} from "./reprocess.js";
import {
  PayloadEnvelopeInput,
  SeenAggregators,
  SeenAttesters,
  SeenBlockProposers,
  SeenContributionAndProof,
  SeenDataColumnSidecars,
  SeenExecutionPayloadBids,
  SeenPayloadAttesters,
  SeenPayloadEnvelopeInput,
  SeenSyncCommitteeMessages,
} from "./seenCache/index.js";
import {SeenAggregatedAttestations} from "./seenCache/seenAggregateAndProof.js";
import {SeenAttestationDatas} from "./seenCache/seenAttestationData.js";
import {SeenBlockAttesters} from "./seenCache/seenBlockAttesters.js";
import {SeenBlockInput} from "./seenCache/seenGossipBlockInput.js";
import {ShufflingCache, ShufflingPromiseCancelReason} from "./shufflingCache.js";
import {DbCPStateDatastore, datastoreKeyToCheckpoint, getLatestSafeDatastoreKey} from "./stateCache/datastore/db.js";
import {FileCPStateDatastore} from "./stateCache/datastore/file.js";
import {CPStateDatastore, DatastoreKey} from "./stateCache/datastore/types.js";
import {FIFOBlockStateCache} from "./stateCache/fifoBlockStateCache.js";
import {PersistentCheckpointStateCache} from "./stateCache/persistentCheckpointsCache.js";
import {CheckpointStateCache} from "./stateCache/types.js";
import {validateApiProposerSlashing} from "./validation/proposerSlashing.js";
import {ValidatorMonitor} from "./validatorMonitor.js";

/**
 * The maximum number of cached produced results to keep in memory.
 *
 * Arbitrary constant. Blobs and payloads should be consumed immediately in the same slot
 * they are produced. A value of 1 would probably be sufficient. However it's sensible to
 * allow some margin if the node overloads.
 */
const DEFAULT_MAX_CACHED_PRODUCED_RESULTS = 4;

/**
 * The maximum number of pending unfinalized block writes to the database before backpressure is applied.
 * Write queue entries hold references to block inputs, keeping them in memory even after cache eviction.
 * This is especially important for supernodes which store all 128 columns per block — each pending
 * write can hold significant memory. Keep moderate to avoid OOM during sync.
 */
const DEFAULT_MAX_PENDING_UNFINALIZED_BLOCK_WRITES = 16;

/**
 * Upper bound for flushing pending hot DB writes. Above BLOB_AVAILABILITY_TIMEOUT so a column write that is still
 * waiting for data can finish.
 */
const DRAIN_UNFINALIZED_WRITES_TIMEOUT_MS = BLOB_AVAILABILITY_TIMEOUT + 3_000;

/** Epochs without finality before fork choice is also persisted periodically, and how often */
const NON_FINALITY_PERSIST_MIN_EPOCHS = 2;
const NON_FINALITY_PERSIST_EVERY_EPOCHS = 4;

/**
 * The maximum number of pending unfinalized payload envelope writes to the database before backpressure is applied.
 * Payload envelope write queue entries hold references to payload inputs (including columns),
 * keeping them in memory. Keep moderate to avoid OOM during sync.
 */
const DEFAULT_MAX_PENDING_UNFINALIZED_PAYLOAD_ENVELOPE_WRITES = 16;

export class BeaconChain implements IBeaconChain {
  readonly genesisTime: UintNum64;
  readonly genesisValidatorsRoot: Root;
  readonly executionEngine: ForkChoiceExecutionEngine;
  readonly executionBuilder?: IExecutionBuilder;
  readonly builderCircuitBreaker: BuilderCircuitBreaker;
  readonly builderApiClient: BuilderApiClient;
  // Expose config for convenience in modularized functions
  readonly config: BeaconConfig;
  readonly custodyConfig: CustodyConfig;
  readonly logger: Logger;
  readonly metrics: Metrics | null;
  readonly validatorMonitor: ValidatorMonitor | null;
  readonly bufferPool: BufferPool;

  readonly anchorStateLatestBlockSlot: Slot;

  readonly bls: IBlsVerifier;
  readonly forkChoice: IForkChoice;
  readonly clock: IClock;
  readonly emitter: ChainEventEmitter;
  readonly regen: QueuedStateRegenerator;
  readonly lightClientServer?: LightClientServer;
  readonly reprocessController: ReprocessController;
  readonly archiveStore: ArchiveStore;
  readonly unfinalizedBlockWrites: JobItemQueue<[IBlockInput], void>;
  readonly unfinalizedPayloadEnvelopeWrites: JobItemQueue<[PayloadEnvelopeInput], void>;
  hotDbWritePoisoned = false;
  /** Head epoch of the last forkchoiceUpdated sent while catching up through range sync */
  private lastCatchUpFcuEpoch: Epoch | null = null;
  private readonly forkChoicePersister: ForkChoicePersister;
  private readonly isForkChoiceRestored: boolean;
  private isInitialized = false;
  /** Highest epoch the restored fork choice finalizes without new votes, null if it was not restored */
  private readonly restoredFinalizedEpoch: Epoch | null;
  private readonly restoredStateKeys: DatastoreKey[];
  private readonly finalizedEpochBeforeInit: Epoch;

  // Ops pool
  readonly attestationPool: AttestationPool;
  readonly aggregatedAttestationPool: AggregatedAttestationPool;
  readonly singleAttestationPool: SingleAttestationPool;
  readonly proposerTracker: ProposerTracker;
  /**
   * Head state epoch and decision root of its next epoch proposers when local proposals were last refreshed. The root
   * alone is not enough: a reorg onto a branch without blocks in a whole epoch keeps the root but moves the epoch
   */
  private localProposalsKey: string | null = null;
  readonly syncCommitteeMessagePool: SyncCommitteeMessagePool;
  readonly syncContributionAndProofPool;
  readonly executionPayloadBidPool: ExecutionPayloadBidPool;
  readonly payloadAttestationPool: PayloadAttestationPool;
  readonly proposerPreferencesPool = new ProposerPreferencesPool();
  readonly opPool: OpPool;
  readonly deferredVoluntaryExitPool: DeferredVoluntaryExitPool;

  // Gossip seen cache
  readonly seenAttesters = new SeenAttesters();
  readonly seenAggregators = new SeenAggregators();
  readonly seenPayloadAttesters = new SeenPayloadAttesters();
  readonly seenAggregatedAttestations: SeenAggregatedAttestations;
  readonly seenExecutionPayloadBids = new SeenExecutionPayloadBids();
  readonly seenBlockProposers = new SeenBlockProposers();
  readonly seenDataColumnSidecars = new SeenDataColumnSidecars();
  /** Proposer indexes with an in-flight proposer slashing production */
  private readonly producingProposerSlashing = new Set<ValidatorIndex>();
  readonly seenSyncCommitteeMessages = new SeenSyncCommitteeMessages();
  readonly seenContributionAndProof: SeenContributionAndProof;
  readonly seenAttestationDatas: SeenAttestationDatas;
  readonly seenBlockInputCache: SeenBlockInput;
  readonly seenPayloadEnvelopeInputCache: SeenPayloadEnvelopeInput;
  // Seen cache for liveness checks
  readonly seenBlockAttesters = new SeenBlockAttesters();

  // Global state caches
  readonly pubkeyCache: PubkeyCache;

  readonly beaconProposerCache: BeaconProposerCache;
  readonly checkpointBalancesCache: CheckpointBalancesCache;
  readonly shufflingCache: ShufflingCache;

  /**
   * Cache produced results (ExecutionPayload, DA Data) from the local execution so that we can send
   * and get signed/published blinded versions which beacon node can
   * assemble into full blocks before publishing to the network.
   */
  readonly blockProductionCache = new Map<RootHex, ProduceResult>();

  readonly blacklistedBlocks: Map<RootHex, Slot | null>;

  readonly serializedCache: SerializedCache;

  readonly getBlobsTracker: GetBlobsTracker;
  readonly columnReconstructionTracker: ColumnReconstructionTracker;

  readonly opts: IChainOptions;

  protected readonly blockProcessor: BlockProcessor;
  protected readonly payloadEnvelopeProcessor: PayloadEnvelopeProcessor;
  protected readonly db: IBeaconDb;
  private genesisStateRoot?: RootHex | null;
  // this is only available if nHistoricalStates is enabled
  private readonly cpStateDatastore?: CPStateDatastore;
  private abortController = new AbortController();
  private processShutdownCallback: ProcessShutdownCallback;
  private _earliestAvailableSlot: Slot;
  /** First slot from which data columns of the current custody groups are persisted */
  private custodyUpdateSlot: Slot;

  get earliestAvailableSlot(): Slot {
    return this._earliestAvailableSlot;
  }

  set earliestAvailableSlot(slot: Slot) {
    if (this._earliestAvailableSlot !== slot) {
      this._earliestAvailableSlot = slot;
      this.emitter.emit(ChainEvent.updateStatus);
    }
  }

  /**
   * What Status advertises as `earliest_available_slot`: the earliest slot from which the node holds the blocks
   * and the data columns of all its custody groups, or the earliest available block once it holds all custody
   * columns throughout the data column retention period
   */
  get earliestCustodiedSlot(): Slot {
    const retentionStartSlot = computeStartSlotAtEpoch(
      Math.max(getBlobDataRetentionStartEpoch(this.config, this.clock.currentEpoch), this.config.FULU_FORK_EPOCH)
    );
    return this.custodyUpdateSlot > retentionStartSlot
      ? Math.max(this._earliestAvailableSlot, this.custodyUpdateSlot)
      : this._earliestAvailableSlot;
  }

  constructor(
    opts: IChainOptions,
    {
      privateKey,
      config,
      pubkeyCache,
      db,
      dbName,
      dataDir,
      dataColumnDir,
      logger,
      processShutdownCallback,
      clock,
      metrics,
      validatorMonitor,
      anchorState,
      isAnchorStateFinalized,
      earliestAvailableSlot,
      custodyUpdateSlot,
      executionEngine,
      executionBuilder,
      builderApiClientOpts,
      restoredForkChoice,
    }: {
      privateKey: PrivateKey;
      config: BeaconConfig;
      pubkeyCache: PubkeyCache;
      db: IBeaconDb;
      dbName: string;
      dataDir: string;
      dataColumnDir?: string;
      logger: Logger;
      processShutdownCallback: ProcessShutdownCallback;
      /** Used for testing to supply fake clock */
      clock?: IClock;
      metrics: Metrics | null;
      validatorMonitor: ValidatorMonitor | null;
      anchorState: IBeaconStateView;
      isAnchorStateFinalized: boolean;
      earliestAvailableSlot: Slot;
      custodyUpdateSlot?: Slot;
      executionEngine: IExecutionEngine;
      executionBuilder?: IExecutionBuilder;
      builderApiClientOpts?: BuilderApiClientOpts;
      /** Fork choice persisted by the previous run, validated against the DB and the anchor state */
      restoredForkChoice?: RestoredForkChoice | null;
    }
  ) {
    this.opts = opts;
    this.config = config;
    this.db = db;
    this.logger = logger;
    this.processShutdownCallback = processShutdownCallback;
    this.metrics = metrics;
    this.validatorMonitor = validatorMonitor;
    this.genesisTime = anchorState.genesisTime;
    this.anchorStateLatestBlockSlot = anchorState.latestBlockHeader.slot;
    this.genesisValidatorsRoot = anchorState.genesisValidatorsRoot;
    this.executionBuilder = executionBuilder;
    const signal = this.abortController.signal;
    const emitter = new ChainEventEmitter();
    // by default, verify signatures on both main threads and worker threads
    const bls = opts.blsVerifyAllMainThread
      ? new BlsSingleThreadVerifier({metrics})
      : new BlsMultiThreadWorkerPool(opts, {logger, metrics});

    if (!clock) clock = new Clock({config, genesisTime: this.genesisTime, signal});

    this.blacklistedBlocks = new Map((opts.blacklistedBlocks ?? []).map((hex) => [hex, null]));
    this.attestationPool = new AttestationPool(config, clock, this.opts?.preaggregateSlotDistance, metrics);
    this.aggregatedAttestationPool = new AggregatedAttestationPool(this.config, metrics, logger);
    this.singleAttestationPool = new SingleAttestationPool(metrics);
    this.proposerTracker = new ProposerTracker(this.opts.singleAttestationIgnoreProposalDuty ?? false, metrics);
    this.syncCommitteeMessagePool = new SyncCommitteeMessagePool(config, clock, this.opts?.preaggregateSlotDistance);
    this.syncContributionAndProofPool = new SyncContributionAndProofPool(config, clock, metrics, logger);
    this.executionPayloadBidPool = new ExecutionPayloadBidPool();
    this.payloadAttestationPool = new PayloadAttestationPool(config, clock, metrics);
    this.opPool = new OpPool(config, opts.rejectAttesterSlashings);
    this.deferredVoluntaryExitPool = new DeferredVoluntaryExitPool(logger);

    this.seenAggregatedAttestations = new SeenAggregatedAttestations(metrics);
    this.seenContributionAndProof = new SeenContributionAndProof(metrics);
    this.seenAttestationDatas = new SeenAttestationDatas(metrics, this.opts?.attDataCacheSlotDistance);

    const nodeId = computeNodeIdFromPrivateKey(privateKey);
    const initialCustodyGroupCount = opts.initialCustodyGroupCount ?? config.CUSTODY_REQUIREMENT;
    this.metrics?.peerDas.custodyGroupCount.set(initialCustodyGroupCount);
    // TODO: backfill not implemented yet
    this.metrics?.peerDas.custodyGroupsBackfilled.set(0);
    this.custodyConfig = new CustodyConfig({
      nodeId,
      config,
      initialCustodyGroupCount,
    });

    this.beaconProposerCache = new BeaconProposerCache(opts);
    this.serializedCache = new SerializedCache();
    this.seenBlockInputCache = new SeenBlockInput({
      config,
      custodyConfig: this.custodyConfig,
      clock,
      chainEvents: emitter,
      signal,
      serializedCache: this.serializedCache,
      metrics,
      logger,
    });

    this._earliestAvailableSlot = earliestAvailableSlot;
    this.custodyUpdateSlot = custodyUpdateSlot ?? 0;

    this.shufflingCache = new ShufflingCache(metrics, logger, this.opts, [
      {
        shuffling: anchorState.getPreviousShuffling(),
        decisionRoot: anchorState.previousDecisionRoot,
      },
      {
        shuffling: anchorState.getCurrentShuffling(),
        decisionRoot: anchorState.currentDecisionRoot,
      },
      {
        shuffling: anchorState.getNextShuffling(),
        decisionRoot: anchorState.nextDecisionRoot,
      },
    ]);

    // Global cache of validators pubkey/index mapping
    this.pubkeyCache = pubkeyCache;

    const fileDataStore = opts.nHistoricalStatesFileDataStore ?? true;
    const blockStateCache = new FIFOBlockStateCache(this.opts, {metrics});
    this.bufferPool = new BufferPool(anchorState.serializedSize(), metrics);

    this.cpStateDatastore = fileDataStore ? new FileCPStateDatastore(dataDir) : new DbCPStateDatastore(this.db);
    const checkpointStateCache: CheckpointStateCache = new PersistentCheckpointStateCache(
      {
        config,
        metrics,
        logger,
        clock,
        blockStateCache,
        bufferPool: this.bufferPool,
        datastore: this.cpStateDatastore,
      },
      this.opts
    );

    const {checkpoint} = anchorState.computeAnchorCheckpoint();
    blockStateCache.add(anchorState);
    blockStateCache.setHeadState(anchorState);
    checkpointStateCache.add(checkpoint, anchorState);
    this.checkpointBalancesCache = new CheckpointBalancesCache(checkpointStateCache);

    const forkChoiceStateGetter: ForkChoiceStateGetter = ({stateRoot, checkpoint}) => {
      if (stateRoot) return blockStateCache.get(stateRoot);

      if (checkpoint) return checkpointStateCache.get({epoch: checkpoint.epoch, rootHex: checkpoint.rootHex});

      return null;
    };

    let restored = restoredForkChoice ?? null;
    let snapshotForkChoice: IForkChoice | null = null;
    if (restored) {
      try {
        snapshotForkChoice = initializeForkChoiceFromSnapshot(
          config,
          emitter,
          clock.currentSlot,
          restored,
          opts,
          this.justifiedBalancesGetter.bind(this),
          forkChoiceStateGetter,
          metrics,
          logger
        );
        metrics?.forkChoiceSnapshot.restoreResult.inc({result: ForkChoiceRestoreResult.restored});
      } catch (e) {
        metrics?.forkChoiceSnapshot.restoreResult.inc({result: ForkChoiceRestoreResult.chainInitFailed});
        logger.warn(
          "Ignoring persisted fork choice, starting from the anchor state",
          {finalizedEpoch: restored.snapshot.finalized.epoch, headRoot: restored.head.blockRoot},
          e as Error
        );
        const restoredStates = new Set([restored.headState, ...restored.checkpointStates.map(({state}) => state)]);
        restoredStates.delete(anchorState);
        for (const state of restoredStates) state.release();
        restored = null;
      }
    }

    if (restored) {
      const {checkpointStates, headState} = restored;
      for (const {checkpoint, state} of checkpointStates) {
        blockStateCache.add(state);
        checkpointStateCache.add(checkpoint, state);
      }
      blockStateCache.add(headState);
      blockStateCache.setHeadState(headState);
      this.shufflingCache.processState(headState);
      this.checkpointBalancesCache.processState(restored.head.blockRoot, headState);
    }

    const forkChoice =
      snapshotForkChoice ??
      initializeForkChoice(
        config,
        emitter,
        clock.currentSlot,
        anchorState,
        isAnchorStateFinalized,
        opts,
        this.justifiedBalancesGetter.bind(this),
        forkChoiceStateGetter,
        metrics,
        logger
      );
    this.isForkChoiceRestored = restored !== null;
    this.restoredFinalizedEpoch = restored?.snapshot.unrealizedFinalized.epoch ?? null;
    this.restoredStateKeys = restored?.persistedStateKeys ?? [];
    this.finalizedEpochBeforeInit = restored?.snapshot.finalized.epoch ?? forkChoice.getFinalizedCheckpoint().epoch;
    this.forkChoicePersister = new ForkChoicePersister({
      store: new ForkChoiceSnapshotStore(dataDir),
      genesisValidatorsRoot: anchorState.genesisValidatorsRoot,
      logger,
      metrics,
    });

    const regen = new QueuedStateRegenerator({
      config,
      forkChoice,
      blockStateCache,
      checkpointStateCache,
      seenBlockInputCache: this.seenBlockInputCache,
      serializedCache: this.serializedCache,
      shufflingCache: this.shufflingCache,
      db,
      metrics,
      validatorMonitor,
      logger,
      emitter,
      signal,
    });

    if (!opts.disableLightClientServer) {
      this.lightClientServer = new LightClientServer(opts, {config, clock, db, metrics, emitter, logger, signal});
    }

    this.reprocessController = new ReprocessController(this.metrics);

    this.blockProcessor = new BlockProcessor(this, metrics, opts, signal);
    this.payloadEnvelopeProcessor = new PayloadEnvelopeProcessor(this, metrics, signal);

    this.forkChoice = forkChoice;
    this.executionEngine = new ForkChoiceExecutionEngine(executionEngine, {
      forkChoice,
      recomputeHeadAfterELInvalidResponse: () => this.recomputeForkChoiceHead(ForkchoiceCaller.executionInvalid),
      logger,
      metrics,
    });
    // Intentionally send sampledColumns (min SAMPLES_PER_SLOT) rather than custodyColumns (min CUSTODY_REQUIREMENT)
    // so the EL blobpool fetches every column getBlobsV4 requests on a default non-validating node (8 vs 4)
    this.executionEngine.setCustodyColumns(this.custodyConfig.sampledColumns);

    this.builderApiClient = new BuilderApiClient(builderApiClientOpts ?? {}, config, clock, bls, metrics, logger);

    this.seenPayloadEnvelopeInputCache = new SeenPayloadEnvelopeInput({
      config,
      clock,
      forkChoice,
      chainEvents: emitter,
      signal,
      serializedCache: this.serializedCache,
      db,
      seenBlockInputCache: this.seenBlockInputCache,
      custodyConfig: this.custodyConfig,
      metrics,
      logger,
    });

    this.builderCircuitBreaker = new BuilderCircuitBreaker(
      {
        faultInspectionWindow: opts.faultInspectionWindow,
        allowedFaults: opts.allowedFaults,
        builderBanSlots: opts.builderBanSlots,
      },
      {
        config,
        clock,
        forkChoice,
        seenPayloadEnvelopeInputCache: this.seenPayloadEnvelopeInputCache,
        executionPayloadBidPool: this.executionPayloadBidPool,
        seenExecutionPayloadBids: this.seenExecutionPayloadBids,
        seenBlockProposers: this.seenBlockProposers,
        opPool: this.opPool,
        logger,
        metrics,
      }
    );

    // The payload envelope of the start block may still arrive, by gossip only once its input exists
    const startState = restored?.headState ?? anchorState;
    const startBlockRoot = restored?.head.blockRoot ?? toRootHex(checkpoint.root);
    const startBlockSlot = startState.latestBlockHeader.slot;
    const startBlockFork = config.getForkName(startBlockSlot);
    // A pre-Gloas block in a state upgraded to Gloas carried its own payload, no envelope follows it
    if (
      isStatePostGloas(startState) &&
      startBlockSlot > 0 &&
      isForkPostGloas(startBlockFork) &&
      !forkChoice.hasPayloadHexUnsafe(startBlockRoot)
    ) {
      this.seenPayloadEnvelopeInputCache.addFromBid({
        blockRootHex: startBlockRoot,
        slot: startBlockSlot,
        forkName: startBlockFork,
        proposerIndex: startState.latestBlockHeader.proposerIndex,
        bid: startState.latestExecutionPayloadBid,
        sampledColumns: this.custodyConfig.sampledColumns,
        custodyColumns: this.custodyConfig.custodyColumns,
        seenTimestampSec: Date.now() / 1000,
        source: PayloadEnvelopeInputSource.anchorState,
      });
    }

    this.clock = clock;
    this.regen = regen;
    this.bls = bls;
    this.emitter = emitter;

    this.getBlobsTracker = new GetBlobsTracker({
      logger,
      executionEngine: this.executionEngine,
      emitter,
      seenDataColumnSidecars: this.seenDataColumnSidecars,
      metrics,
      config,
    });
    this.columnReconstructionTracker = new ColumnReconstructionTracker({
      logger,
      emitter,
      seenDataColumnSidecars: this.seenDataColumnSidecars,
      metrics,
      config,
      signal,
    });

    this.archiveStore = new ArchiveStore(
      {db, chain: this, logger: logger as LoggerNode, metrics},
      {
        ...opts,
        dbName,
        dataColumnDir: dataColumnDir ?? path.join(dataDir, "data_columns"),
        anchorState: {finalizedCheckpoint: anchorState.finalizedCheckpoint},
      },
      signal
    );

    this.unfinalizedBlockWrites = new JobItemQueue(
      persistBlockInput.bind(this),
      {
        maxLength: DEFAULT_MAX_PENDING_UNFINALIZED_BLOCK_WRITES,
        signal,
      },
      metrics?.unfinalizedBlockWritesQueue
    );

    this.unfinalizedPayloadEnvelopeWrites = new JobItemQueue(
      persistPayloadEnvelopeInput.bind(this),
      {
        maxLength: DEFAULT_MAX_PENDING_UNFINALIZED_PAYLOAD_ENVELOPE_WRITES,
        signal,
      },
      metrics?.unfinalizedPayloadEnvelopeWritesQueue
    );

    if (metrics) {
      metrics.clockSlot.addCollect(() => this.onScrapeMetrics(metrics));
    }

    // always run PrepareNextSlotScheduler except for fork_choice spec tests
    if (!opts?.disablePrepareNextSlot) {
      new PrepareNextSlotScheduler(this, this.config, metrics, this.logger, signal);
    }
    clock.addListener(ClockEvent.slot, this.onClockSlot.bind(this));
    clock.addListener(ClockEvent.epoch, this.onClockEpoch.bind(this));

    // Event handlers. emitter is created internally and dropped on close(). Not need to .removeListener()
    emitter.addListener(ChainEvent.forkChoiceFinalized, this.onForkChoiceFinalized.bind(this));
    emitter.addListener(ChainEvent.forkChoiceJustified, this.onForkChoiceJustified.bind(this));
  }

  async init(): Promise<void> {
    await this.regen.init(this.restoredStateKeys);
    await this.archiveStore.init();
    const finalized = this.forkChoice.getFinalizedCheckpoint();
    if (finalized.epoch > this.finalizedEpochBeforeInit) {
      // Reached before the archive store listened
      this.emitter.emit(ChainEvent.forkChoiceFinalized, finalized);
    }
    await this.loadFromDisk();
    this.isInitialized = true;
    if (this.isForkChoiceRestored) {
      // Catch up with the skipped ticks, so that no block of those slots fails as a future block. Not into a new epoch,
      // which can move the head.
      const {currentSlot} = this.clock;
      if (computeEpochAtSlot(currentSlot) === computeEpochAtSlot(this.forkChoice.getTime())) {
        advanceRestoredForkChoice(this.forkChoice, currentSlot);
      }
      // Point the EL at the restored head right away instead of waiting for the next imported block. Last, since an
      // INVALID verdict can move the head to a block without a cached state, and loadFromDisk() and Network.init() need
      // the head state.
      this.notifyHeadToExecutionEngine(this.forkChoice.getHead());
    }
  }

  async close(): Promise<void> {
    this.builderApiClient.close();
    await this.archiveStore.close();
    await this.bls.close();

    // Writes still pending here were not drained by persistToDisk() in time
    this.unfinalizedBlockWrites.dropAllJobs();
    this.unfinalizedPayloadEnvelopeWrites.dropAllJobs();

    this.abortController.abort();
  }

  seenBlock(blockRoot: RootHex): boolean {
    return (
      this.seenBlockInputCache.hasBlock(blockRoot) ||
      this.seenBlockInputCache.isValidatingBlock(blockRoot) ||
      this.forkChoice.hasBlockHexUnsafe(blockRoot)
    );
  }

  seenPayloadEnvelope(blockRoot: RootHex): boolean {
    return this.seenPayloadEnvelopeInputCache.hasPayload(blockRoot) || this.forkChoice.hasPayloadHexUnsafe(blockRoot);
  }

  regenCanAcceptWork(): boolean {
    return this.regen.canAcceptWork();
  }

  blsThreadPoolCanAcceptWork(): boolean {
    return this.bls.canAcceptWork();
  }

  validatorSeenAtEpoch(index: ValidatorIndex, epoch: Epoch): boolean {
    // Caller must check that epoch is not older that current epoch - 1
    // else the caches for that epoch may already be pruned.

    return (
      // Dedicated cache for liveness checks, registers attesters seen through blocks.
      // Note: this check should be cheaper + overlap with counting participants of aggregates from gossip.
      this.seenBlockAttesters.isKnown(epoch, index) ||
      //
      // Re-use gossip caches. Populated on validation of gossip + API messages
      //   seenAttesters = single signer of unaggregated attestations
      this.seenAttesters.isKnown(epoch, index) ||
      //   seenAggregators = single aggregator index, not participants of the aggregate
      this.seenAggregators.isKnown(epoch, index) ||
      //   seenPayloadAttesters = single signer of payload attestation message
      this.seenPayloadAttesters.seenAtEpoch(epoch, index) ||
      //   seenBlockProposers = single block proposer
      this.seenBlockProposers.seenAtEpoch(epoch, index)
    );
  }

  /** Populate in-memory caches with persisted data. Call at least once on startup */
  async loadFromDisk(): Promise<void> {
    await this.opPool.fromPersisted(this.db, this.getHeadState(), this.bls, this.clock.currentSlot);
    await this.proposerPreferencesPool.fromPersisted(this.db, this.clock.currentSlot);
  }

  /** Persist in-memory data to the DB. Call at least once before stopping the process */
  async persistToDisk(): Promise<void> {
    if (!(await this.drainUnfinalizedWrites())) this.hotDbWritePoisoned = true;
    // The clock still ticks and can move finality, so archive the finalized state the snapshot refers to.
    // The next start anchors on it, sparing a replay from an older archived state.
    const finalized = await this.persistForkChoice(PersistForkChoiceReason.shutdown);
    await this.archiveStore.persistToDisk(finalized ?? undefined).catch((e) => {
      this.logger.warn("Error archiving the finalized state on shutdown", {epoch: finalized?.epoch}, e as Error);
    });
    await this.opPool.toPersisted(this.db);
    await this.proposerPreferencesPool.toPersisted(this.db);
  }

  /**
   * Send forkchoiceUpdated for the head. Catching up through range sync, an EL that already validated the head does
   * not need each intermediate head and may be further ahead, e.g. after a restart without a persisted fork choice.
   * Rewinding it on every block is wasted work or refused, so at most one is sent per head epoch until the head is
   * within an epoch of the clock, unless finality moved.
   */
  notifyHeadToExecutionEngine(
    head: ProtoBlock,
    {fromRangeSync = false, finalizedAdvanced = false}: {fromRangeSync?: boolean; finalizedAdvanced?: boolean} = {}
  ): void {
    // Pre BELLATRIX_EPOCH blocks have no payload and pre TTD payloads a zero hash, the EL errors on both
    const headBlockHash = head.executionPayloadBlockHash;
    if (this.opts.disableImportExecutionFcU || headBlockHash === null || headBlockHash === ZERO_HASH_HEX) return;

    const headEpoch = computeEpochAtSlot(head.slot);
    const isCatchingUp =
      fromRangeSync &&
      this.clock.currentSlot - head.slot > SLOTS_PER_EPOCH &&
      head.executionStatus === ExecutionStatus.Valid;
    if (isCatchingUp && !finalizedAdvanced && this.lastCatchUpFcuEpoch === headEpoch) return;
    this.lastCatchUpFcuEpoch = isCatchingUp ? headEpoch : null;

    const finalizedBlockHash = getFinalizedExecutionBlockHash(this.forkChoice);
    this.executionEngine
      .notifyForkchoiceUpdate(
        this.config.getForkName(head.slot),
        head.blockRoot,
        headBlockHash,
        getSafeExecutionBlockHash(this.forkChoice, this.logger),
        finalizedBlockHash
      )
      .catch((e) => {
        if (isTooDeepReorgError(e)) {
          // A policy refusal by the EL, the head is still valid
          this.logger.warn("Execution engine refused a deep reorg", {headBlockHash, finalizedBlockHash}, e);
        } else if (!isErrorAborted(e) && !isQueueErrorAborted(e)) {
          this.logger.error("Error pushing notifyForkchoiceUpdate()", {headBlockHash, finalizedBlockHash}, e);
        }
      });
  }

  async persistForkChoice(reason: PersistForkChoiceReason, skipIfBusy = false): Promise<CheckpointWithHex | null> {
    // The native fork choice has no snapshot support yet
    if (!(this.forkChoice instanceof ForkChoice)) return null;
    if (this.hotDbWritePoisoned) {
      this.metrics?.forkChoiceSnapshot.writeErrors.inc({reason});
      this.logger.warn("Not persisting fork choice, hot DB writes failed or did not finish in time", {reason});
      return null;
    }
    // A faulty node can extend a bad branch on its own but not finalize it. Without new votes that advance finality the
    // next start is from the finalized state, instead of restoring the same fault over and over.
    const finalizedEpoch = this.forkChoice.getFinalizedCheckpoint().epoch;
    if (this.restoredFinalizedEpoch !== null && finalizedEpoch <= this.restoredFinalizedEpoch) {
      this.logger.info(
        "Not persisting fork choice, a restart before new votes advance finality is from the finalized state",
        {
          reason,
          finalizedEpoch,
          restoredFinalizedEpoch: this.restoredFinalizedEpoch,
        }
      );
      return null;
    }
    const {executionStatus} = this.forkChoice.getHead();
    if (executionStatus !== ExecutionStatus.Valid && executionStatus !== ExecutionStatus.PreMerge) {
      this.logger.info("Not persisting fork choice, its head is not validated by the execution engine", {
        reason,
        executionStatus,
      });
      return null;
    }
    try {
      const finalized = await this.forkChoicePersister.persist(
        this.forkChoice,
        reason,
        async () => (await this.drainUnfinalizedWrites()) && !this.hotDbWritePoisoned,
        skipIfBusy
      );
      if (finalized === null) this.logger.debug("Skipped persisting fork choice", {reason, skipIfBusy});
      return finalized;
    } catch (e) {
      this.metrics?.forkChoiceSnapshot.writeErrors.inc({reason});
      this.logger.error("Error persisting fork choice", {reason}, e as Error);
      return null;
    }
  }

  async drainUnfinalizedWrites(): Promise<boolean> {
    try {
      await withTimeout(
        () => Promise.all([this.unfinalizedBlockWrites.drain(), this.unfinalizedPayloadEnvelopeWrites.drain()]),
        DRAIN_UNFINALIZED_WRITES_TIMEOUT_MS
      );
      return true;
    } catch (e) {
      this.logger.warn(
        "Timed out draining unfinalized hot DB writes",
        {
          pendingBlocks: this.unfinalizedBlockWrites.jobLen,
          pendingPayloadEnvelopes: this.unfinalizedPayloadEnvelopeWrites.jobLen,
        },
        e as Error
      );
      return false;
    }
  }

  getHeadState(): IBeaconStateView {
    // head state should always exist
    const head = this.forkChoice.getHead();
    const headState = this.regen.getClosestHeadState(head);
    if (!headState) {
      throw Error(`headState does not exist for head root=${head.blockRoot} slot=${head.slot}`);
    }
    return headState;
  }

  async getHeadStateAtCurrentEpoch(regenCaller: RegenCaller): Promise<IBeaconStateView> {
    return this.getHeadStateAtEpoch(this.clock.currentEpoch, regenCaller);
  }

  async getHeadStateAtEpoch(epoch: Epoch, regenCaller: RegenCaller): Promise<IBeaconStateView> {
    // using getHeadState() means we'll use checkpointStateCache if it's available
    const headState = this.getHeadState();
    // head state is in the same epoch, or we pulled up head state already from past epoch
    if (epoch <= computeEpochAtSlot(headState.slot)) {
      // should go to this most of the time
      return headState;
    }
    // only use regen queue if necessary, it'll cache in checkpointStateCache if regen gets through epoch transition
    const head = this.forkChoice.getHead();
    const startSlot = computeStartSlotAtEpoch(epoch);
    return this.regen.getBlockSlotState(head, startSlot, {dontTransferCache: true}, regenCaller);
  }

  async getStateBySlot(
    slot: Slot,
    opts?: StateGetOpts
  ): Promise<{state: IBeaconStateView; executionOptimistic: boolean; finalized: boolean} | null> {
    const finalizedBlock = this.forkChoice.getFinalizedBlock();

    if (slot < finalizedBlock.slot) {
      // request for finalized state not supported in this API
      // fall back to caller to look in db or getHistoricalStateBySlot
      return null;
    }

    if (opts?.allowRegen) {
      // Find closest canonical block to slot, then trigger regen
      const block = this.forkChoice.getCanonicalBlockClosestLteSlot(slot) ?? finalizedBlock;
      const state = await this.regen.getBlockSlotState(block, slot, {dontTransferCache: true}, RegenCaller.restApi);
      return {
        state,
        // The canonical variant can be FULL, a state reports the status of the payload its block builds on
        executionOptimistic: isOptimisticBlock(this.forkChoice.getBlockHexDefaultStatus(block.blockRoot) ?? block),
        finalized: slot === finalizedBlock.slot && finalizedBlock.slot !== GENESIS_SLOT,
      };
    }

    // Just check if state is already in the cache. If it's not dialed to the correct slot,
    // do not bother in advancing the state. restApiCanTriggerRegen == false means do no work
    const block = this.forkChoice.getCanonicalBlockAtSlot(slot);
    if (!block) {
      return null;
    }

    const state = this.regen.getStateSync(block.stateRoot);
    return (
      state && {
        state,
        executionOptimistic: isOptimisticBlock(this.forkChoice.getBlockHexDefaultStatus(block.blockRoot) ?? block),
        finalized: slot === finalizedBlock.slot && finalizedBlock.slot !== GENESIS_SLOT,
      }
    );
  }

  async getHistoricalStateBySlot(
    slot: number
  ): Promise<{state: Uint8Array; executionOptimistic: boolean; finalized: boolean} | null> {
    return this.archiveStore.getHistoricalStateBySlot(slot);
  }

  async getStateByStateRoot(
    stateRoot: RootHex,
    opts?: StateGetOpts
  ): Promise<{state: IBeaconStateView | Uint8Array; executionOptimistic: boolean; finalized: boolean} | null> {
    const finalizedBlock = this.forkChoice.getFinalizedBlock();
    const finalizedCheckpoint = this.forkChoice.getFinalizedCheckpoint();
    // Checkpoint state only equals the block post-state if the block is at the epoch start slot
    if (
      finalizedBlock.stateRoot === stateRoot &&
      finalizedBlock.slot === computeStartSlotAtEpoch(finalizedCheckpoint.epoch)
    ) {
      const state = this.regen.getCheckpointStateSync({
        epoch: finalizedCheckpoint.epoch,
        rootHex: finalizedCheckpoint.rootHex,
      });
      if (state) {
        return {
          state,
          executionOptimistic: isOptimisticBlock(finalizedBlock),
          finalized: finalizedCheckpoint.epoch !== GENESIS_EPOCH,
        };
      }
    }

    if (this.genesisStateRoot === undefined) {
      const genesisBlock = await this.db.blockArchive.get(GENESIS_SLOT);
      this.genesisStateRoot = genesisBlock ? toRootHex(genesisBlock.message.stateRoot) : null;
    }
    if (this.genesisStateRoot === stateRoot) {
      const state = await this.db.stateArchive.getBinary(GENESIS_SLOT);
      if (state) {
        return {state, executionOptimistic: false, finalized: finalizedCheckpoint.epoch !== GENESIS_EPOCH};
      }
    }

    if (opts?.allowRegen) {
      let state: IBeaconStateView | null = null;
      try {
        state = await this.regen.getState(stateRoot, RegenCaller.restApi);
      } catch (e) {
        // Regen only knows the states of blocks in fork choice, an older state may still be in the archive below
        if (!(e instanceof RegenError) || e.type.code !== RegenErrorCode.STATE_NOT_IN_FORKCHOICE) {
          throw e;
        }
      }
      if (state) {
        const block = this.forkChoice.getBlockDefaultStatus(
          ssz.phase0.BeaconBlockHeader.hashTreeRoot(state.latestBlockHeader)
        );
        const finalizedEpoch = this.forkChoice.getFinalizedCheckpoint().epoch;
        return {
          state,
          executionOptimistic: block != null && isOptimisticBlock(block),
          finalized: state.epoch <= finalizedEpoch && finalizedEpoch !== GENESIS_EPOCH,
        };
      }
    }

    // TODO: This can only fulfill requests for a very narrow set of roots.
    // - very recent states that happen to be in the cache
    // - 1 every 100s of states that are persisted in the archive state

    // TODO: This is very inneficient for debug requests of serialized content, since it deserializes to serialize again
    const cachedStateCtx = this.regen.getStateSync(stateRoot);
    if (cachedStateCtx) {
      const block = this.forkChoice.getBlockDefaultStatus(
        ssz.phase0.BeaconBlockHeader.hashTreeRoot(cachedStateCtx.latestBlockHeader)
      );
      const finalizedEpoch = this.forkChoice.getFinalizedCheckpoint().epoch;
      return {
        state: cachedStateCtx,
        executionOptimistic: block != null && isOptimisticBlock(block),
        finalized: cachedStateCtx.epoch <= finalizedEpoch && finalizedEpoch !== GENESIS_EPOCH,
      };
    }

    // this is mostly useful for a node with `--chain.archiveStateEpochFrequency 1`
    const data = await this.db.stateArchive.getBinaryByRoot(fromHex(stateRoot));
    return data && {state: data, executionOptimistic: false, finalized: true};
  }

  async getPersistedCheckpointState(checkpoint?: phase0.Checkpoint): Promise<Uint8Array | null> {
    if (!this.cpStateDatastore) {
      throw new Error("n-historical-state flag is not enabled");
    }

    // Through regen, which checks a state kept from the last run against its state root
    const readVerified = async (key: DatastoreKey): Promise<Uint8Array | null> => {
      const {epoch, root} = datastoreKeyToCheckpoint(key);
      const stateOrBytes = await this.regen.getCheckpointStateOrBytes({epoch, rootHex: toRootHex(root)});
      return stateOrBytes === null || stateOrBytes instanceof Uint8Array ? stateOrBytes : stateOrBytes.serialize();
    };
    const persistedKeys = await this.cpStateDatastore.readKeys();

    if (checkpoint == null) {
      // return the last safe checkpoint state by default
      return getLatestSafeDatastoreKey(persistedKeys, readVerified);
    }

    // TODO GLOAS: Need to revisit the design of this api. Currently we just retrieve FULL state of the checkpoint for backwards compatibility.
    // because pre-gloas we always store FULL checkpoint state.
    const persistedKey = persistedKeys.find((key) =>
      ssz.phase0.Checkpoint.equals(datastoreKeyToCheckpoint(key), checkpoint)
    );
    return persistedKey ? readVerified(persistedKey) : null;
  }

  getStateByCheckpoint(
    checkpoint: CheckpointWithHex
  ): {state: IBeaconStateView; executionOptimistic: boolean; finalized: boolean} | null {
    // finalized or justified checkpoint states maynot be available with PersistentCheckpointStateCache, use getCheckpointStateOrBytes() api to get Uint8Array
    const checkpointHex = {epoch: checkpoint.epoch, rootHex: checkpoint.rootHex};
    const cachedStateCtx = this.regen.getCheckpointStateSync(checkpointHex);
    if (cachedStateCtx) {
      const block = this.forkChoice.getBlockDefaultStatus(
        ssz.phase0.BeaconBlockHeader.hashTreeRoot(cachedStateCtx.latestBlockHeader)
      );
      const finalizedEpoch = this.forkChoice.getFinalizedCheckpoint().epoch;
      return {
        state: cachedStateCtx,
        executionOptimistic: block != null && isOptimisticBlock(block),
        finalized: cachedStateCtx.epoch <= finalizedEpoch && finalizedEpoch !== GENESIS_EPOCH,
      };
    }

    return null;
  }

  async getStateOrBytesByCheckpoint(
    checkpoint: CheckpointWithHex
  ): Promise<{state: IBeaconStateView | Uint8Array; executionOptimistic: boolean; finalized: boolean} | null> {
    const checkpointHex = {epoch: checkpoint.epoch, rootHex: checkpoint.rootHex};
    const cachedStateCtx = await this.regen.getCheckpointStateOrBytes(checkpointHex);
    if (cachedStateCtx) {
      const block = this.forkChoice.getBlockDefaultStatus(checkpoint.root);
      const finalizedEpoch = this.forkChoice.getFinalizedCheckpoint().epoch;
      return {
        state: cachedStateCtx,
        executionOptimistic: block != null && isOptimisticBlock(block),
        finalized: checkpoint.epoch <= finalizedEpoch && finalizedEpoch !== GENESIS_EPOCH,
      };
    }

    return null;
  }

  async getCanonicalBlockAtSlot(
    slot: Slot
  ): Promise<{block: SignedBeaconBlock<ForkAll>; executionOptimistic: boolean; finalized: boolean} | null> {
    const finalizedBlock = this.forkChoice.getFinalizedBlock();
    if (slot > finalizedBlock.slot) {
      // Unfinalized slot, attempt to find in fork-choice
      const canonicalBlock = this.forkChoice.getCanonicalBlockAtSlot(slot);
      // The canonical variant can be FULL, a block reports the status of the payload it builds on
      const block = canonicalBlock && this.forkChoice.getBlockHexDefaultStatus(canonicalBlock.blockRoot);
      if (block) {
        // Block found in fork-choice.
        // It may be in the block input cache, awaiting full DA reconstruction, check there first
        // Otherwise (most likely), check the hot db
        const blockInput = this.seenBlockInputCache.get(block.blockRoot);
        if (blockInput?.hasBlock()) {
          return {block: blockInput.getBlock(), executionOptimistic: isOptimisticBlock(block), finalized: false};
        }
        const data = await this.db.block.get(fromHex(block.blockRoot));
        if (data) {
          return {block: data, executionOptimistic: isOptimisticBlock(block), finalized: false};
        }
      }
      // A non-finalized slot expected to be found in the hot db, could be archived during
      // this function runtime, so if not found in the hot db, fallback to the cold db
      // TODO: Add a lock to the archiver to have determinstic behaviour on where are blocks
    }

    const data = await this.db.blockArchive.get(slot);
    return data && {block: data, executionOptimistic: false, finalized: true};
  }

  async getBlockByRoot(
    root: string
  ): Promise<{block: SignedBeaconBlock<ForkAll>; executionOptimistic: boolean; finalized: boolean} | null> {
    const block = this.forkChoice.getBlockHexDefaultStatus(root);
    if (block) {
      // The finalized block stays in fork-choice and the hot db until the archiver has migrated it
      const finalized = block.slot <= this.forkChoice.getFinalizedBlock().slot;
      // Block found in fork-choice.
      // It may be in the block input cache, awaiting full DA reconstruction, check there first
      // Otherwise (most likely), check the hot db
      const blockInput = this.seenBlockInputCache.get(block.blockRoot);
      if (blockInput?.hasBlock()) {
        return {block: blockInput.getBlock(), executionOptimistic: isOptimisticBlock(block), finalized};
      }
      const data = await this.db.block.get(fromHex(root));
      if (data) {
        return {block: data, executionOptimistic: isOptimisticBlock(block), finalized};
      }
      // If block is not found in hot db, try cold db since there could be an archive cycle happening
      // TODO: Add a lock to the archiver to have deterministic behavior on where are blocks
    }

    const data = await this.db.blockArchive.getByRoot(fromHex(root));
    return data && {block: data, executionOptimistic: false, finalized: true};
  }

  async getSerializedBlockByRoot(
    root: string
  ): Promise<{block: Uint8Array; executionOptimistic: boolean; finalized: boolean; slot: Slot} | null> {
    const block = this.forkChoice.getBlockHexDefaultStatus(root);
    if (block) {
      // The finalized block stays in fork-choice and the hot db until the archiver has migrated it
      const finalized = block.slot <= this.forkChoice.getFinalizedBlock().slot;
      // Block found in fork-choice.
      // It may be in the block input cache, awaiting full DA reconstruction, check there first
      // Otherwise (most likely), check the hot db
      const blockInput = this.seenBlockInputCache.get(block.blockRoot);
      if (blockInput?.hasBlock()) {
        const signedBlock = blockInput.getBlock();
        const serialized = this.serializedCache.get(signedBlock);
        if (serialized) {
          return {
            block: serialized,
            executionOptimistic: isOptimisticBlock(block),
            finalized,
            slot: blockInput.slot,
          };
        }
        return {
          block: sszTypesFor(blockInput.forkName).SignedBeaconBlock.serialize(signedBlock),
          executionOptimistic: isOptimisticBlock(block),
          finalized,
          slot: blockInput.slot,
        };
      }
      const data = await this.db.block.getBinary(fromHex(root));
      if (data) {
        const slot = getSlotFromSignedBeaconBlockSerialized(data);
        if (slot === null) throw new Error(`Invalid block data stored in DB for root: ${root}`);
        return {block: data, executionOptimistic: isOptimisticBlock(block), finalized, slot};
      }
      // If block is not found in hot db, try cold db since there could be an archive cycle happening
      // TODO: Add a lock to the archiver to have deterministic behavior on where are blocks
    }

    const data = await this.db.blockArchive.getBinaryEntryByRoot(fromHex(root));
    return data && {block: data.value, executionOptimistic: false, finalized: true, slot: data.key};
  }

  async getBlobSidecars(blockSlot: Slot, blockRootHex: string): Promise<deneb.BlobSidecars | null> {
    const unfinalizedBlobSidecars = (await this.db.blobSidecars.get(fromHex(blockRootHex)))?.blobSidecars ?? null;
    if (unfinalizedBlobSidecars) {
      return unfinalizedBlobSidecars;
    }
    return (await this.db.blobSidecarsArchive.get(blockSlot))?.blobSidecars ?? null;
  }

  async getSerializedExecutionPayloadEnvelope(blockSlot: Slot, blockRootHex: string): Promise<Uint8Array | null> {
    const [bytes] = await this.getSerializedExecutionPayloadEnvelopes([{blockSlot, blockRootHex}]);
    return bytes;
  }

  /**
   * Batch variant: archived header envelopes are rebuilt 32 per EL round-trip. Aligned with `requests`.
   * An archived envelope that cannot be rebuilt (EL-unavailable body or body root mismatch) is not the
   * same as an unknown one: `"throw"` surfaces it, `"omit"` returns null for that entry, for
   * peer-facing paths where the spec allows omission.
   */
  async getSerializedExecutionPayloadEnvelopes(
    requests: {blockSlot: Slot; blockRootHex: RootHex}[],
    onMiss: ReconstructMissPolicy = "throw"
  ): Promise<(Uint8Array | null)[]> {
    const out: (Uint8Array | null)[] = new Array(requests.length).fill(null);
    const headerEnvelopes: SignedExecutionPayloadHeaderEnvelope<ForkPostGloas & ForkPreIzar>[] = [];
    const headerEnvelopeIdxs: number[] = [];

    for (let i = 0; i < requests.length; i++) {
      const {blockSlot, blockRootHex} = requests[i];

      const payloadInput = this.seenPayloadEnvelopeInputCache.get(blockRootHex);
      if (payloadInput?.hasPayloadEnvelope()) {
        const envelope = payloadInput.getPayloadEnvelope();
        out[i] =
          this.serializedCache.get(envelope) ??
          this.config.getPostGloasForkTypes(blockSlot).SignedExecutionPayloadEnvelope.serialize(envelope);
        continue;
      }

      const hot = await this.db.executionPayloadEnvelope.getBinary(fromHex(blockRootHex));
      if (hot !== null) {
        out[i] = hot;
        continue;
      }

      const archivedBytes = await this.db.executionPayloadEnvelopeArchive.getBinary(blockSlot);
      if (archivedBytes === null) continue;

      const archived = decodeArchivedEnvelope(
        archivedBytes,
        this.config.getPostGloasForkTypes<ForkPostGloas & ForkPreIzar>(blockSlot).SignedExecutionPayloadHeaderEnvelope
      );
      if (archived.envelopeBytes !== undefined) {
        out[i] = archived.envelopeBytes;
        continue;
      }
      headerEnvelopes.push(archived.headerEnvelope);
      headerEnvelopeIdxs.push(i);
    }

    if (headerEnvelopes.length > 0) {
      const rebuilt = await reconstructExecutionPayloadEnvelopes(
        this.config,
        this.executionEngine,
        this.metrics,
        headerEnvelopes
      );
      for (let j = 0; j < rebuilt.length; j++) {
        const result = rebuilt[j];
        if (isRebuildMiss(result)) {
          if (onMiss === "throw") throw result.error;
          this.logger.debug(
            result.reason === "mismatch"
              ? "Archived envelope failed body root check against EL bodies"
              : "EL cannot serve bodies for archived envelope, omitting",
            {slot: result.slot},
            result.error
          );
          continue;
        }
        const envelopeType = this.config.getPostGloasForkTypes(
          result.message.payload.slotNumber
        ).SignedExecutionPayloadEnvelope;
        out[headerEnvelopeIdxs[j]] = envelopeType.serialize(result);
      }
    }

    return out;
  }

  async getExecutionPayloadEnvelope(
    blockSlot: Slot,
    blockRootHex: string
  ): Promise<SignedExecutionPayloadEnvelope<ForkPostGloas & ForkPreIzar> | null> {
    const payloadInput = this.seenPayloadEnvelopeInputCache.get(blockRootHex);
    if (payloadInput?.hasPayloadEnvelope()) {
      return payloadInput.getPayloadEnvelope();
    }

    const hot = await this.db.executionPayloadEnvelope.get(fromHex(blockRootHex));
    if (hot !== null) return hot;

    const archivedBytes = await this.db.executionPayloadEnvelopeArchive.getBinary(blockSlot);
    if (archivedBytes === null) return null;
    const sszTypes = this.config.getPostGloasForkTypes<ForkPostGloas & ForkPreIzar>(blockSlot);
    const archived = decodeArchivedEnvelope(archivedBytes, sszTypes.SignedExecutionPayloadHeaderEnvelope);
    if (archived.envelopeBytes !== undefined) {
      return sszTypes.SignedExecutionPayloadEnvelope.deserialize(archived.envelopeBytes);
    }
    const [result] = await reconstructExecutionPayloadEnvelopes(this.config, this.executionEngine, this.metrics, [
      archived.headerEnvelope,
    ]);
    if (isRebuildMiss(result)) throw result.error;
    return result;
  }

  async getParentExecutionRequests(
    parentBlockSlot: Slot,
    parentBlockRootHex: RootHex,
    childSlot: Slot
  ): Promise<ExecutionRequests<ForkPostGloas & ForkPreIzar>> {
    const parentFork = this.config.getForkName(parentBlockSlot);
    const childFork = this.config.getForkName(childSlot);

    // at the fork boundary, parent is pre-gloas
    if (!isForkPostGloas(parentFork)) {
      return this.config.getPostGloasForkTypes<ForkPostGloas & ForkPreIzar>(childSlot).ExecutionRequests.defaultValue();
    }

    let parentRequests: ExecutionRequests<ForkPostGloas & ForkPreIzar>;
    // executionRequests is kept in the header envelope, so read it without reconstructing
    const payloadInput = this.seenPayloadEnvelopeInputCache.get(parentBlockRootHex);
    if (payloadInput?.hasPayloadEnvelope()) {
      parentRequests = payloadInput.getPayloadEnvelope().message.executionRequests;
    } else {
      const hot = await this.db.executionPayloadEnvelope.get(fromHex(parentBlockRootHex));
      if (hot !== null) {
        parentRequests = hot.message.executionRequests;
      } else {
        const archivedBytes = await this.db.executionPayloadEnvelopeArchive.getBinary(parentBlockSlot);
        if (archivedBytes === null) {
          throw Error(
            `Parent execution payload envelope not found slot=${parentBlockSlot}, root=${parentBlockRootHex}`
          );
        }
        const parentTypes = this.config.getPostGloasForkTypes<ForkPostGloas & ForkPreIzar>(parentBlockSlot);
        const archived = decodeArchivedEnvelope(archivedBytes, parentTypes.SignedExecutionPayloadHeaderEnvelope);
        parentRequests =
          archived.envelopeBytes !== undefined
            ? parentTypes.SignedExecutionPayloadEnvelope.deserialize(archived.envelopeBytes).message.executionRequests
            : archived.headerEnvelope.message.executionRequests;
      }
    }

    if (isForkPostHeze(childFork) && !isForkPostHeze(parentFork)) {
      return {
        ...parentRequests,
        validatorPqRegistrations: [],
        builderPqRegistrations: [],
      };
    }
    return parentRequests;
  }

  async getDataColumnSidecars(blockSlot: Slot, blockRootHex: string): Promise<DataColumnSidecar[]> {
    const fork = this.config.getForkName(blockSlot);
    const sidecarsByIndex = new Map<number, DataColumnSidecar>();

    if (isForkPostGloas(fork)) {
      // After gloas, columns are tracked in PayloadEnvelopeInput
      const payloadInput = this.seenPayloadEnvelopeInputCache.get(blockRootHex);
      if (payloadInput) {
        for (const sidecar of payloadInput.getAllColumns()) {
          sidecarsByIndex.set(sidecar.index, sidecar);
        }
      }
    } else {
      // Before gloas, columns are tracked in BlockInput
      const blockInput = this.seenBlockInputCache.get(blockRootHex);
      if (blockInput) {
        if (!isBlockInputColumns(blockInput)) {
          throw new Error(`Expected block input to have columns: slot=${blockSlot} root=${blockRootHex}`);
        }
        for (const sidecar of blockInput.getAllColumns()) {
          sidecarsByIndex.set(sidecar.index, sidecar);
        }
      }
    }

    for (const sidecar of await this.db.dataColumns.getAll({slot: blockSlot, blockRoot: blockRootHex})) {
      if (!sidecarsByIndex.has(sidecar.index)) sidecarsByIndex.set(sidecar.index, sidecar);
    }

    return [...sidecarsByIndex.values()].sort((a, b) => a.index - b.index);
  }

  async getSerializedDataColumnSidecars(
    blockSlot: Slot,
    blockRootHex: string,
    indices: number[]
  ): Promise<(Uint8Array | undefined)[]> {
    const fork = this.config.getForkName(blockSlot);
    const dataColumnSidecars: (Uint8Array | undefined)[] = indices.map(() => undefined);

    if (isForkPostGloas(fork)) {
      // After gloas, columns are tracked in PayloadEnvelopeInput
      const payloadInput = this.seenPayloadEnvelopeInputCache.get(blockRootHex);
      if (payloadInput) {
        // Available with half the columns, peers that saw it attested expect the reconstructed rest
        if (
          !payloadInput.hasComputedAllData() &&
          payloadInput.hasAllData() &&
          indices.some((index) => !payloadInput.hasColumn(index))
        ) {
          this.columnReconstructionTracker.triggerColumnReconstruction(payloadInput);
          await payloadInput
            .waitForComputedAllData(this.config.getSlotComponentDurationMs(fork, RECONSTRUCTED_COLUMNS_WAIT_BPS))
            .catch(() => this.logger.debug("Columns not reconstructed in time", {slot: blockSlot, root: blockRootHex}));
        }
        for (let i = 0; i < indices.length; i++) {
          const index = indices[i];
          const sidecar = payloadInput.getColumn(index);
          if (!sidecar) {
            continue;
          }
          const serialized = this.serializedCache.get(sidecar);
          if (serialized) {
            dataColumnSidecars[i] = serialized;
          } else {
            dataColumnSidecars[i] = sszTypesFor(fork as ForkPostGloas).DataColumnSidecar.serialize(sidecar);
          }
        }
      }
    } else {
      // Before gloas, columns are tracked in BlockInput
      const blockInput = this.seenBlockInputCache.get(blockRootHex);
      if (blockInput) {
        if (!isBlockInputColumns(blockInput)) {
          throw new Error(`Expected block input to have columns: slot=${blockSlot} root=${blockRootHex}`);
        }
        // Available with half the columns, peers that saw it attested expect the reconstructed rest
        if (
          !blockInput.hasComputedAllData() &&
          blockInput.hasAllData() &&
          indices.some((index) => !blockInput.hasColumn(index))
        ) {
          this.columnReconstructionTracker.triggerColumnReconstruction(blockInput);
          await blockInput
            .waitForComputedAllData(this.config.getSlotComponentDurationMs(fork, RECONSTRUCTED_COLUMNS_WAIT_BPS))
            .catch(() => this.logger.debug("Columns not reconstructed in time", {slot: blockSlot, root: blockRootHex}));
        }
        for (let i = 0; i < indices.length; i++) {
          const index = indices[i];
          const sidecar = blockInput.getColumn(index);
          if (!sidecar) {
            continue;
          }
          const serialized = this.serializedCache.get(sidecar);
          if (serialized) {
            dataColumnSidecars[i] = serialized;
          } else {
            dataColumnSidecars[i] = sszTypesFor(blockInput.forkName as ForkPostFulu).DataColumnSidecar.serialize(
              sidecar
            );
          }
        }
      }
    }

    const missingPositions = dataColumnSidecars
      .map((sidecar, position) => (sidecar === undefined ? position : -1))
      .filter((position) => position !== -1);

    if (missingPositions.length > 0) {
      const persistedSidecars = await this.db.dataColumns.getManyBinary(
        {slot: blockSlot, blockRoot: blockRootHex},
        missingPositions.map((position) => indices[position])
      );
      for (let i = 0; i < missingPositions.length; i++) {
        const sidecar = persistedSidecars[i];
        if (sidecar !== undefined) {
          dataColumnSidecars[missingPositions[i]] = sidecar;
        }
      }
    }

    return dataColumnSidecars;
  }

  async produceCommonBlockBody(blockAttributes: BlockAttributes): Promise<CommonBlockBody> {
    // TODO: To avoid breaking changes for metric define this attribute
    const blockType = BlockType.Full;

    return produceCommonBlockBody.call(this, blockType, blockAttributes);
  }

  produceBlock(blockAttributes: BlockAttributes & {commonBlockBodyPromise: Promise<CommonBlockBody>}): Promise<{
    block: BeaconBlock;
    executionPayloadValue: Wei;
    consensusBlockValue: Wei;
    shouldOverrideBuilder?: boolean;
  }> {
    return this.produceBlockWrapper<BlockType.Full>(BlockType.Full, blockAttributes);
  }

  produceBlindedBlock(blockAttributes: BlockAttributes & {commonBlockBodyPromise: Promise<CommonBlockBody>}): Promise<{
    block: BlindedBeaconBlock;
    executionPayloadValue: Wei;
    consensusBlockValue: Wei;
  }> {
    return this.produceBlockWrapper<BlockType.Blinded>(BlockType.Blinded, blockAttributes);
  }

  async produceBlockWrapper<T extends BlockType>(
    blockType: T,
    blockAttributes: BlockAttributes & {commonBlockBodyPromise: Promise<CommonBlockBody>}
  ): Promise<{
    block: AssembledBlockType<T>;
    executionPayloadValue: Wei;
    consensusBlockValue: Wei;
    shouldOverrideBuilder?: boolean;
  }> {
    const {slot, parentBlock, parentState} = blockAttributes;
    const proposerIndex = parentState.getBeaconProposer(slot);
    const proposerPubKey = this.pubkeyCache.getPubkeyBytesOrThrow(proposerIndex);

    const {body, produceResult, executionPayloadValue, shouldOverrideBuilder} = await produceBlockBody.call(
      this,
      blockType,
      {
        ...blockAttributes,
        proposerIndex,
        proposerPubKey,
      }
    );

    // The hashtree root computed here for debug log will get cached and hence won't introduce additional delays
    const bodyRoot =
      produceResult.type === BlockType.Full
        ? this.config.getForkTypes(slot).BeaconBlockBody.hashTreeRoot(body)
        : this.config
            .getPostBellatrixForkTypes(slot)
            .BlindedBeaconBlockBody.hashTreeRoot(body as BlindedBeaconBlockBody);
    this.logger.debug("Computing block post state from the produced body", {
      slot,
      bodyRoot: toRootHex(bodyRoot),
      blockType,
    });

    const block = {
      slot,
      proposerIndex,
      parentRoot: fromHex(parentBlock.blockRoot),
      stateRoot: ZERO_HASH,
      body,
    } as AssembledBlockType<T>;

    // `parentState` is the un-applied production state; `computeNewStateRoot` re-applies the parent
    // payload during state transition, so it must not receive the already-applied state
    const {newStateRoot, proposerReward} = computeNewStateRoot(this.metrics, parentState, block);
    block.stateRoot = newStateRoot;
    const blockRoot =
      produceResult.type === BlockType.Full
        ? this.config.getForkTypes(slot).BeaconBlock.hashTreeRoot(block)
        : this.config.getPostBellatrixForkTypes(slot).BlindedBeaconBlock.hashTreeRoot(block as BlindedBeaconBlock);
    const blockRootHex = toRootHex(blockRoot);

    const fork = this.config.getForkName(slot);
    // TODO GLOAS: we should retire BlockType post-gloas, may need a new enum for self vs non-self built
    if (isForkPostGloas(fork) && produceResult.type !== BlockType.Full) {
      throw Error(`Unexpected block type=${produceResult.type} for post-gloas fork=${fork}`);
    }

    // Track the produced block for consensus broadcast validations, later validation, etc.
    this.blockProductionCache.set(blockRootHex, produceResult);
    this.metrics?.blockProductionCacheSize.set(this.blockProductionCache.size);

    return {block, executionPayloadValue, consensusBlockValue: gweiToWei(proposerReward), shouldOverrideBuilder};
  }

  async processBlock(block: IBlockInput, opts?: ImportBlockOpts): Promise<void> {
    await this.blockProcessor.processBlocksJob([block], null, opts);
  }

  async processChainSegment(
    blocks: IBlockInput[],
    payloadEnvelopes: Map<Slot, PayloadEnvelopeInput> | null,
    opts?: ImportBlockOpts
  ): Promise<ProcessBlocksResult> {
    return this.blockProcessor.processBlocksJob(blocks, payloadEnvelopes, opts);
  }

  async processExecutionPayload(payloadInput: PayloadEnvelopeInput, opts?: ImportPayloadOpts): Promise<void> {
    return this.payloadEnvelopeProcessor.processPayloadEnvelopeJob(payloadInput, opts);
  }

  processProposerEquivocation(blockSlot: Slot, proposerIndex: ValidatorIndex): void {
    this.produceProposerSlashing(blockSlot, proposerIndex).catch((e) => {
      this.logger.debug("Error producing proposer slashing", {slot: blockSlot, proposerIndex}, e as Error);
    });
  }

  /** Produce a proposer slashing from two conflicting signed block headers observed for the same slot and proposer */
  private async produceProposerSlashing(blockSlot: Slot, proposerIndex: ValidatorIndex): Promise<void> {
    if (this.opts.disableProposerSlashings === true || this.producingProposerSlashing.has(proposerIndex)) {
      return;
    }

    if (this.opPool.hasSeenProposerSlashing(proposerIndex)) {
      this.logger.debug("Not producing proposer slashing, already in the op pool", {
        slot: blockSlot,
        proposerIndex,
      });
      return;
    }

    const headers = this.seenBlockProposers.getEquivocationHeaders(blockSlot, proposerIndex);
    if (headers === null) {
      return;
    }

    this.producingProposerSlashing.add(proposerIndex);
    try {
      const [header1, header2] = headers;
      // ProposerSlashing uses the bigint variant of the signed block header, see types package for details
      const proposerSlashing: phase0.ProposerSlashing = {
        signedHeader1: {
          message: {...header1.message, slot: BigInt(header1.message.slot)},
          signature: header1.signature,
        },
        signedHeader2: {
          message: {...header2.message, slot: BigInt(header2.message.slot)},
          signature: header2.signature,
        },
      };

      try {
        const verifiedDomain = await validateApiProposerSlashing(this, proposerSlashing);
        this.opPool.insertProposerSlashing(proposerSlashing, verifiedDomain);
      } catch (e) {
        this.logger.debug("Produced proposer slashing is not valid", {slot: blockSlot, proposerIndex}, e as Error);
        return;
      }

      this.emitter.emit(routes.events.EventType.proposerSlashing, proposerSlashing);
      this.emitter.emit(ChainEvent.publishProposerSlashing, proposerSlashing);
      this.metrics?.opPool.proposerSlashingsProduced.inc();
      this.logger.info("Produced proposer slashing from observed equivocation", {
        slot: blockSlot,
        proposerIndex,
        header1Root: toRootHex(ssz.phase0.BeaconBlockHeader.hashTreeRoot(header1.message)),
        header2Root: toRootHex(ssz.phase0.BeaconBlockHeader.hashTreeRoot(header2.message)),
      });
    } finally {
      this.producingProposerSlashing.delete(proposerIndex);
    }
  }

  getStatus(): Status {
    const head = this.forkChoice.getHead();
    const finalizedCheckpoint = this.forkChoice.getFinalizedCheckpoint();
    const boundary = this.config.getForkBoundaryAtEpoch(this.clock.currentEpoch);
    return {
      // fork_digest: The node's ForkDigest (compute_fork_digest(current_fork_version, genesis_validators_root)) where
      // - current_fork_version is the fork version at the node's current epoch defined by the wall-clock time (not necessarily the epoch to which the node is sync)
      // - genesis_validators_root is the static Root found in state.genesis_validators_root
      // - epoch of fork boundary is used to get blob parameters of current Blob Parameter Only (BPO) fork
      forkDigest: this.config.forkBoundary2ForkDigest(boundary),
      // finalized_root: state.finalized_checkpoint.root for the state corresponding to the head block (Note this defaults to Root(b'\x00' * 32) for the genesis finalized checkpoint).
      finalizedRoot: finalizedCheckpoint.epoch === GENESIS_EPOCH ? ZERO_HASH : finalizedCheckpoint.root,
      finalizedEpoch: finalizedCheckpoint.epoch,
      // TODO: PERFORMANCE: Memoize to prevent re-computing every time
      headRoot: fromHex(head.blockRoot),
      headSlot: head.slot,
      earliestAvailableSlot: this.earliestCustodiedSlot,
    };
  }

  recomputeForkChoiceHead(caller: ForkchoiceCaller, headState?: IBeaconStateView): ProtoBlock {
    this.metrics?.forkChoice.requests.inc();
    const timer = this.metrics?.forkChoice.findHead.startTimer({caller});

    try {
      const prevHead = this.forkChoice.getHead();
      const head = this.forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead}).head;
      this.processHeadChange(prevHead, head, headState);
      return head;
    } catch (e) {
      this.metrics?.forkChoice.errors.inc({entrypoint: UpdateHeadOpt.GetCanonicalHead});
      throw e;
    } finally {
      timer?.();
    }
  }

  /**
   * The single owner of chain side effects for a canonical head change observed around a fork choice operation.
   */
  processHeadChange(prevHead: ProtoBlock, newHead: ProtoBlock, headState?: IBeaconStateView): void {
    const headRootChanged = newHead.blockRoot !== prevHead.blockRoot;
    if (!headRootChanged && newHead.payloadStatus === prevHead.payloadStatus) {
      return;
    }

    try {
      this.emitHeadEvents(newHead, headRootChanged);
      if (headRootChanged) {
        this.onHeadChanged(prevHead, newHead, headState);
      }
    } catch (e) {
      this.logger.error("Error processing head change", {slot: newHead.slot, root: newHead.blockRoot}, e as Error);
    }
  }

  /**
   * Apply chain side effects of a fork choice head change: head state, head metrics, and reorg detection
   */
  private onHeadChanged(oldHead: ProtoBlock, newHead: ProtoBlock, maybeHeadState?: IBeaconStateView): void {
    // Set head state as strong reference
    this.regen.updateHeadState(newHead, maybeHeadState);

    const delaySec = this.clock.secFromSlot(newHead.slot);
    this.logger.verbose("New chain head", {
      slot: newHead.slot,
      root: newHead.blockRoot,
      payloadStatus: newHead.payloadStatus,
      delaySec,
    });
    this.metrics?.headSlot.set(newHead.slot);

    this.onNewHead(newHead);
    this.metrics?.forkChoice.changedHead.inc();

    const ancestorResult = this.forkChoice.getCommonAncestorDepth(oldHead, newHead);
    if (ancestorResult.code === AncestorStatus.CommonAncestor) {
      // CommonAncestor = chain reorg, old head and new head not direct descendants

      const forkChoiceReorgEventData: ReorgEventData = {
        depth: ancestorResult.depth,
        epoch: computeEpochAtSlot(newHead.slot),
        slot: newHead.slot,
        newHeadBlock: newHead.blockRoot,
        oldHeadBlock: oldHead.blockRoot,
        newHeadState: newHead.stateRoot,
        oldHeadState: oldHead.stateRoot,
        executionOptimistic: isOptimisticBlock(newHead),
      };

      this.emitter.emit(routes.events.EventType.chainReorg, forkChoiceReorgEventData);
      this.logger.verbose("Chain reorg", forkChoiceReorgEventData);

      this.metrics?.forkChoice.reorg.inc();
      this.metrics?.forkChoice.reorgDistance.observe(ancestorResult.depth);
    }
  }

  private emitHeadEvents(head: ProtoBlock, headRootChanged: boolean): void {
    try {
      const previousDutyDependentRoot = this.forkChoice.getDependentRoot(head, EpochDifference.previous);
      const currentDutyDependentRoot = this.forkChoice.getDependentRoot(head, EpochDifference.current);
      const epochTransition = computeStartSlotAtEpoch(computeEpochAtSlot(head.slot)) === head.slot;
      const executionOptimistic = isOptimisticBlock(head);

      if (headRootChanged) {
        this.emitter.emit(routes.events.EventType.head, {
          block: head.blockRoot,
          epochTransition,
          slot: head.slot,
          state: head.stateRoot,
          previousDutyDependentRoot,
          currentDutyDependentRoot,
          executionOptimistic,
        });
      }

      this.emitter.emit(routes.events.EventType.headV2, {
        version: this.config.getForkName(head.slot),
        data: {
          slot: head.slot,
          block: head.blockRoot,
          state: head.stateRoot,
          payloadStatus: head.payloadStatus === PayloadStatus.FULL ? "full" : "empty",
          epochTransition,
          currentEpochDependentRoot: previousDutyDependentRoot,
          nextEpochDependentRoot: currentDutyDependentRoot,
          executionOptimistic,
        },
      });
    } catch (e) {
      // getDependentRoot() may fail with error: "No block for root" as we can see in holesky non-finality issue
      this.logger.debug(
        "Error emitting head/head_v2 event",
        {slot: head.slot, root: head.blockRoot, headRootChanged},
        e as Error
      );
    }
  }

  predictProposerHead(): ProtoBlock {
    this.metrics?.forkChoice.requests.inc();
    const timer = this.metrics?.forkChoice.findHead.startTimer({caller: FindHeadFnName.predictProposerHead});
    const slot = this.clock.currentSlot;
    const msFromSlot = this.clock.msFromSlot(slot);

    try {
      return this.forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetPredictedProposerHead, msFromSlot, slot}).head;
    } catch (e) {
      this.metrics?.forkChoice.errors.inc({entrypoint: UpdateHeadOpt.GetPredictedProposerHead});
      throw e;
    } finally {
      timer?.();
    }
  }

  getProposerHead(slot: Slot): ProtoBlock {
    this.metrics?.forkChoice.requests.inc();
    const timer = this.metrics?.forkChoice.findHead.startTimer({caller: FindHeadFnName.getProposerHead});
    const msFromSlot = this.clock.msFromSlot(slot);

    const prevHead = this.forkChoice.getHead();
    try {
      const {head, notReorgedReason} = this.forkChoice.updateAndGetHead({
        mode: UpdateHeadOpt.GetProposerHead,
        msFromSlot,
        slot,
      });

      if (notReorgedReason !== undefined) {
        this.metrics?.forkChoice.notReorgedReason.inc({reason: notReorgedReason});
      }
      return head;
    } catch (e) {
      this.metrics?.forkChoice.errors.inc({entrypoint: UpdateHeadOpt.GetProposerHead});
      throw e;
    } finally {
      timer?.();
      // the head could be changed but error is thrown after that
      // so we should call processHeadChange in this finally block
      this.processHeadChange(prevHead, this.forkChoice.getHead());
    }
  }

  /**
   * Returns Promise that resolves either on block found or once 1 slot passes.
   * Used to handle unknown block root for both unaggregated and aggregated attestations.
   * @returns true if blockFound
   */
  waitForBlock(slot: Slot, root: RootHex): Promise<boolean> {
    return this.reprocessController.waitForBlockOfAttestation(slot, root);
  }

  persistBlock(data: BeaconBlock | BlindedBeaconBlock, suffix?: string): void {
    const slot = data.slot;
    if (isBlindedBeaconBlock(data)) {
      const sszType = this.config.getPostBellatrixForkTypes(slot).BlindedBeaconBlock;
      void this.persistSszObject(
        "BlindedBeaconBlock",
        sszType.serialize(data),
        toRootHex(sszType.hashTreeRoot(data)),
        suffix
      );
    } else {
      const sszType = this.config.getForkTypes(slot).BeaconBlock;
      void this.persistSszObject("BeaconBlock", sszType.serialize(data), toRootHex(sszType.hashTreeRoot(data)), suffix);
    }
  }

  persistExecutionPayloadEnvelope(envelope: ExecutionPayloadEnvelope): void {
    const blockRoot = toRootHex(envelope.beaconBlockRoot);
    const envelopeType = this.config.getPostGloasForkTypes(envelope.payload.slotNumber).ExecutionPayloadEnvelope;
    void this.persistSszObject(
      "ExecutionPayloadEnvelope",
      envelopeType.serialize(envelope),
      blockRoot,
      "produced_execution_payload_envelope"
    ).catch((e) => {
      this.logger.error(
        "Error persisting produced execution payload envelope",
        {slot: envelope.payload.slotNumber, blockRoot},
        e as Error
      );
    });
  }

  /**
   * Invalid state root error is critical and it causes the node to stale most of the time so we want to persist
   * preState, postState and block for further investigation.
   */
  async persistInvalidStateRoot(
    preState: IBeaconStateView,
    postState: IBeaconStateView,
    block: SignedBeaconBlock<ForkAll>
  ): Promise<void> {
    if (!this.opts.persistInvalidSszObjects) {
      return;
    }
    const blockSlot = block.message.slot;
    const forkTypes = this.config.getForkTypes(blockSlot);
    const preStateRoot = toRootHex(preState.hashTreeRoot());
    const postStateRoot = toRootHex(postState.hashTreeRoot());
    const logStr = `slot_${blockSlot}_invalid_state_root_${postStateRoot}`;
    try {
      await Promise.all([
        this.persistSszObject(
          `SignedBeaconBlock_slot_${blockSlot}`,
          forkTypes.SignedBeaconBlock.serialize(block),
          toRootHex(forkTypes.BeaconBlock.hashTreeRoot(block.message)),
          `${logStr}_block`
        ),
        this.persistSszObject(
          `preState_slot_${preState.slot}_BeaconState`,
          preState.serialize(),
          preStateRoot,
          `${logStr}_pre_state`
        ),
        this.persistSszObject(
          `postState_slot_${postState.slot}_BeaconState`,
          postState.serialize(),
          postStateRoot,
          `${logStr}_post_state`
        ),
      ]);
    } catch (e) {
      this.logger.error(
        "Error persisting invalid state root objects",
        {slot: blockSlot, preStateRoot, postStateRoot},
        e as Error
      );
    }
  }

  async persistInvalidSignature(state: IBeaconStateView, block: SignedBeaconBlock<ForkAll>): Promise<void> {
    if (!this.opts.persistInvalidSszObjects) {
      return;
    }
    const blockSlot = block.message.slot;
    const forkTypes = this.config.getForkTypes(blockSlot);
    try {
      await Promise.all([
        this.persistSszObject(
          forkTypes.SignedBeaconBlock.typeName,
          forkTypes.SignedBeaconBlock.serialize(block),
          toRootHex(forkTypes.BeaconBlock.hashTreeRoot(block.message)),
          `${blockSlot}_invalid_signature`
        ),
        this.persistSszObject(
          "BeaconState",
          state.serialize(),
          toRootHex(state.hashTreeRoot()),
          `${state.slot}_invalid_signature`
        ),
      ]);
    } catch (e) {
      this.logger.error("Error persisting invalid signature objects", {slot: blockSlot}, e as Error);
    }
  }

  persistInvalidSszValue<T>(type: Type<T>, sszObject: T, suffix?: string, rootHex?: RootHex): void {
    if (this.opts.persistInvalidSszObjects) {
      void this.persistSszObject(
        type.typeName,
        type.serialize(sszObject),
        // in SignedBeaconBlock case, we want to use BeaconBlock root instead
        rootHex ?? toRootHex(type.hashTreeRoot(sszObject)),
        suffix
      );
    }
  }

  /**
   * Regenerate state for attestation verification, this does not happen with default chain option of maxSkipSlots = 32 .
   * However, need to handle just in case. Lodestar doesn't support multiple regen state requests for attestation verification
   * at the same time, bounded inside "ShufflingCache.insertPromise()" function.
   * Leave this function in chain instead of attestatation verification code to make sure we're aware of its performance impact.
   */
  async regenStateForAttestationVerification(
    attEpoch: Epoch,
    shufflingDependentRoot: RootHex,
    attHeadBlock: ProtoBlock,
    regenCaller: RegenCaller
  ): Promise<EpochShuffling> {
    // this is to prevent multiple calls to get shuffling for the same epoch and dependent root
    // any subsequent calls of the same epoch and dependent root will wait for this promise to resolve
    this.shufflingCache.insertPromise(attEpoch, shufflingDependentRoot);
    const blockEpoch = computeEpochAtSlot(attHeadBlock.slot);

    let state: IBeaconStateView;
    try {
      if (blockEpoch < attEpoch - 1) {
        // thanks to one epoch look ahead, we don't need to dial up to attEpoch
        const targetSlot = computeStartSlotAtEpoch(attEpoch - 1);
        this.metrics?.gossipAttestation.useHeadBlockStateDialedToTargetEpoch.inc({caller: regenCaller});
        state = await this.regen.getBlockSlotState(attHeadBlock, targetSlot, {dontTransferCache: true}, regenCaller);
      } else if (blockEpoch > attEpoch) {
        // should not happen, handled inside attestation verification code
        throw Error(`Block epoch ${blockEpoch} is after attestation epoch ${attEpoch}`);
      } else {
        // should use either current or next shuffling of head state
        // it's not likely to hit this since these shufflings are cached already
        // so handle just in case
        this.metrics?.gossipAttestation.useHeadBlockState.inc({caller: regenCaller});
        state = await this.regen.getState(attHeadBlock.stateRoot, regenCaller);
      }
    } catch (e) {
      this.shufflingCache.cancelPromise(attEpoch, shufflingDependentRoot, ShufflingPromiseCancelReason.regenError);
      throw e;
    }

    const stateDecisionRoot = state.getShufflingDecisionRoot(attEpoch);
    if (stateDecisionRoot !== shufflingDependentRoot) {
      // the promise would never be resolved by the state's shuffling
      this.shufflingCache.cancelPromise(
        attEpoch,
        shufflingDependentRoot,
        ShufflingPromiseCancelReason.decisionRootMismatch
      );
      this.logger.debug("Shuffling decision root mismatch on attestation regen", {
        slot: attHeadBlock.slot,
        root: attHeadBlock.blockRoot,
        epoch: attEpoch,
        shufflingDependentRoot,
        stateDecisionRoot,
      });

      throw Error(
        `Shuffling decision root mismatch epoch=${attEpoch} slot=${attHeadBlock.slot} root=${attHeadBlock.blockRoot} expected=${shufflingDependentRoot} actual=${stateDecisionRoot}`
      );
    }

    // resolve the promise to unblock other calls of the same epoch and dependent root
    this.shufflingCache.processState(state);
    return state.getShufflingAtEpoch(attEpoch);
  }

  /**
   * `ForkChoice.onBlock` must never throw for a block that is valid with respect to the network
   * `justifiedBalancesGetter()` must never throw and it should always return a state.
   * @param blockState state that declares justified checkpoint `checkpoint`
   */
  private justifiedBalancesGetter(
    checkpoint: CheckpointWithHex,
    blockState: IBeaconStateView
  ): EffectiveBalanceIncrements {
    this.metrics?.balancesCache.requests.inc();

    const effectiveBalances = this.checkpointBalancesCache.get(checkpoint);
    if (effectiveBalances) {
      return effectiveBalances;
    }
    // not expected, need metrics
    this.metrics?.balancesCache.misses.inc();
    this.logger.debug("checkpointBalances cache miss", {
      epoch: checkpoint.epoch,
      root: checkpoint.rootHex,
    });

    const {state, stateId, shouldWarn} = this.closestJustifiedBalancesStateToCheckpoint(checkpoint, blockState);
    this.metrics?.balancesCache.closestStateResult.inc({stateId});
    if (shouldWarn) {
      this.logger.warn("currentJustifiedCheckpoint state not avail, using closest state", {
        checkpointEpoch: checkpoint.epoch,
        checkpointRoot: checkpoint.rootHex,
        stateId,
        stateSlot: state.slot,
        stateRoot: toRootHex(state.hashTreeRoot()),
      });
    }

    return state.getEffectiveBalanceIncrementsZeroInactive();
  }

  /**
   * - Assumptions + invariant this function is based on:
   * - Our cache can only persist X states at once to prevent OOM
   * - Some old states (including to-be justified checkpoint) may / must be dropped from the cache
   * - Thus, there is no guarantee that the state for a justified checkpoint will be available in the cache
   * @param blockState state that declares justified checkpoint `checkpoint`
   */
  private closestJustifiedBalancesStateToCheckpoint(
    checkpoint: CheckpointWithHex,
    blockState: IBeaconStateView
  ): {state: IBeaconStateView; stateId: string; shouldWarn: boolean} {
    const checkpointHex = {epoch: checkpoint.epoch, rootHex: checkpoint.rootHex};
    const state = this.regen.getCheckpointStateSync(checkpointHex);
    if (state) {
      return {state, stateId: "checkpoint_state", shouldWarn: false};
    }

    // Check if blockState is in the same epoch, not need to iterate the fork-choice then
    if (computeEpochAtSlot(blockState.slot) === checkpoint.epoch) {
      return {state: blockState, stateId: "block_state_same_epoch", shouldWarn: true};
    }

    // Find a state in the same branch of checkpoint at same epoch. Balances should exactly the same
    for (const descendantBlock of this.forkChoice.forwardIterateDescendantsDefaultStatus(checkpoint.rootHex)) {
      if (computeEpochAtSlot(descendantBlock.slot) === checkpoint.epoch) {
        const descendantBlockState = this.regen.getStateSync(descendantBlock.stateRoot);
        if (descendantBlockState) {
          return {state: descendantBlockState, stateId: "descendant_state_same_epoch", shouldWarn: true};
        }
      }
    }

    // Check if blockState is in the next epoch, not need to iterate the fork-choice then
    if (computeEpochAtSlot(blockState.slot) === checkpoint.epoch + 1) {
      return {state: blockState, stateId: "block_state_next_epoch", shouldWarn: true};
    }

    // Find a state in the same branch of checkpoint at a latter epoch. Balances are not the same, but should be close
    // Note: must call .forwardIterateDescendants() again since nodes are not sorted
    for (const descendantBlock of this.forkChoice.forwardIterateDescendantsDefaultStatus(checkpoint.rootHex)) {
      if (computeEpochAtSlot(descendantBlock.slot) > checkpoint.epoch) {
        const descendantBlockState = this.regen.getStateSync(descendantBlock.stateRoot);
        if (descendantBlockState) {
          return {state: blockState, stateId: "descendant_state_latter_epoch", shouldWarn: true};
        }
      }
    }

    // If there's no state available in the same branch of checkpoint use blockState regardless of its epoch
    return {state: blockState, stateId: "block_state_any_epoch", shouldWarn: true};
  }

  private async persistSszObject(prefix: string, bytes: Uint8Array, rootHex: RootHex, logStr?: string): Promise<void> {
    const now = new Date();
    // yyyy-MM-dd
    const dateStr = now.toISOString().split("T")[0];

    // by default store to lodestar_archive of current dir
    const dirpath = path.join(this.opts.persistInvalidSszObjectsDir ?? "invalid_ssz_objects", dateStr);
    const filepath = path.join(dirpath, `${prefix}_${rootHex}.ssz`);

    await ensureDir(dirpath);

    // as of Feb 17 2022 there are a lot of duplicate files stored with different date suffixes
    // remove date suffixes in file name, and check duplicate to avoid redundant persistence
    await writeIfNotExist(filepath, bytes);

    this.logger.debug("Persisted SSZ object", {id: logStr, filepath});
  }

  private onScrapeMetrics(metrics: Metrics): void {
    // aggregatedAttestationPool tracks metrics on its own
    metrics.opPool.attestationPool.size.set(this.attestationPool.getAttestationCount());
    metrics.opPool.attesterSlashingPoolSize.set(this.opPool.attesterSlashingsSize);
    metrics.opPool.deferredVoluntaryExitPool.size.set(this.deferredVoluntaryExitPool.size());
    metrics.opPool.proposerSlashingPoolSize.set(this.opPool.proposerSlashingsSize);
    metrics.opPool.voluntaryExitPoolSize.set(this.opPool.voluntaryExitsSize);
    metrics.opPool.syncCommitteeMessagePoolSize.set(this.syncCommitteeMessagePool.size);
    metrics.opPool.payloadAttestationPool.size.set(this.payloadAttestationPool.size);
    metrics.opPool.executionPayloadBidPool.size.set(this.executionPayloadBidPool.size);
    // syncContributionAndProofPool tracks metrics on its own
    metrics.opPool.blsToExecutionChangePoolSize.set(this.opPool.blsToExecutionChangeSize);
    metrics.chain.blacklistedBlocks.set(this.blacklistedBlocks.size);
    metrics.bls.pubkeyCacheSize.set(this.pubkeyCache.size);
    metrics.bls.pubkeyCacheCapacity.set(this.pubkeyCache.capacity);

    const headState = this.getHeadState();
    if (isStatePostElectra(headState)) {
      metrics.pendingDeposits.set(headState.pendingDepositsCount);
      metrics.pendingPartialWithdrawals.set(headState.pendingPartialWithdrawalsCount);
      metrics.pendingConsolidations.set(headState.pendingConsolidationsCount);
    }
  }

  private onClockSlot(slot: Slot): void {
    this.logger.verbose("Clock slot", {slot});
    // A new epoch can move a restored head to a block whose state is not available, which fails the node start
    if (this.isForkChoiceRestored && !this.isInitialized) return;

    const prevHead = this.forkChoice.getHead();
    try {
      this.forkChoice.updateTime(slot);
    } catch (e) {
      // Per optimistic sync the node MAY exit once the justified checkpoint is INVALIDATED, fork choice has no head
      if (e instanceof ForkChoiceError && e.type.code === ForkChoiceErrorCode.INVALID_JUSTIFIED_EXECUTION_STATUS) {
        this.processShutdownCallback(e);
        return;
      }
      throw e;
    }
    this.processHeadChange(prevHead, this.forkChoice.getHead());
    this.metrics?.clockSlot.set(slot);

    this.attestationPool.prune(slot);
    this.aggregatedAttestationPool.prune(slot);
    this.proposerTracker.prune(slot);
    this.singleAttestationPool.prune(this.proposerTracker);
    this.syncCommitteeMessagePool.prune(slot);
    this.seenSyncCommitteeMessages.prune(slot);
    this.payloadAttestationPool.prune(slot);
    this.executionPayloadBidPool.prune(slot);
    this.seenExecutionPayloadBids.prune(slot);
    this.proposerPreferencesPool.prune(slot);
    this.seenAttestationDatas.onSlot(slot);
    this.reprocessController.onSlot(slot);

    // Prune old cached block production artifacts, those are only useful on their slot
    pruneSetToMax(this.blockProductionCache, this.opts.maxCachedProducedRoots ?? DEFAULT_MAX_CACHED_PRODUCED_RESULTS);
    this.metrics?.blockProductionCacheSize.set(this.blockProductionCache.size);

    const metrics = this.metrics;
    if (metrics && (slot + 1) % SLOTS_PER_EPOCH === 0) {
      // On the last slot of the epoch
      const fork = this.config.getForkName(slot);
      sleep(this.config.getSlotComponentDurationMs(fork, HALF_SLOT_BPS))
        .then(() => this.validatorMonitor?.onceEveryEndOfEpoch(this.getHeadState()))
        .catch((e) => {
          if (!isErrorAborted(e)) this.logger.error("Error on validator monitor onceEveryEndOfEpoch", {slot}, e);
        });
    }
  }

  /**
   * Track upcoming proposals of validators connected to this node, so that SingleAttestationPool only collects and
   * the network only subscribes to all attestation subnets before them. Proposals only change when the decision block
   * of next epoch proposers changes (the head enters a new epoch or reorgs that block) or a new validator connects,
   * set localProposalsKey to null before calling for the latter.
   * Never throws, it runs during block import.
   */
  private refreshLocalProposals(): void {
    const clockSlot = this.clock.currentSlot;
    try {
      const headState = this.getHeadState();
      const headFork = this.config.getForkName(headState.slot);
      // post-fulu, the head state knows proposers of its epoch and the next one thanks to the proposer lookahead,
      // a pre-fulu state only predicts next epoch proposers
      if (!isForkPostFulu(headFork) || headState.epoch < computeEpochAtSlot(clockSlot) - 1) {
        return;
      }

      const decisionRoot = proposerShufflingDecisionRoot(headFork, headState, headState.epoch + 1);
      if (decisionRoot === null) {
        return;
      }
      const localProposalsKey = `${headState.epoch}_${toRootHex(decisionRoot)}`;
      if (localProposalsKey === this.localProposalsKey) {
        return;
      }
      this.localProposalsKey = localProposalsKey;

      const startSlot = computeStartSlotAtEpoch(headState.epoch);
      const newProposalSlots: Slot[] = [];
      for (const [i, proposerIndex] of [...headState.currentProposers, ...headState.nextProposers].entries()) {
        const proposalSlot = startSlot + i;
        if (
          proposalSlot >= clockSlot &&
          this.beaconProposerCache.has(proposerIndex) &&
          this.proposerTracker.addProposal(proposalSlot)
        ) {
          newProposalSlots.push(proposalSlot);
        }
      }

      if (newProposalSlots.length > 0) {
        this.emitter.emit(ChainEvent.localProposalSlots, newProposalSlots);
      }
    } catch (e) {
      this.logger.debug("Error refreshing local proposals", {slot: clockSlot}, e as Error);
    }
  }

  private onClockEpoch(epoch: Epoch): void {
    this.metrics?.clockEpoch.set(epoch);

    this.seenAttesters.prune(epoch);
    this.seenAggregators.prune(epoch);
    this.seenPayloadAttesters.prune(epoch);
    this.seenAggregatedAttestations.prune(epoch);
    this.seenBlockAttesters.prune(epoch);
    this.beaconProposerCache.prune(epoch);

    // Range sync sends one fcU per head epoch while catching up, the blocks after it in that epoch reach the EL here
    if (this.lastCatchUpFcuEpoch !== null) this.notifyHeadToExecutionEngine(this.forkChoice.getHead());

    // Finalization persists fork choice on its own, without it the crash window would grow with non-finality
    const finalizedEpoch = this.forkChoice.getFinalizedCheckpoint().epoch;
    if (epoch - finalizedEpoch > NON_FINALITY_PERSIST_MIN_EPOCHS && epoch % NON_FINALITY_PERSIST_EVERY_EPOCHS === 0) {
      void this.persistForkChoice(PersistForkChoiceReason.nonFinality, true);
    }
  }

  protected onNewHead(head: ProtoBlock): void {
    this.syncContributionAndProofPool.prune(head.slot);
    this.seenContributionAndProof.prune(head.slot);

    this.refreshLocalProposals();
  }

  private onForkChoiceJustified(this: BeaconChain, cp: CheckpointWithHex): void {
    this.logger.verbose("Fork choice justified", {epoch: cp.epoch, root: cp.rootHex});
  }

  private async onForkChoiceFinalized(this: BeaconChain, cp: CheckpointWithHex): Promise<void> {
    this.logger.verbose("Fork choice finalized", {epoch: cp.epoch, root: cp.rootHex});
    this.metrics?.finalizedEpoch.set(cp.epoch);
    const finalizedBlock = this.forkChoice.getBlockHexDefaultStatus(cp.rootHex);
    if (finalizedBlock) {
      // The callback runs synchronously inside fork choice checkpoint updates, defer writing to subscribers
      callInNextEventLoop(() => {
        this.emitter.emit(routes.events.EventType.finalizedCheckpoint, {
          block: cp.rootHex,
          epoch: cp.epoch,
          state: finalizedBlock.stateRoot,
          executionOptimistic: isOptimisticBlock(finalizedBlock),
        });
      });
    } else {
      this.logger.debug("Finalized block not found in fork choice, skip finalized_checkpoint event", {
        epoch: cp.epoch,
        root: cp.rootHex,
      });
    }

    const finalizedSlot = computeStartSlotAtEpoch(cp.epoch);
    this.seenBlockProposers.prune(finalizedSlot);
    this.seenDataColumnSidecars.prune(finalizedSlot);

    // Update validator custody to account for effective balance changes
    try {
      await this.updateValidatorsCustodyRequirement(cp);
    } catch (e) {
      this.logger.warn(
        "Error updating validators custody requirement",
        {epoch: cp.epoch, root: cp.rootHex},
        e as Error
      );
    }

    // TODO: Improve using regen here
    const {blockRoot, stateRoot, slot} = this.forkChoice.getHead();
    const headState = this.regen.getStateSync(stateRoot);
    const blockResult = await this.getBlockByRoot(blockRoot);
    if (blockResult == null) {
      throw Error(`Head block for ${slot} is not available in cache or database`);
    }

    if (headState) {
      // The finalized checkpoint state may be loaded from disk, it is only needed to prune voluntary exits
      let finalizedState: IBeaconStateView | Uint8Array | null = null;
      if (this.opPool.voluntaryExitsSize > 0) {
        finalizedState = await this.regen.getCheckpointStateOrBytes({epoch: cp.epoch, rootHex: cp.rootHex});
        if (finalizedState === null) {
          // A newer finalization can prune this checkpoint state while this handler awaits, its handler prunes exits
          this.logger.debug("Finalized checkpoint state not available, skip pruning voluntary exits", {
            epoch: cp.epoch,
            root: cp.rootHex,
          });
        }
      }
      this.opPool.pruneAll(blockResult.block as SignedBeaconBlock, headState, finalizedState);
    }

    if (headState === null) {
      this.logger.verbose("Head state is null");
    }
  }

  async updateBeaconProposerData(epoch: Epoch, proposers: ProposerPreparationData[]): Promise<void> {
    const previousValidatorCount = this.beaconProposerCache.getValidatorIndices().length;

    for (const proposer of proposers) {
      this.beaconProposerCache.add(epoch, proposer);
    }

    const newValidatorCount = this.beaconProposerCache.getValidatorIndices().length;

    // Only update validator custody if we discovered new validators
    if (newValidatorCount > previousValidatorCount) {
      // new validators may propose in the current or next epoch, a failed attempt leaves null so the next head retries
      this.localProposalsKey = null;
      this.refreshLocalProposals();
      const finalizedCheckpoint = this.forkChoice.getFinalizedCheckpoint();
      await this.updateValidatorsCustodyRequirement(finalizedCheckpoint);
    }
  }

  async updateAttachedValidators(epoch: Epoch, validatorIndices: ValidatorIndex[]): Promise<void> {
    let hasNewValidators = false;
    for (const validatorIndex of validatorIndices) {
      if (this.beaconProposerCache.track(epoch, validatorIndex)) {
        hasNewValidators = true;
      }
    }

    // Only update validator custody if we discovered new validators
    if (hasNewValidators) {
      // new validators may propose in the current or next epoch, a failed attempt leaves null so the next head retries
      this.localProposalsKey = null;
      this.refreshLocalProposals();
      const finalizedCheckpoint = this.forkChoice.getFinalizedCheckpoint();
      await this.updateValidatorsCustodyRequirement(finalizedCheckpoint);
    }
  }

  private async updateValidatorsCustodyRequirement(finalizedCheckpoint: CheckpointWithHex): Promise<void> {
    if (this.custodyConfig.targetCustodyGroupCount === this.config.NUMBER_OF_CUSTODY_GROUPS) {
      // Custody requirements can only be increased, we can disable dynamic custody updates
      // if the node already maintains custody of all custody groups in case it is configured
      // as a supernode or has validators attached with a total effective balance of at least 4096 ETH.
      return;
    }

    // Validators attached to the node
    const validatorIndices = this.beaconProposerCache.getValidatorIndices();

    // Update custody requirement based on finalized state
    let effectiveBalances: number[];
    const effectiveBalanceIncrements = this.checkpointBalancesCache.get(finalizedCheckpoint);
    if (effectiveBalanceIncrements) {
      effectiveBalances = validatorIndices.map(
        (index) => (effectiveBalanceIncrements[index] ?? 0) * EFFECTIVE_BALANCE_INCREMENT
      );
    } else {
      // If there's no cached effective balances, get the state from disk and parse them out
      this.logger.debug("No cached finalized effective balances to update target custody group count", {
        finalizedEpoch: finalizedCheckpoint.epoch,
        finalizedRoot: finalizedCheckpoint.rootHex,
      });

      const stateOrBytes = (await this.getStateOrBytesByCheckpoint(finalizedCheckpoint))?.state;
      if (!stateOrBytes) {
        // If even the state is not available, we cannot update the custody group count
        this.logger.debug("No finalized state or bytes available to update target custody group count", {
          finalizedEpoch: finalizedCheckpoint.epoch,
          finalizedRoot: finalizedCheckpoint.rootHex,
        });
        return;
      }

      if (stateOrBytes instanceof Uint8Array) {
        effectiveBalances = getEffectiveBalancesFromStateBytes(this.config, stateOrBytes, validatorIndices);
      } else {
        effectiveBalances = validatorIndices.map((index) =>
          index < stateOrBytes.validatorCount ? stateOrBytes.getValidator(index).effectiveBalance : 0
        );
      }
    }

    const targetCustodyGroupCount = getValidatorsCustodyRequirement(this.config, effectiveBalances);
    // Only update if target is increased
    if (targetCustodyGroupCount > this.custodyConfig.targetCustodyGroupCount) {
      // No await between the check and the update, so an older result cannot lower the count
      this.custodyConfig.updateTargetCustodyGroupCount(targetCustodyGroupCount);
      this.executionEngine.setCustodyColumns(this.custodyConfig.sampledColumns);
      // Block inputs keep the custody columns they were created with, inputs may already exist for the
      // current slot and for the next slot if it is within gossip clock disparity.
      // Validators may attach before genesis, when the clock slot is negative
      const nextSlot = Math.max(this.clock.currentSlotWithGossipDisparity + 1, 0);
      const custodyUpdateSlot = isForkPostFulu(this.config.getForkName(nextSlot)) ? nextSlot : 0;
      this.custodyUpdateSlot = custodyUpdateSlot;

      this.metrics?.peerDas.custodyGroupCount.set(targetCustodyGroupCount);
      this.logger.verbose("Updated target custody group count", {
        finalizedEpoch: finalizedCheckpoint.epoch,
        validatorCount: validatorIndices.length,
        targetCustodyGroupCount,
        custodyUpdateSlot,
      });
      this.emitter.emit(ChainEvent.updateTargetCustodyGroupCount, targetCustodyGroupCount);
      this.emitter.emit(ChainEvent.updateStatus);

      // If this write fails, startup records a new slot as the ENR count is higher than the stored one
      await this.db.custodyUpdate.set({
        nodeId: this.custodyConfig.nodeId,
        custodyGroupCount: targetCustodyGroupCount,
        slot: custodyUpdateSlot,
      });
    }
  }

  updateBuilderStatus(clockSlot: Slot): void {
    const executionBuilder = this.executionBuilder;
    if (executionBuilder) {
      const {faultInspectionWindow, allowedFaults} = executionBuilder;
      const slotsPresent = this.forkChoice.getSlotsPresent(clockSlot - faultInspectionWindow);
      const previousStatus = executionBuilder.status;
      const shouldEnable = slotsPresent >= Math.min(faultInspectionWindow - allowedFaults, clockSlot);

      executionBuilder.updateStatus(shouldEnable ? BuilderStatus.enabled : BuilderStatus.circuitBreaker);
      // The status changed we should log
      const status = executionBuilder.status;
      const builderLog = {
        status,
        slotsPresent,
        faultInspectionWindow,
        allowedFaults,
      };
      if (status !== previousStatus) {
        this.logger.info("External builder status updated", builderLog);
      } else {
        this.logger.verbose("External builder status", builderLog);
      }
    }
  }

  async getBlockRewards(block: BeaconBlock<ForkAll> | BlindedBeaconBlock): Promise<rewards.BlockRewards> {
    let preState = this.regen.getPreStateSync(block);

    if (preState === null) {
      throw Error(`Pre-state is unavailable given block's parent root ${toRootHex(block.parentRoot)}`);
    }

    preState = preState.processSlots(block.slot); // Dial preState's slot to block.slot

    const proposerRewards = this.regen.getStateSync(toRootHex(block.stateRoot))?.proposerRewards ?? undefined;

    return preState.computeBlockRewards(block as BeaconBlock | BlindedBeaconBlock, proposerRewards);
  }

  async getAttestationsRewards(
    epoch: Epoch,
    validatorIds?: (ValidatorIndex | string)[]
  ): Promise<{rewards: rewards.AttestationsRewards; executionOptimistic: boolean; finalized: boolean}> {
    // We use end slot of (epoch + 1) to ensure we have seen all attestations. On-time or late. Any late attestation beyond this slot is not considered
    const slot = computeEndSlotAtEpoch(epoch + 1);
    const stateResult = await this.getStateBySlot(slot, {allowRegen: false}); // No regen if state not in cache

    if (stateResult === null) {
      throw Error(`State is unavailable for slot ${slot}`);
    }

    const {executionOptimistic, finalized} = stateResult;
    const stateRoot = toRootHex(stateResult.state.hashTreeRoot());

    const cachedState = this.regen.getStateSync(stateRoot);

    if (cachedState === null) {
      throw Error(`State is not in cache for slot ${slot}`);
    }

    const rewards = await cachedState.computeAttestationsRewards(validatorIds);

    return {rewards, executionOptimistic, finalized};
  }

  async getSyncCommitteeRewards(
    block: BeaconBlock<ForkAll> | BlindedBeaconBlock,
    validatorIds?: (ValidatorIndex | string)[]
  ): Promise<rewards.SyncCommitteeRewards> {
    let preState = this.regen.getPreStateSync(block);

    if (preState === null) {
      throw Error(`Pre-state is unavailable given block's parent root ${toRootHex(block.parentRoot)}`);
    }

    preState = preState.processSlots(block.slot); // Dial preState's slot to block.slot
    if (!isStatePostAltair(preState)) {
      throw new Error("Sync committee rewards are not supported before Altair");
    }

    return preState.computeSyncCommitteeRewards(block as BeaconBlock | BlindedBeaconBlock, validatorIds ?? []);
  }
}
