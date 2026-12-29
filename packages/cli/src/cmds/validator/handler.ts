import {setMaxListeners} from "node:events";
import path from "node:path";
import {WireFormat, routes} from "@lodestar/api";
import {
  MonitoringService,
  OrbitDutyTelemetry,
  OtlpEnv,
  OtlpPqTelemetryExporter,
  RegistryMetricCreator,
  TelemetrySession,
  UNKNOWN_DEPLOYMENT_REF,
  collectNodeJSMetrics,
  createPqTelemetryMetrics,
  getHttpMetricsServer,
  logOtelDiagnostics,
  readOtlpEnv,
} from "@lodestar/beacon-node";
import {ChainForkConfig} from "@lodestar/config";
import {LevelDbController} from "@lodestar/db/controller/level";
import {getNodeLogger} from "@lodestar/logger/node";
import {GENESIS_EPOCH} from "@lodestar/params";
import {Logger} from "@lodestar/utils";
import {
  CreateProposalDutyObserver,
  ProcessShutdownCallback,
  SlashingProtection,
  Validator,
  ValidatorProposerConfig,
  defaultOptions,
  getMetrics,
} from "@lodestar/validator";
import {getBeaconConfigFromArgs} from "../../config/index.js";
import {GlobalArgs} from "../../options/index.js";
import {
  YargsError,
  cleanOldLogFiles,
  mkdir,
  onGracefulShutdown,
  parseAdversarialActiveSlots,
  parseFeeRecipient,
  parseLoggerArgs,
  parseProposerConfig,
} from "../../util/index.js";
import {
  parseBuilderBoostFactor,
  parseBuilderGweiAmount,
  parseBuilderMinBid,
  parseBuilderSelection,
  parseBuilderUrls,
} from "../../util/proposerConfig.js";
import {parseTelemetryDeploymentRef, parseTelemetryEvents} from "../../util/telemetry.js";
import {getVersionData} from "../../util/version.js";
import {KeymanagerApi} from "./keymanager/impl.js";
import {IPersistedKeysBackend} from "./keymanager/interface.js";
import {PersistedKeysBackend} from "./keymanager/persistedKeys.js";
import {KeymanagerRestApiServer} from "./keymanager/server.js";
import {IValidatorCliArgs, validatorMetricsDefaultOptions, validatorMonitoringDefaultOptions} from "./options.js";
import {getAccountPaths, getValidatorPaths} from "./paths.js";
import {getSignersFromArgs} from "./signers/index.js";
import {logSigners, warnOrExitNoSigners} from "./signers/logSigners.js";
import {getXmssSignersFromArgs, isXmssKeySourceSet, prepareXmssLeafRecordsFromArgs} from "./signers/xmss.js";

/**
 * Runs a validator client.
 * Set `exitOnShutdown` to false if something else in the process exits it after its own shutdown.
 */
export async function validatorHandler(
  args: IValidatorCliArgs & GlobalArgs,
  {exitOnShutdown = true}: {exitOnShutdown?: boolean} = {}
): Promise<void> {
  const {config, network} = getBeaconConfigFromArgs(args);

  const {doppelgangerProtection} = args;

  const validatorPaths = getValidatorPaths(args, network);
  const accountPaths = getAccountPaths(args, network);

  const defaultLogFilepath = path.join(validatorPaths.dataDir, "validator.log");
  const logger = getNodeLogger(parseLoggerArgs(args, {defaultLogFilepath}, config));
  try {
    cleanOldLogFiles(args, {defaultLogFilepath});
  } catch (e) {
    logger.debug("Not able to delete log files", {}, e as Error);
  }

  const telemetry = getTelemetryFromArgs(args, config, logger);

  const persistedKeysBackend = new PersistedKeysBackend(accountPaths);
  const valProposerConfig = getProposerConfigFromArgs(args, {persistedKeysBackend, accountPaths});

  const {version, commit} = getVersionData();
  logger.info("Lodestar", {network, version, commit});
  if (args.distributed) logger.info("Client is configured to run as part of a distributed validator cluster");
  logger.info("Connecting to LevelDB database", {path: validatorPaths.validatorsDbDir});

  const dbPath = validatorPaths.validatorsDbDir;
  mkdir(dbPath);

  const onGracefulShutdownCbs: (() => Promise<void> | void)[] = [];
  onGracefulShutdown(async () => {
    try {
      for (const cb of onGracefulShutdownCbs) await cb();
      logger.debug("Validator client closed");
    } catch (e) {
      logger.warn("Error closing validator client", {}, e as Error);
      process.exitCode = 1;
    }
    if (exitOnShutdown) {
      // Explicitly exit process due to potential active handles (e.g. EventSource / in-flight HTTP via DVT middleware)
      process.exit(process.exitCode ?? 0);
    }
  }, logger.info.bind(logger));

  // Callback for validator to request forced exit, in case of doppelganger detection
  const processShutdownCallback: ProcessShutdownCallback = (err) => {
    logger.error("Process shutdown requested", {}, err);
    process.kill(process.pid, "SIGINT");
  };

  // This AbortController interrupts various validators ops: genesis req, clients call, clock etc
  const abortController = new AbortController();

  // We set infinity for abort controller used for validator operations,
  // to prevent MaxListenersExceededWarning which get logged when listeners > 10
  // Since it is perfectly fine to have listeners > 10
  setMaxListeners(Infinity, abortController.signal);

  onGracefulShutdownCbs.push(async () => abortController.abort());

  /**
   * For rationale and documentation of how signers are loaded from args and disk,
   * see {@link PersistedKeysBackend} and {@link getSignersFromArgs}
   *
   * Note: local signers are already locked once returned from this function.
   */
  const izarAtGenesis = config.IZAR_FORK_EPOCH === GENESIS_EPOCH;
  let signers =
    izarAtGenesis && isXmssKeySourceSet(args) && !args["pq.insecureInteropKeys"]
      ? []
      : await getSignersFromArgs(args, network, {logger, signal: abortController.signal});

  const db = await LevelDbController.create({name: dbPath}, {metrics: null, logger});
  onGracefulShutdownCbs.push(() => db.close());

  if (isXmssKeySourceSet(args)) {
    const xmssSigners = await getXmssSignersFromArgs(args, config, signers, {
      db,
      logger,
      signal: abortController.signal,
    });
    await prepareXmssLeafRecordsFromArgs(args, xmssSigners, {db, logger});
    // Before an Izar fork a validator signs with its BLS key, after it with the XMSS key it registered, which names it
    // from then on, so both are loaded
    signers = izarAtGenesis ? xmssSigners : [...signers, ...xmssSigners];
  } else if (izarAtGenesis && signers.length > 0) {
    throw new YargsError("Validators sign with XMSS keys on a network that starts at Izar, set --pq.mnemonicFile");
  } else if (config.IZAR_FORK_EPOCH !== Infinity && signers.length > 0) {
    logger.warn("No XMSS keys are loaded, the validators can not sign from the Izar fork on", {
      izarForkEpoch: config.IZAR_FORK_EPOCH,
    });
  }

  // Ensure the validator has at least one key
  if (signers.length === 0) {
    warnOrExitNoSigners(args, logger);
  }

  logSigners(logger, signers);

  const slashingProtection = new SlashingProtection(db);

  // Create metrics registry if metrics are enabled or monitoring endpoint is configured
  // Send version and network data for static registries

  const register = args.metrics || args["monitoring.endpoint"] ? new RegistryMetricCreator() : null;
  const metrics = register && getMetrics(register, {version, commit, network});

  let createProposalDutyObserver: CreateProposalDutyObserver | undefined;
  if (telemetry !== null && register !== null) {
    const {otlpEnv, deploymentRef} = telemetry;
    logOtelDiagnostics(logger, otlpEnv.secrets);
    const telemetryMetrics = createPqTelemetryMetrics(register);
    const session = new TelemetrySession(
      otlpEnv,
      (processId) => new OtlpPqTelemetryExporter(otlpEnv, processId, telemetryMetrics, logger),
      telemetryMetrics,
      logger
    );
    // After the abort, which ends every proposal it observes, and before the metrics server, for the losses its
    // drain counts to be scraped
    onGracefulShutdownCbs.push(() => session.close());
    createProposalDutyObserver = (beaconConfig, clock) =>
      new OrbitDutyTelemetry(
        beaconConfig,
        clock,
        {deploymentRef, clientCommit: version, genesisTime: clock.genesisTime},
        session,
        abortController.signal
      );
    logger.info("Exporting telemetry events", {
      families: "orbit",
      nodeId: otlpEnv.nodeId,
      processId: session.processId,
      protocol: otlpEnv.protocol,
    });
  }

  // Start metrics server if metrics are enabled.
  // Collect NodeJS metrics defined in the Lodestar repo

  if (metrics) {
    const closeMetrics = collectNodeJSMetrics(register);
    onGracefulShutdownCbs.push(() => closeMetrics());

    // only start server if metrics are explicitly enabled
    if (args.metrics) {
      const port = args["metrics.port"] ?? validatorMetricsDefaultOptions.port;
      const address = args["metrics.address"] ?? validatorMetricsDefaultOptions.address;
      const metricsServer = await getHttpMetricsServer({port, address}, {register, logger});

      onGracefulShutdownCbs.push(() => metricsServer.close());
    }
  }

  if (args["monitoring.endpoint"]) {
    const {interval, initialDelay, requestTimeout, collectSystemStats} = validatorMonitoringDefaultOptions;

    const monitoring = new MonitoringService(
      "validator",
      {
        endpoint: args["monitoring.endpoint"],
        interval: args["monitoring.interval"] ?? interval,
        initialDelay: args["monitoring.initialDelay"] ?? initialDelay,
        requestTimeout: args["monitoring.requestTimeout"] ?? requestTimeout,
        collectSystemStats: args["monitoring.collectSystemStats"] ?? collectSystemStats,
      },
      {register: register as RegistryMetricCreator, logger}
    );

    onGracefulShutdownCbs.push(() => monitoring.close());
  }

  // This promise resolves once genesis is available.
  // It will wait for genesis, so this promise can be potentially very long

  const validator = await Validator.initializeFromBeaconNode(
    {
      db,
      config,
      slashingProtection,
      api: {
        clientOrUrls: args.beaconNodes,
        globalInit: {
          requestWireFormat: parseWireFormat(args, "http.requestWireFormat"),
          responseWireFormat: parseWireFormat(args, "http.responseWireFormat"),
          timeoutMs: args["http.requestTimeout"],
          headers: {"User-Agent": `Lodestar/${version}`},
        },
      },
      logger,
      processShutdownCallback,
      signers,
      abortController,
      doppelgangerProtection,
      afterBlockDelaySlotFraction: args.afterBlockDelaySlotFraction,
      scAfterBlockDelaySlotFraction: args.scAfterBlockDelaySlotFraction,
      valProposerConfig,
      distributed: args.distributed,
      broadcastValidation: parseBroadcastValidation(args.broadcastValidation),
      blindedLocal: args.blindedLocal,
      payloadLocal: args.payloadLocal,
      adversarialActiveSlots: parseAdversarialActiveSlots(args["adversarial.activeSlots"]),
      adversarialEquivocateBlockProposal: args["adversarial.equivocate.blockProposal"],
      adversarialEquivocateSelfBuilt: args["adversarial.equivocate.selfBuilt"],
      adversarialEquivocateBuilderBlockPeersBps: args["adversarial.equivocate.builderBlockPeersBps"],
      adversarialEquivocateBlockCount: args["adversarial.equivocate.blockCount"],
      adversarialEquivocateRevealSiblingPayloads: args["adversarial.equivocate.revealSiblingPayloads"],
      adversarialWithholdExecutionPayload: args["adversarial.withhold.executionPayload"],
      adversarialDelayExecutionPayload: args["adversarial.delay.executionPayload"],
      adversarialDelayExecutionPayloadBps: args["adversarial.delay.executionPayloadBps"],
      adversarialDelayBlockBps: args["adversarial.delay.blockBps"],
      adversarialPtcAttestAtDeadline: args["adversarial.ptc.attestAtDeadline"],
      adversarialPtcVote: args["adversarial.ptc.vote"],
      externalSigner: {
        urls: args["externalSigner.urls"],
        fetch: args["externalSigner.fetch"],
        fetchInterval: args["externalSigner.fetchInterval"],
      },
      clock: {
        // We don't wanna skip slots if slot processing takes longer than slot duration
        // in a distributed setup as delays might get caused by hanging HTTP requests
        // due to DVT middleware not reaching the signature threshold
        skipSlots: args["clock.skipSlots"] ?? !args.distributed,
      },
      createProposalDutyObserver,
    },
    metrics
  );

  onGracefulShutdownCbs.push(() => validator.close());

  // Start keymanager API backend
  // Only if keymanagerEnabled flag is set to true
  if (args.keymanager) {
    // if proposerSettingsFile provided disable the key proposerConfigWrite in keymanager
    const proposerConfigWriteDisabled = args.proposerSettingsFile !== undefined;
    if (proposerConfigWriteDisabled) {
      logger.warn(
        "Proposer data updates (feeRecipient/gasLimit etc) will not be available via Keymanager API as proposerSettingsFile has been set"
      );
    }

    const keymanagerApi = new KeymanagerApi(
      validator,
      persistedKeysBackend,
      abortController.signal,
      proposerConfigWriteDisabled,
      args.allowDangerousTrustedPayments
    );
    const keymanagerServer = new KeymanagerRestApiServer(
      {
        address: args["keymanager.address"],
        port: args["keymanager.port"],
        cors: args["keymanager.cors"],
        isAuthEnabled: args["keymanager.auth"],
        headerLimit: args["keymanager.headerLimit"],
        bodyLimit: args["keymanager.bodyLimit"],
        stacktraces: args["keymanager.stacktraces"],
        tokenFile: args["keymanager.tokenFile"],
        tokenDir: dbPath,
      },
      {config, logger, api: keymanagerApi, metrics: metrics ? metrics.keymanagerApiRest : null}
    );
    onGracefulShutdownCbs.push(() => keymanagerServer.close());
    await keymanagerServer.listen();
  }
}

/**
 * The exporter configuration of the measurement events the args select, null for none. The validator client
 * emits only those of `orbit`, its proposal duties.
 */
export function getTelemetryFromArgs(
  args: Pick<IValidatorCliArgs, "telemetryEvents" | "telemetryDeploymentRef" | "metrics">,
  config: ChainForkConfig,
  logger: Logger,
  env: NodeJS.ProcessEnv = process.env
): {otlpEnv: OtlpEnv; deploymentRef: string} | null {
  if (args.telemetryEvents === undefined) {
    if (args.telemetryDeploymentRef !== undefined) {
      throw new YargsError("--telemetry-deployment-ref needs --telemetry-events");
    }
    return null;
  }
  parseTelemetryEvents(args.telemetryEvents, ["orbit"] as const);
  if (!args.metrics) {
    throw new YargsError("--telemetry-events needs --metrics, which exposes the loss accounting of its events");
  }
  const deploymentRef = parseTelemetryDeploymentRef(args.telemetryDeploymentRef) ?? UNKNOWN_DEPLOYMENT_REF;
  if (config.IZAR_FORK_EPOCH === Infinity) {
    logger.warn("Ignoring telemetry event family orbit, the network schedules no Izar fork", {selector: "orbit"});
    return null;
  }
  return {otlpEnv: readOtlpEnv(env, "lodestar-vc"), deploymentRef};
}

function getProposerConfigFromArgs(
  args: IValidatorCliArgs,
  {
    persistedKeysBackend,
    accountPaths,
  }: {persistedKeysBackend: IPersistedKeysBackend; accountPaths: {proposerDir: string}}
): ValidatorProposerConfig {
  const {defaultGasLimit} = args;
  if (defaultGasLimit !== undefined && (!Number.isSafeInteger(defaultGasLimit) || defaultGasLimit <= 0)) {
    throw new YargsError("defaultGasLimit must be a positive integer");
  }

  const defaultConfig = {
    graffiti: args.graffiti,
    strictFeeRecipientCheck: args.strictFeeRecipientCheck,
    feeRecipient: args.suggestedFeeRecipient ? parseFeeRecipient(args.suggestedFeeRecipient) : undefined,
    builder: {
      gasLimit: defaultGasLimit,
      selection: parseBuilderSelection(
        args["builder.selection"] ?? (args.builder ? defaultOptions.builderAliasSelection : undefined)
      ),
      boostFactor: parseBuilderBoostFactor(args["builder.boostFactor"]),
      minBid: parseBuilderMinBid(args["builder.minBid"]),
      maxExecutionPayment: parseBuilderGweiAmount(args["builder.maxExecutionPayment"]),
      builders: parseBuilderUrls(args["builder.urls"]),
    },
  };

  let valProposerConfig: ValidatorProposerConfig;
  const proposerConfigFromKeymanager = persistedKeysBackend.readProposerConfigs();

  if (Object.keys(proposerConfigFromKeymanager).length > 0) {
    // from persistedBackend
    if (args.proposerSettingsFile) {
      throw new YargsError(
        `Cannot accept --proposerSettingsFile since it conflicts with proposer configs previously persisted via the keymanager api. Delete directory ${accountPaths.proposerDir} to discard them`
      );
    }
    valProposerConfig = {proposerConfig: proposerConfigFromKeymanager, defaultConfig};
  } else {
    // from Proposer Settings File
    if (args.proposerSettingsFile) {
      // parseProposerConfig will override the defaults with the arg created defaultConfig
      valProposerConfig = parseProposerConfig(args.proposerSettingsFile, defaultConfig);
    } else {
      valProposerConfig = {defaultConfig} as ValidatorProposerConfig;
    }
  }

  // Trusted execution payments are only backed by the builder's promise to pay, require an
  // explicit opt-in before any configuration source can set a max execution payment above 0
  if (args.allowDangerousTrustedPayments !== true) {
    const configs = [valProposerConfig.defaultConfig, ...Object.values(valProposerConfig.proposerConfig ?? {})];
    const hasTrustedPayment = configs.some(
      (config) =>
        (config.builder?.maxExecutionPayment ?? 0n) > 0n ||
        (config.builder?.builders ?? []).some((entry) => (entry.maxExecutionPayment ?? 0n) > 0n)
    );
    if (hasTrustedPayment) {
      throw new YargsError(
        "Configuring a builder max execution payment above 0 requires --allowDangerousTrustedPayments"
      );
    }
  }

  const configs = [valProposerConfig.defaultConfig, ...Object.values(valProposerConfig.proposerConfig ?? {})];
  if (
    configs.some(
      (config) =>
        config.builder?.selection === routes.validator.BuilderSelection.ExecutionOnly &&
        (config.builder.builders ?? []).length > 0
    )
  ) {
    throw new YargsError("Builder selection executiononly can not be combined with builders");
  }

  return valProposerConfig;
}

function parseBroadcastValidation(broadcastValidation?: string): routes.beacon.BroadcastValidation | undefined {
  if (broadcastValidation) {
    switch (broadcastValidation) {
      case "gossip":
      case "consensus":
      case "consensus_and_equivocation":
        break;
      default:
        throw new YargsError("Invalid input for broadcastValidation, check help");
    }
  }

  return broadcastValidation as routes.beacon.BroadcastValidation;
}

function parseWireFormat(args: IValidatorCliArgs, key: keyof IValidatorCliArgs): WireFormat | undefined {
  const wireFormat = args[key];

  if (wireFormat !== undefined) {
    switch (wireFormat) {
      case WireFormat.json:
      case WireFormat.ssz:
        break;
      default:
        throw new YargsError(`Invalid input for ${key}, must be one of "${WireFormat.json}" or "${WireFormat.ssz}"`);
    }
  }

  return wireFormat;
}
