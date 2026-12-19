import path from "node:path";
import {getHeapStatistics} from "node:v8";
import {SignableENR} from "@chainsafe/enr";
import {hasher} from "@chainsafe/persistent-merkle-tree";
import {
  BLOCK_PRODUCTION_RACE_CUTOFF_GLOAS_BPS,
  BUILDER_BID_LAG_BUFFER_MS,
  BeaconDb,
  BeaconNode,
} from "@lodestar/beacon-node";
import {ChainForkConfig} from "@lodestar/config";
import {LevelDbController} from "@lodestar/db/controller/level";
import {LoggerNode, getNodeLogger} from "@lodestar/logger/node";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ACTIVE_PRESET, PresetName, SLOTS_PER_EPOCH, isForkPostGloas} from "@lodestar/params";
import {ErrorAborted, bytesToInt, formatBytes} from "@lodestar/utils";
import {ProcessShutdownCallback} from "@lodestar/validator";
import {BeaconNodeOptions, getBeaconConfigFromArgs} from "../../config/index.js";
import {getNetworkBootnodes, isKnownNetworkName, readBootnodes} from "../../networks/index.js";
import {parseVoteSlotsArg} from "../../options/beaconNodeOptions/chain.js";
import {GlobalArgs, parseBeaconNodeArgs} from "../../options/index.js";
import {LogArgs} from "../../options/logOptions.js";
import {
  YargsError,
  cleanOldLogFiles,
  mkdir,
  onGracefulShutdown,
  parseLoggerArgs,
  pruneOldFilesInDir,
  writeFile600Perm,
} from "../../util/index.js";
import {getVersionData} from "../../util/version.js";
import {initBeaconState} from "./initBeaconState.js";
import {initPrivateKeyAndEnr} from "./initPeerIdAndEnr.js";
import {BeaconArgs} from "./options.js";
import {getBeaconPaths} from "./paths.js";
import {savePubkeysFile} from "./pubkeysFile.js";

const DEFAULT_RETENTION_SSZ_OBJECTS_HOURS = 15 * 24;
const HOURS_TO_MS = 3600 * 1000;
const EIGHT_GB = 8 * 1024 * 1024 * 1024;

/**
 * Runs a beacon node.
 */
export async function beaconHandler(args: BeaconArgs & GlobalArgs): Promise<void> {
  const {config, options, beaconPaths, network, version, commit, privateKey, logger} = await beaconHandlerInit(args);

  if (hasher.name !== "hashtree") {
    logger.warn(`hashtree is not supported, using hasher ${hasher.name}`);
  }

  const heapSizeLimit = getHeapStatistics().heap_size_limit;
  if (heapSizeLimit < EIGHT_GB) {
    logger.warn(
      `Node.js heap size limit is too low at ${formatBytes(heapSizeLimit)}, consider increasing it to at least ${formatBytes(EIGHT_GB)}. See https://chainsafe.github.io/lodestar/faqs/#running-a-beacon-node for more details.`
    );
  }

  // initialize directories
  mkdir(beaconPaths.dataDir);
  mkdir(beaconPaths.beaconDir);
  mkdir(beaconPaths.dbDir);

  const abortController = new AbortController();

  logger.info("Lodestar", {network, version, commit});
  // Callback for beacon to request forced exit, for e.g. in case of irrecoverable
  // forkchoice errors
  const processShutdownCallback: ProcessShutdownCallback = (err) => {
    process.exitCode = 1;
    logger.error("Process shutdown requested", {}, err);
    process.kill(process.pid, "SIGINT");
  };

  if (ACTIVE_PRESET === PresetName.minimal) logger.info("ACTIVE_PRESET == minimal preset");

  const db = new BeaconDb(config, await LevelDbController.create(options.db, {metrics: null, logger}), {
    dataColumnDir: beaconPaths.dataColumnDir,
    logger,
  });
  logger.info("Connected to LevelDB database", {path: options.db.name});

  // BeaconNode setup
  try {
    const {
      anchorState,
      config: beaconConfig,
      isFinalized,
      earliestAvailableSlot,
    } = await initBeaconState(args, beaconPaths.dataDir, beaconPaths.pubkeysFile, config, db, logger);

    const node = await BeaconNode.init({
      opts: options,
      config: beaconConfig,
      pubkeyCache,
      db,
      logger,
      processShutdownCallback,
      privateKey,
      dataDir: beaconPaths.dataDir,
      dataColumnDir: beaconPaths.dataColumnDir,
      peerStoreDir: beaconPaths.peerStoreDir,
      metadataFile: args.persistNetworkIdentity ? path.join(beaconPaths.beaconDir, "metadata.json") : undefined,
      anchorState,
      isAnchorStateFinalized: isFinalized,
      earliestAvailableSlot,
    });

    // dev debug option to have access to the BN instance
    if (args.attachToGlobalThis) {
      (globalThis as unknown as {bn: BeaconNode}).bn = node;
    }

    // Prune invalid SSZ objects every interval
    const {persistInvalidSszObjectsDir, persistInvalidSszObjects} = options.chain;
    const pruneInvalidSSZObjectsInterval =
      persistInvalidSszObjectsDir && persistInvalidSszObjects
        ? setInterval(() => {
            try {
              const deletedFileCount = pruneOldFilesInDir(
                persistInvalidSszObjectsDir,
                (args.persistInvalidSszObjectsRetentionHours ?? DEFAULT_RETENTION_SSZ_OBJECTS_HOURS) * HOURS_TO_MS
              );
              logger.info("Pruned invalid SSZ objects", {deletedFileCount});
            } catch (e) {
              logger.warn("Error pruning invalid SSZ objects", {persistInvalidSszObjectsDir}, e as Error);
            }
            // Run every ~1 hour
          }, HOURS_TO_MS)
        : null;

    // Intercept SIGINT signal, to perform final ops before exiting
    onGracefulShutdown(async () => {
      if (args.persistNetworkIdentity) {
        try {
          const networkIdentity = await node.network.getNetworkIdentity();
          const enrPath = path.join(beaconPaths.beaconDir, "enr");
          writeFile600Perm(enrPath, networkIdentity.enr);
        } catch (e) {
          logger.warn("Unable to persist enr", {}, e as Error);
        }
      }
      abortController.abort();

      if (pruneInvalidSSZObjectsInterval !== null) {
        clearInterval(pruneInvalidSSZObjectsInterval);
      }
    }, logger.info.bind(logger));

    abortController.signal.addEventListener(
      "abort",
      async () => {
        try {
          await node.close();
          logger.debug("Beacon node closed");
        } catch (e) {
          // If we start from unfinalized state, we don't have checkpoint state so there is this error
          // "No state in cache for finalized checkpoint state epoch"
          // The logger prints only the message and stack of an AggregateError, not its causes
          for (const error of e instanceof AggregateError ? e.errors : [e]) {
            logger.warn("Error closing beacon node", {}, error as Error);
          }
          process.exitCode = 1;
        }
        savePubkeysFile(pubkeyCache, beaconPaths.pubkeysFile, logger);
        // Explicitly exit process due to potential active handles
        process.exit(process.exitCode ?? 0);
      },
      {once: true}
    );
  } catch (e) {
    await db.close();

    if (e instanceof ErrorAborted) {
      logger.info(e.message); // Let the user know the abort was received but don't print as error
    } else {
      throw e;
    }
  }
}

/** Separate function to simplify unit testing of options merging */
export async function beaconHandlerInit(args: BeaconArgs & GlobalArgs) {
  const {config, network} = getBeaconConfigFromArgs(args);

  const beaconNodeOptions = new BeaconNodeOptions(parseBeaconNodeArgs(args));

  const {version, commit} = getVersionData();
  const beaconPaths = getBeaconPaths(args, network);
  // TODO: Rename db.name to db.path or db.location
  beaconNodeOptions.set({db: {name: beaconPaths.dbDir}});
  beaconNodeOptions.set({
    chain: {
      validatorMonitorLogs: args.validatorMonitorLogs,
      persistInvalidSszObjectsDir: beaconPaths.persistInvalidSszObjectsDir,
      persistOrphanedBlocksDir: beaconPaths.persistOrphanedBlocksDir,
    },
  });
  // An observer sees every committee
  if (args.pqMeasurement) beaconNodeOptions.set({network: {subscribeAllSubnets: true}});
  if (args.pqTimingOutput || args.pqMeasurement) {
    beaconNodeOptions.set({
      chain: {
        pqTiming: {
          output: args.pqTimingOutput ?? path.join(beaconPaths.dataDir, "pq-timing"),
          observer: args.pqMeasurement === true,
          version,
        },
      },
    });
  }
  if (args.telemetryEvents !== undefined) {
    if (Array.isArray(args.telemetryEvents)) {
      throw new YargsError("--telemetry-events may be given once");
    }
    const families = new Set<"pq" | "cl" | "cl-ptc" | "cl-attestation">();
    for (const family of args.telemetryEvents.split(",")) {
      if (family !== "pq" && family !== "cl" && family !== "cl-ptc" && family !== "cl-attestation") {
        throw new YargsError(
          `Unknown telemetry event family '${family}': pq, cl, cl-ptc and cl-attestation are supported`
        );
      }
      families.add(family);
    }
    beaconNodeOptions.set({
      chain: {
        telemetry: {
          version,
          families: Array.from(families),
          ptcSlotPositions: parseVoteSlotsArg(
            args.telemetryPtcSlots,
            "telemetry-ptc-slots",
            families.has("cl-ptc"),
            SLOTS_PER_EPOCH
          ),
          attestationSlotPositions: parseVoteSlotsArg(
            args.telemetryAttestationSlots,
            "telemetry-attestation-slots",
            families.has("cl-attestation"),
            SLOTS_PER_EPOCH
          ),
        },
      },
    });
  } else if (args.telemetryPtcSlots !== undefined || args.telemetryAttestationSlots !== undefined) {
    throw new YargsError(
      "--telemetry-ptc-slots and --telemetry-attestation-slots need their family in --telemetry-events"
    );
  }
  // Add metrics metadata to show versioning + network info in Prometheus + Grafana
  beaconNodeOptions.set({metrics: {metadata: {version, commit, network}}});
  // Add detailed version string for API node/version endpoint
  beaconNodeOptions.set({api: {commit, version}});

  const logger = initLogger(args, beaconPaths.dataDir, config);
  const {privateKey, enr} = await initPrivateKeyAndEnr(args, beaconPaths.beaconDir, logger);

  if (args.discv5 !== false) {
    // Inject ENR to beacon options
    beaconNodeOptions.set({network: {discv5: {enr: enr.encodeTxt(), config: {enrUpdate: !enr.ip && !enr.ip6}}}});

    // Combine bootnodes from different sources
    const bootnodes = (beaconNodeOptions.get().network?.discv5?.bootEnrs ?? []).concat(
      args.bootnodesFile ? readBootnodes(args.bootnodesFile) : [],
      isKnownNetworkName(network) ? await getNetworkBootnodes(network) : []
    );
    // Deduplicate and set combined bootnodes
    beaconNodeOptions.set({network: {discv5: {bootEnrs: [...new Set(bootnodes)]}}});
  }

  beaconNodeOptions.set({chain: {initialCustodyGroupCount: getInitialCustodyGroupCount(args, config, logger, enr)}});

  if (args.disableLightClientServer) {
    beaconNodeOptions.set({chain: {disableLightClientServer: true}});
  }

  if (args.private) {
    beaconNodeOptions.set({network: {private: true}, api: {private: true}});
  } else {
    const versionStr = `Lodestar/${version}`;
    const advertiseVersion = network !== "mainnet";
    beaconNodeOptions.set({network: {version, advertiseVersion}});
    // Add User-Agent header to all builder requests
    beaconNodeOptions.set({executionBuilder: {userAgent: versionStr}});
    // Set jwt version with version string
    beaconNodeOptions.set({executionEngine: {jwtVersion: versionStr}});
    // Set commit and version for ClientVersion
    beaconNodeOptions.set({executionEngine: {commit, version}});
  }

  // Render final options
  const options = beaconNodeOptions.getWithDefaults();

  if (!options.chain.nativeStateTransition && config.IZAR_FORK_EPOCH !== Infinity) {
    throw Error("Izar is not supported by the JS state transition, remove --chain.nativeStateTransition=false");
  }

  // Bids received up to the deadline plus the lag buffer must still have a chance to win the block
  // production race, otherwise the local block is selected at the race cutoff before any bid.
  // Only enforced on an explicitly configured deadline, the default is used as is on short slots
  const bidDeadline = args["builder.bidDeadline"];
  if (bidDeadline !== undefined) {
    for (const {name: fork, epoch} of config.forksAscendingEpochOrder) {
      const raceCutoffMs = config.getSlotComponentDurationMs(fork, BLOCK_PRODUCTION_RACE_CUTOFF_GLOAS_BPS);
      if (isForkPostGloas(fork) && epoch !== Infinity && bidDeadline + BUILDER_BID_LAG_BUFFER_MS >= raceCutoffMs) {
        throw Error(
          `--builder.bidDeadline of ${bidDeadline}ms must be below ${raceCutoffMs - BUILDER_BID_LAG_BUFFER_MS}ms for fork ${fork}`
        );
      }
    }
  }

  return {config, options, beaconPaths, network, version, commit, privateKey, logger};
}

export function initLogger(
  args: LogArgs & Pick<GlobalArgs, "dataDir">,
  dataDir: string,
  config: ChainForkConfig,
  fileName = "beacon.log"
): LoggerNode {
  const defaultLogFilepath = path.join(dataDir, fileName);
  const logger = getNodeLogger(parseLoggerArgs(args, {defaultLogFilepath}, config));
  try {
    cleanOldLogFiles(args, {defaultLogFilepath});
  } catch (e) {
    logger.debug("Not able to delete log files", {}, e as Error);
  }

  return logger;
}

function getInitialCustodyGroupCount(
  args: BeaconArgs & GlobalArgs,
  config: ChainForkConfig,
  logger: LoggerNode,
  enr: SignableENR
): number {
  if (args.supernode) {
    return config.NUMBER_OF_CUSTODY_GROUPS;
  }

  const enrCgcBytes = enr.kvs.get("cgc");
  const enrCgc = enrCgcBytes != null ? bytesToInt(enrCgcBytes, "be") : 0;

  if (args.semiSupernode) {
    const semiSupernodeCgc = Math.floor(config.NUMBER_OF_CUSTODY_GROUPS / 2);
    if (enrCgc > semiSupernodeCgc) {
      logger.warn(
        `Reducing custody requirements is not supported, will continue to use custody group count of ${enrCgc}`
      );
    }
    return Math.max(enrCgc, semiSupernodeCgc);
  }

  return Math.max(enrCgc, config.CUSTODY_REQUIREMENT);
}
