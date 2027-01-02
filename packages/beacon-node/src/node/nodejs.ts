import {setMaxListeners} from "node:events";
import {PrivateKey} from "@libp2p/interface";
import {Registry} from "prom-client";
import {hasher} from "@chainsafe/persistent-merkle-tree";
import {BeaconApiMethods} from "@lodestar/api/beacon/server";
import {BeaconConfig} from "@lodestar/config";
import type {LoggerNode} from "@lodestar/logger/node";
import {
  init as initNativeMetrics,
  registerLocalValidator as registerNativeLocalValidator,
  scrapeMetrics as scrapeNativeMetrics,
  unregisterLocalValidator as unregisterNativeLocalValidator,
} from "@lodestar/native/metrics";
import {type PubkeyCache} from "@lodestar/native/pubkeys";
import {ZERO_HASH_HEX, isForkPostFulu} from "@lodestar/params";
import {
  IBeaconStateView,
  computeStartSlotAtEpoch,
  isStatePostBellatrix,
  isStatePostGloas,
} from "@lodestar/state-transition";
import {Slot} from "@lodestar/types";
import {byteArrayEquals, defer, sleep, toRootHex} from "@lodestar/utils";
import {ProcessShutdownCallback} from "@lodestar/validator";
import {BeaconRestApiServer, getApi} from "../api/index.js";
import {getDataColumnSidecarsMinEpoch} from "../chain/archiveStore/utils/archiveBlocks.js";
import {RestoredForkChoice, loadPersistedForkChoice} from "../chain/forkChoice/loadPersistedForkChoice.js";
import {ForkChoiceSnapshotStore} from "../chain/forkChoice/snapshotStore.js";
import {BeaconChain, IBeaconChain, initBeaconMetrics} from "../chain/index.js";
import {DbCPStateDatastore} from "../chain/stateCache/datastore/db.js";
import {FileCPStateDatastore} from "../chain/stateCache/datastore/file.js";
import {ValidatorMonitor, createValidatorMonitor} from "../chain/validatorMonitor.js";
import {IBeaconDb} from "../db/index.js";
import {initializeExecutionBuilder, initializeExecutionEngine} from "../execution/index.js";
import {HttpMetricsServer, Metrics, createMetrics, getHttpMetricsServer} from "../metrics/index.js";
import {MonitoringService} from "../monitoring/index.js";
import {Network, getReqRespHandlers} from "../network/index.js";
import {computeNodeIdFromPrivateKey} from "../network/subnets/interface.js";
import {BeaconSync, IBeaconSync} from "../sync/index.js";
import {Clock} from "../util/clock.js";
import {startDeferredVoluntaryExitPublisher} from "./deferredVoluntaryExitPublisher.js";
import {runNodeNotifier} from "./notifier.js";
import {IBeaconNodeOptions} from "./options.js";

export * from "./options.js";

export type BeaconNodeModules = {
  opts: IBeaconNodeOptions;
  config: BeaconConfig;
  db: IBeaconDb;
  metrics: Metrics | null;
  validatorMonitor: ValidatorMonitor | null;
  network: Network;
  chain: IBeaconChain;
  api: BeaconApiMethods;
  sync: IBeaconSync;
  metricsServer: HttpMetricsServer | null;
  monitoring: MonitoringService | null;
  restApi?: BeaconRestApiServer;
  controller?: AbortController;
};

export type BeaconNodeInitModules = {
  opts: IBeaconNodeOptions;
  config: BeaconConfig;
  pubkeyCache: PubkeyCache;
  db: IBeaconDb;
  logger: LoggerNode;
  processShutdownCallback: ProcessShutdownCallback;
  privateKey: PrivateKey;
  dataDir: string;
  dataColumnDir: string;
  peerStoreDir?: string;
  metadataFile?: string;
  anchorState: IBeaconStateView;
  isAnchorStateFinalized: boolean;
  earliestAvailableSlot: Slot;
  metricsRegistries?: Registry[];
};

export enum BeaconNodeStatus {
  started = "started",
  closing = "closing",
  closed = "closed",
}

enum LoggerModule {
  api = "api",
  chain = "chain",
  execution = "execution",
  metrics = "metrics",
  monitoring = "monitoring",
  network = "network",
  /** validator monitor */
  vmon = "vmon",
  rest = "rest",
  sync = "sync",
}

/**
 * Short delay before closing db to give async operations sufficient time to complete
 * and prevent "Database is not open" errors when shutting down beacon node.
 */
const DELAY_BEFORE_CLOSING_DB_MS = 500;

/**
 * The main Beacon Node class.  Contains various components for getting and processing data from the
 * Ethereum Consensus ecosystem as well as systems for getting beacon node metadata.
 */
export class BeaconNode {
  opts: IBeaconNodeOptions;
  config: BeaconConfig;
  db: IBeaconDb;
  metrics: Metrics | null;
  metricsServer: HttpMetricsServer | null;
  monitoring: MonitoringService | null;
  validatorMonitor: ValidatorMonitor | null;
  network: Network;
  chain: IBeaconChain;
  api: BeaconApiMethods;
  restApi?: BeaconRestApiServer;
  sync: IBeaconSync;

  status: BeaconNodeStatus;
  private controller?: AbortController;
  private closePromise: Promise<void> | undefined;

  constructor({
    opts,
    config,
    db,
    metrics,
    metricsServer,
    monitoring,
    validatorMonitor,
    network,
    chain,
    api,
    restApi,
    sync,
    controller,
  }: BeaconNodeModules) {
    this.opts = opts;
    this.config = config;
    this.metrics = metrics;
    this.metricsServer = metricsServer;
    this.monitoring = monitoring;
    this.validatorMonitor = validatorMonitor;
    this.db = db;
    this.chain = chain;
    this.api = api;
    this.restApi = restApi;
    this.network = network;
    this.sync = sync;
    this.controller = controller;

    this.status = BeaconNodeStatus.started;
  }

  /**
   * Initialize a beacon node.  Initializes and `start`s the varied sub-component services of the
   * beacon node
   */
  static async init<T extends BeaconNode = BeaconNode>({
    opts,
    config,
    pubkeyCache,
    db,
    logger,
    processShutdownCallback,
    privateKey,
    dataDir,
    dataColumnDir,
    peerStoreDir,
    metadataFile,
    anchorState,
    isAnchorStateFinalized,
    earliestAvailableSlot,
    metricsRegistries = [],
  }: BeaconNodeInitModules): Promise<T> {
    if (hasher.name !== "hashtree") {
      logger.warn(`hashtree is not supported, using hasher ${hasher.name}`);
    }

    const controller = new AbortController();
    // We set infinity to prevent MaxListenersExceededWarning which get logged when listeners > 10
    // Since it is perfectly fine to have listeners > 10
    setMaxListeners(Infinity, controller.signal);
    const signal = controller.signal;

    let metrics = null;
    if (
      opts.metrics.enabled ||
      // monitoring relies on metrics data
      opts.monitoring.endpoint
    ) {
      if (opts.chain.nativeStateTransition) {
        initNativeMetrics();
      }

      metrics = createMetrics(opts.metrics, anchorState.genesisTime, metricsRegistries, {
        includeStateTransitionMetrics: !opts.chain.nativeStateTransition,
      });
      initBeaconMetrics(metrics, anchorState);
      // Since the db is instantiated before this, metrics must be injected manually afterwards
      db.setMetrics(metrics.db, metrics.flatFileStore);
      signal.addEventListener("abort", metrics.close, {once: true});
    }

    const validatorMonitor =
      opts.metrics.enabled || opts.validatorMonitor.validatorMonitorLogs
        ? createValidatorMonitor(
            metrics?.register ?? null,
            config,
            anchorState.genesisTime,
            logger.child({module: LoggerModule.vmon}),
            opts.validatorMonitor,
            opts.chain.nativeStateTransition
              ? {
                  registerLocalValidator: registerNativeLocalValidator,
                  unregisterLocalValidator: unregisterNativeLocalValidator,
                }
              : null
          )
        : null;

    const clock = new Clock({config, genesisTime: anchorState.genesisTime, signal});

    // Before any lookup into the legacy column buckets, which can be slow until compacted
    const columnsMinEpoch =
      opts.chain.archiveDataEpochs === Infinity
        ? null
        : getDataColumnSidecarsMinEpoch(config, clock.currentEpoch, opts.chain.archiveDataEpochs);
    await db.compactLegacyDataColumns(
      columnsMinEpoch !== null && columnsMinEpoch >= config.FULU_FORK_EPOCH
        ? computeStartSlotAtEpoch(columnsMinEpoch)
        : 0
    );

    await db.init();

    const forkChoiceSnapshotStore = new ForkChoiceSnapshotStore(dataDir);
    let restoredForkChoice: RestoredForkChoice | null = null;
    if (
      opts.chain.ignorePersistedForkChoice ||
      opts.chain.nativeForkChoice ||
      // A start from an unfinalized state deliberately does not resume the previous fork choice
      !isAnchorStateFinalized ||
      // The mock only knows the payload of the anchor state
      opts.executionEngine.mode === "mock"
    ) {
      await forkChoiceSnapshotStore.clear().catch((e) => {
        logger.warn("Failed to remove the persisted fork choice", {}, e);
      });
    } else {
      restoredForkChoice = await loadPersistedForkChoice({
        config,
        forkChoiceOpts: opts.chain,
        store: forkChoiceSnapshotStore,
        cpStateDatastore:
          (opts.chain.nHistoricalStatesFileDataStore ?? true)
            ? new FileCPStateDatastore(dataDir)
            : new DbCPStateDatastore(db),
        db,
        anchorState,
        currentSlot: clock.currentSlot,
        logger: logger.child({module: LoggerModule.chain}),
        metrics,
      });
    }

    // Prune hot db repos
    // TODO: Should this call be awaited?
    await db.pruneHotDb({keepBlobSidecars: restoredForkChoice !== null});

    // Delete deprecated eth1 data to free up disk space for users
    logger.debug("Deleting deprecated eth1 data from database");
    const startTime = Date.now();
    db.deleteDeprecatedEth1Data()
      .then(() => {
        logger.debug("Deleted deprecated eth1 data", {durationMs: Date.now() - startTime});
      })
      .catch((e) => {
        logger.error("Failed to delete deprecated eth1 data", {}, e);
      });

    const monitoring = opts.monitoring.endpoint
      ? new MonitoringService(
          "beacon",
          {...opts.monitoring, endpoint: opts.monitoring.endpoint},
          {register: (metrics as Metrics).register, logger: logger.child({module: LoggerModule.monitoring})}
        )
      : null;

    let executionEngineOpts = opts.executionEngine;
    if (opts.executionEngine.mode === "mock") {
      const latestEth1BlockHash =
        isStatePostBellatrix(anchorState) && anchorState.isExecutionStateType
          ? isStatePostGloas(anchorState)
            ? toRootHex(anchorState.latestBlockHash)
            : toRootHex(anchorState.latestExecutionPayloadHeader.blockHash)
          : undefined;
      executionEngineOpts = {
        ...opts.executionEngine,
        genesisBlockHash: ZERO_HASH_HEX,
        eth1BlockHash: opts.executionEngine.eth1BlockHash ?? latestEth1BlockHash,
        genesisTime: anchorState.genesisTime,
        config,
      };
    }

    const nodeId = computeNodeIdFromPrivateKey(privateKey);
    const storedCustodyUpdate = await db.custodyUpdate.get();
    // Stored data columns only match the custody groups of the node id they were stored for
    const isSameNodeId = storedCustodyUpdate !== null && byteArrayEquals(storedCustodyUpdate.nodeId, nodeId);
    const storedCustodyGroupCount = isSameNodeId ? storedCustodyUpdate.custodyGroupCount : config.CUSTODY_REQUIREMENT;
    // The ENR is only persisted on graceful shutdown, so it may lag behind the stored count
    const initialCustodyGroupCount = Math.max(
      opts.chain.initialCustodyGroupCount ?? config.CUSTODY_REQUIREMENT,
      storedCustodyGroupCount
    );
    const isCustodyIncreased = initialCustodyGroupCount > storedCustodyGroupCount;
    let custodyUpdateSlot = isSameNodeId ? storedCustodyUpdate.slot : 0;
    // Custody raised without a recorded slot, e.g. by a version that did not persist it or by --supernode on restart,
    // or a new node id whose custody columns were never stored
    if (isCustodyIncreased || (storedCustodyUpdate !== null && !isSameNodeId)) {
      // The clock slot is negative before genesis
      const nextSlot = Math.max(clock.currentSlot + 1, 0);
      custodyUpdateSlot = isForkPostFulu(config.getForkName(nextSlot)) ? nextSlot : 0;
    }
    if (isCustodyIncreased || !isSameNodeId) {
      await db.custodyUpdate.set({nodeId, custodyGroupCount: initialCustodyGroupCount, slot: custodyUpdateSlot});
    }

    const chainOpts = {...opts.chain, initialCustodyGroupCount};
    const chain = new BeaconChain(chainOpts, {
      privateKey,
      config,
      clock,
      pubkeyCache,
      dataDir,
      dataColumnDir,
      db,
      dbName: opts.db.name,
      logger: logger.child({module: LoggerModule.chain}),
      processShutdownCallback,
      metrics,
      validatorMonitor,
      anchorState,
      isAnchorStateFinalized,
      earliestAvailableSlot,
      custodyUpdateSlot,
      executionEngine: initializeExecutionEngine(executionEngineOpts, {
        metrics,
        signal,
        logger: logger.child({module: LoggerModule.execution}),
      }),
      executionBuilder: opts.executionBuilder.enabled
        ? initializeExecutionBuilder(opts.executionBuilder, config, metrics, logger)
        : undefined,
      restoredForkChoice,
      builderApiClientOpts: {
        timeout: opts.executionBuilder.timeout,
        bidDeadline: opts.executionBuilder.bidDeadline,
        bidStreaming: opts.executionBuilder.bidStreaming,
        // Sent with all builder api requests, unless the node runs in private mode
        userAgent: opts.executionBuilder.userAgent,
      },
    });

    // Load persisted data from disk to in-memory caches
    await chain.init();

    // Network needs to be initialized before the sync
    // See https://github.com/ChainSafe/lodestar/issues/4543
    const network = await Network.init({
      opts: opts.network,
      config,
      logger: logger.child({module: LoggerModule.network}),
      metrics,
      chain,
      db,
      privateKey,
      peerStoreDir,
      metadataFile,
      getReqRespHandler: getReqRespHandlers({db, chain}),
    });

    const sync = new BeaconSync(opts.sync, {
      config,
      db,
      chain,
      metrics,
      network,
      logger: logger.child({module: LoggerModule.sync}),
    });

    const api = getApi(opts.api, {
      config,
      logger: logger.child({module: LoggerModule.api}),
      db,
      sync,
      network,
      chain,
      metrics,
    });

    // only start server if metrics are explicitly enabled
    const metricsServer = opts.metrics.enabled
      ? await getHttpMetricsServer(opts.metrics, {
          register: (metrics as Metrics).register,
          getOtherMetrics: async () => {
            const otherMetrics = await Promise.all([network.scrapeMetrics(), chain.archiveStore.scrapeMetrics()]);
            if (opts.chain.nativeStateTransition) {
              try {
                otherMetrics.push(scrapeNativeMetrics());
              } catch (e) {
                logger.warn("Failed to scrape native state-transition metrics", {}, e as Error);
              }
            }
            return otherMetrics;
          },
          logger: logger.child({module: LoggerModule.metrics}),
        })
      : null;

    const restApi = new BeaconRestApiServer(opts.api.rest, {
      config,
      logger: logger.child({module: LoggerModule.rest}),
      api,
      metrics: metrics ? metrics.apiRest : null,
    });
    if (opts.api.rest.enabled) {
      await restApi.registerRoutes(opts.api.version);
      await restApi.listen();
    }

    void runNodeNotifier({network, chain, sync, config, logger, signal});

    startDeferredVoluntaryExitPublisher({chain, network, logger, signal});

    return new BeaconNode({
      opts,
      config,
      db,
      metrics,
      metricsServer,
      monitoring,
      validatorMonitor,
      network,
      chain,
      api,
      restApi,
      sync,
      controller,
    }) as T;
  }

  /**
   * Stop beacon node and its sub-components.
   */
  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    const completion = defer<void>();
    this.closePromise = completion.promise;
    this.status = BeaconNodeStatus.closing;
    void this.closeInternal().then(completion.resolve, completion.reject);
    return this.closePromise;
  }

  private async closeInternal(): Promise<void> {
    const errors: unknown[] = [];
    for (const cleanup of [
      () => this.sync.close(),
      () => this.restApi?.close(),
      () => this.network.close(),
      () => this.metricsServer?.close(),
      () => this.monitoring?.close(),
      () => this.chain.persistToDisk(),
      () => this.chain.close(),
      // Abort signal last: close() calls above clear intervals/timeouts so no new
      // operations get scheduled. If we aborted first, a still-pending interval could
      // fire and schedule a new operation after abort, leaving it stuck and delaying shutdown.
      () => this.controller?.abort(),
      () => sleep(DELAY_BEFORE_CLOSING_DB_MS),
      () => this.db.close(),
    ]) {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    this.status = BeaconNodeStatus.closed;
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "Beacon node cleanup failed");
  }
}
