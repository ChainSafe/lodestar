import {WireFormat, defaultInit} from "@lodestar/api";
import {CliCommandOptions} from "@lodestar/utils";
import {defaultOptions} from "@lodestar/validator";
import {coerceCors, enabledAllBashFriendly} from "../../options/beaconNodeOptions/api.js";
import {LogArgs, logOptions} from "../../options/logOptions.js";
import {YargsError, ensure0xPrefix, parseRange} from "../../util/index.js";
import {keymanagerRestApiServerOptsDefault} from "./keymanager/server.js";
import {defaultAccountPaths, defaultValidatorPaths} from "./paths.js";

export type AccountValidatorArgs = {
  keystoresDir?: string;
  secretsDir?: string;
  remoteKeysDir?: string;
  proposerDir?: string;
};

export const validatorMetricsDefaultOptions = {
  enabled: false,
  port: 5064,
  address: "127.0.0.1",
};

export const validatorMonitoringDefaultOptions = {
  interval: 60_000,
  initialDelay: 30_000,
  requestTimeout: 10_000,
  collectSystemStats: false,
};

// Defined as variable to not set yargs.default to an array
export const DEFAULT_BEACON_NODE_URL = "";

export type IValidatorCliArgs = AccountValidatorArgs &
  KeymanagerArgs &
  LogArgs & {
    validatorsDbDir?: string;
    beaconNodes: string[];
    force?: boolean;
    graffiti?: string;
    afterBlockDelaySlotFraction?: number;
    scAfterBlockDelaySlotFraction?: number;
    suggestedFeeRecipient?: string;
    proposerSettingsFile?: string;
    strictFeeRecipientCheck?: boolean;
    doppelgangerProtection?: boolean;
    defaultGasLimit?: number;

    builder?: boolean;
    "builder.selection"?: string;
    "builder.boostFactor"?: string;
    "builder.minBid"?: string;
    "builder.urls"?: string[];
    "builder.maxExecutionPayment"?: string;
    allowDangerousTrustedPayments?: boolean;

    broadcastValidation?: string;
    blindedLocal?: boolean;
    payloadLocal?: boolean;
    "adversarial.activeSlots"?: string;
    "adversarial.equivocate.blockProposal"?: boolean;
    "adversarial.equivocate.selfBuilt"?: boolean;
    "adversarial.equivocate.builderBlockPeersBps"?: number;
    "adversarial.equivocate.blockCount"?: number;
    "adversarial.equivocate.revealSiblingPayloads"?: boolean;
    "adversarial.withhold.executionPayload"?: boolean;
    "adversarial.delay.executionPayload"?: boolean;
    "adversarial.delay.executionPayloadBps"?: number;
    "adversarial.delay.blockBps"?: number;
    "adversarial.ptc.attestAtDeadline"?: boolean;
    "adversarial.ptc.vote"?: "flip" | "silent";

    importKeystores?: string[];
    importKeystoresPassword?: string;
    disableKeystoresThreadPool?: boolean;

    "http.requestWireFormat"?: string;
    "http.responseWireFormat"?: string;
    "http.requestTimeout"?: number;

    "clock.skipSlots"?: boolean;

    "externalSigner.urls"?: string[];
    "externalSigner.pubkeys"?: string[];
    "externalSigner.fetch"?: boolean;
    "externalSigner.fetchInterval"?: number;

    distributed?: boolean;

    interopIndexes?: number[];
    fromMnemonic?: string;
    mnemonicIndexes?: number[];

    "pq.mnemonicFile"?: string;
    "pq.accounts"?: number[];
    "pq.keystoresDir"?: string;
    "pq.secretsDir"?: string;
    "pq.xmssLeaves"?: string;
    "pq.vrfSlots"?: string;
    "pq.xmssCacheUrl"?: string;
    "pq.vrfStateUrl"?: string;
    "pq.initLeafRecords"?: boolean;
    "pq.minLeaf"?: number;
    "pq.insecureInteropKeys"?: boolean;

    metrics?: boolean;
    "metrics.port"?: number;
    "metrics.address"?: string;

    telemetryEvents?: string;
    telemetryDeploymentRef?: string;

    "monitoring.endpoint"?: string;
    "monitoring.interval"?: number;
    "monitoring.initialDelay"?: number;
    "monitoring.requestTimeout"?: number;
    "monitoring.collectSystemStats"?: boolean;
  };

export type KeymanagerArgs = {
  keymanager?: boolean;
  "keymanager.auth"?: boolean;
  "keymanager.tokenFile"?: string;
  "keymanager.port"?: number;
  "keymanager.address"?: string;
  "keymanager.cors"?: string;
  "keymanager.headerLimit"?: number;
  "keymanager.bodyLimit"?: number;
  "keymanager.stacktraces"?: boolean;
};

export const keymanagerOptions: CliCommandOptions<KeymanagerArgs> = {
  keymanager: {
    type: "boolean",
    description: "Enable key manager API server",
    default: false,
    group: "keymanager",
  },
  "keymanager.auth": {
    alias: ["keymanager.authEnabled"],
    type: "boolean",
    description: "Enable token bearer authentication for key manager API server",
    default: true,
    group: "keymanager",
  },
  "keymanager.tokenFile": {
    alias: ["tokenFile"],
    type: "string",
    description: "Path to file containing bearer token used for key manager API authentication",
    group: "keymanager",
  },
  "keymanager.port": {
    type: "number",
    description: "Set port for key manager API",
    defaultDescription: String(keymanagerRestApiServerOptsDefault.port),
    group: "keymanager",
  },
  "keymanager.address": {
    type: "string",
    description: "Set host for key manager API",
    defaultDescription: keymanagerRestApiServerOptsDefault.address,
    group: "keymanager",
  },
  "keymanager.cors": {
    type: "string",
    description: `Configures the Access-Control-Allow-Origin CORS header for key manager API. Use '${enabledAllBashFriendly}' to allow all origins`,
    defaultDescription: keymanagerRestApiServerOptsDefault.cors,
    group: "keymanager",
    coerce: coerceCors,
  },
  "keymanager.headerLimit": {
    hidden: true,
    type: "number",
    description: "Defines the maximum length of request headers, in bytes, the server is allowed to accept",
  },
  "keymanager.bodyLimit": {
    hidden: true,
    type: "number",
    description: "Defines the maximum payload, in bytes, the server is allowed to accept",
  },
  "keymanager.stacktraces": {
    hidden: true,
    type: "boolean",
    description: "Return stacktraces in HTTP error responses",
  },
};

export const validatorOptions: CliCommandOptions<IValidatorCliArgs> = {
  ...logOptions,
  ...keymanagerOptions,

  keystoresDir: {
    hidden: true,
    description: "Directory for storing validator keystores.",
    defaultDescription: defaultAccountPaths.keystoresDir,
    type: "string",
  },

  secretsDir: {
    hidden: true,
    description: "Directory for storing validator keystore secrets.",
    defaultDescription: defaultAccountPaths.secretsDir,
    type: "string",
  },

  remoteKeysDir: {
    hidden: true,
    description: "Directory for storing validator remote key definitions.",
    defaultDescription: defaultAccountPaths.keystoresDir,
    type: "string",
  },

  proposerDir: {
    hidden: true,
    description: "Directory for storing keymanager's proposer configs for validators",
    defaultDescription: defaultAccountPaths.proposerDir,
    type: "string",
  },

  validatorsDbDir: {
    hidden: true,
    description: "Data directory for validator databases.",
    defaultDescription: defaultValidatorPaths.validatorsDbDir,
    type: "string",
  },

  beaconNodes: {
    description: "Addresses to connect to BeaconNode",
    default: ["http://127.0.0.1:9596"],
    type: "array",
    string: true,
    coerce: (urls: string[]): string[] =>
      // Parse ["url1,url2"] to ["url1", "url2"]
      urls.flatMap((item) => item.split(",")),
    alias: ["server"], // for backwards compatibility
  },

  force: {
    description: "Open validators even if there's a lockfile. Use with caution",
    type: "boolean",
  },

  graffiti: {
    description: "Specify your custom graffiti to be included in blocks (plain UTF8 text, 32 characters max)",
    type: "string",
  },

  afterBlockDelaySlotFraction: {
    hidden: true,
    description:
      "Delay before publishing attestations if block comes early, as a fraction of SLOT_DURATION_MS (value is from 0 inclusive to 1 exclusive)",
    type: "number",
  },

  scAfterBlockDelaySlotFraction: {
    hidden: true,
    description:
      "Delay before publishing SyncCommitteeSignature if block comes early, as a fraction of SLOT_DURATION_MS (value is from 0 inclusive to 1 exclusive)",
    type: "number",
  },

  proposerSettingsFile: {
    description:
      "A yaml file to specify detailed default and per validator public key customized proposer configs. PS: This feature and its format is in alpha and subject to change",
    type: "string",
  },

  suggestedFeeRecipient: {
    description:
      "Specify fee recipient default for collecting the EL block fees and rewards (a hex string representing 20 bytes address: ^0x[a-fA-F0-9]{40}$). It would be possible (WIP) to override this per validator key using config or key manager API. Only used post merge.",
    defaultDescription: defaultOptions.suggestedFeeRecipient,
    type: "string",
  },

  strictFeeRecipientCheck: {
    description:
      "Enable strict checking of the validator's `feeRecipient` with the one returned by engine. The validator client checks a configured `feeRecipient` before signing regardless of this flag",
    type: "boolean",
  },

  defaultGasLimit: {
    description:
      "Override the gas limit preference sent to the engine/builder. If unset, the network GAS_LIMIT_SCHEDULE is evaluated for each duty epoch from Gloas, with the current default used before Gloas or its first entry.",
    defaultDescription: `GAS_LIMIT_SCHEDULE from Gloas (current default: ${defaultOptions.defaultGasLimit})`,
    type: "number",
  },

  builder: {
    type: "boolean",
    description: `An alias for \`--builder.selection ${defaultOptions.builderAliasSelection}\` for the builder flow, ignored if \`--builder.selection\` is explicitly provided`,
    group: "builder",
  },

  "builder.selection": {
    type: "string",
    description:
      "Builder block selection strategy `default`, `maxprofit`, `builderalways`, `executionalways`, or `executiononly`",
    defaultDescription: `${defaultOptions.builderSelection}`,
    group: "builder",
  },

  "builder.boostFactor": {
    type: "string",
    description:
      "Percentage multiplier the block producing beacon node must apply to boost (>100) or dampen (<100) builder block value for selection against execution block. The multiplier is ignored if `--builder.selection` is set to anything other than `maxprofit`",
    defaultDescription: `${defaultOptions.builderBoostFactor}`,
    group: "builder",
  },

  "builder.minBid": {
    type: "string",
    description:
      "Minimum counted total payment in Gwei accepted from a builder bid. The total is the bid value plus its execution payment up to the configured cap. Only used post-Gloas",
    defaultDescription: `${defaultOptions.builderMinBid}`,
    group: "builder",
  },

  "builder.urls": {
    description:
      "URL(s) of external builders to request execution payload bids from. Auth data agreed with a builder may be appended as a hex fragment, e.g. https://builder.example.com#0x0123, otherwise the hostname of the URL is used. Only used post-Gloas",
    type: "array",
    string: true,
    coerce: (urls: string[]): string[] => urls.flatMap((url) => url.split(",")),
    group: "builder",
  },

  "builder.maxExecutionPayment": {
    type: "string",
    description:
      "Maximum execution layer payment in Gwei counted toward a builder bid. A value of 0 means only trustless payments via the builder's staked collateral count toward the bid. Values above 0 require `--allowDangerousTrustedPayments`. Only used post-Gloas",
    defaultDescription: `${defaultOptions.builderMaxExecutionPayment}`,
    group: "builder",
  },

  allowDangerousTrustedPayments: {
    type: "boolean",
    description:
      "Allow configuring a builder max execution payment above 0. Trusted execution layer payments are only backed by the builder's promise to pay, not by its staked collateral, a builder that fails to pay cannot be penalized in protocol",
    group: "builder",
  },

  broadcastValidation: {
    type: "string",
    description: "Validations to be run by beacon node for the signed block prior to publishing",
    defaultDescription: `${defaultOptions.broadcastValidation}`,
  },

  blindedLocal: {
    type: "boolean",
    description: "Request fetching local block in blinded format for produceBlockV3",
    defaultDescription: `${defaultOptions.blindedLocal}`,
  },

  payloadLocal: {
    type: "boolean",
    description:
      "Request keeping the execution payload (envelope and blobs) local to the beacon node during post-Gloas block production. Reduces bandwidth but the envelope must be published via the same beacon node that produced the block",
    defaultDescription: "true if a single beacon node is configured, otherwise false",
  },

  "adversarial.activeSlots": {
    hidden: true,
    type: "string",
    description:
      "ADVERSARIAL (devnet test only): inclusive slot range <from>-<to> in which the enabled adversarial behaviors are active, the validator client is honest in all other slots",
    defaultDescription: "all slots",
    group: "adversarial",
  },

  "adversarial.equivocate.blockProposal": {
    hidden: true,
    type: "boolean",
    description:
      "ADVERSARIAL (devnet test only): when a Gloas proposer selects an external builder bid, flood a valid self-built sibling block as canonical (bypassing slashing protection) and publish the builder block to only a minority of peers so the builder still reveals its payload for the losing block",
    default: false,
    group: "adversarial",
  },

  "adversarial.equivocate.selfBuilt": {
    hidden: true,
    type: "boolean",
    description:
      "ADVERSARIAL (devnet test only): when a Gloas proposer selects its own payload, publish self-built sibling blocks that only differ in graffiti (bypassing slashing protection) to the builderBlockPeersBps fraction of peers and the canonical block to all others; blockCount and revealSiblingPayloads apply as well",
    default: false,
    group: "adversarial",
  },

  "adversarial.equivocate.builderBlockPeersBps": {
    hidden: true,
    type: "number",
    description:
      "ADVERSARIAL (devnet test only): fraction of peers (basis points) to seed with the builder block during a proposer equivocation; keep it below 5000 (half) so the self-built block still wins fork choice while the seeded minority forms a split-view fork",
    default: 4000,
    group: "adversarial",
  },

  "adversarial.equivocate.blockCount": {
    hidden: true,
    type: "number",
    description:
      "ADVERSARIAL (devnet test only): total number of conflicting blocks to publish during a proposer equivocation; blocks beyond the self-built and the builder block are self-built siblings with a distinct graffiti, which share the builderBlockPeersBps fraction of peers evenly with the builder block",
    default: 2,
    group: "adversarial",
  },

  "adversarial.equivocate.revealSiblingPayloads": {
    hidden: true,
    type: "boolean",
    description:
      "ADVERSARIAL (devnet test only): during a proposer equivocation with more than two blocks, also reveal the execution payload envelope of every extra self-built sibling instead of only the canonical self-built block's",
    default: false,
    group: "adversarial",
  },

  "adversarial.withhold.executionPayload": {
    hidden: true,
    type: "boolean",
    description:
      "ADVERSARIAL (devnet test only): for self-built Gloas blocks, publish the beacon block but never publish its execution payload envelope",
    default: false,
    group: "adversarial",
  },

  "adversarial.delay.executionPayload": {
    hidden: true,
    type: "boolean",
    description:
      "ADVERSARIAL (devnet test only): for self-built Gloas blocks, delay publishing the execution payload envelope until the configured point in the slot",
    default: false,
    group: "adversarial",
  },

  "adversarial.ptc.attestAtDeadline": {
    hidden: true,
    type: "boolean",
    description:
      "ADVERSARIAL (devnet test only): submit payload attestations at the PTC deadline instead of as soon as the payload is available, emulating clients that attest at the deadline",
    default: false,
    group: "adversarial",
  },

  "adversarial.ptc.vote": {
    hidden: true,
    type: "string",
    choices: ["flip", "silent"],
    description:
      "ADVERSARIAL (devnet test only): as a PTC member, vote the opposite of what was observed or do not vote at all",
    defaultDescription: "off",
    group: "adversarial",
  },

  "adversarial.delay.executionPayloadBps": {
    hidden: true,
    type: "number",
    description:
      "ADVERSARIAL (devnet test only): target time for delayed execution payload publication, in basis points of the slot duration from the start of the slot; 10000 or more is after the slot",
    default: 8000,
    coerce: (value: number): number => {
      if (!Number.isInteger(value) || value < 0) {
        throw new YargsError("adversarial.delay.executionPayloadBps must be a non-negative integer");
      }
      return value;
    },
    group: "adversarial",
  },

  "adversarial.delay.blockBps": {
    hidden: true,
    type: "number",
    description:
      "ADVERSARIAL (devnet test only): publish own Gloas blocks at this time, in basis points of the slot duration from the start of the slot; 10000 or more is after the slot",
    defaultDescription: "off",
    coerce: (value: number): number => {
      if (!Number.isInteger(value) || value < 0) {
        throw new YargsError("adversarial.delay.blockBps must be a non-negative integer");
      }
      return value;
    },
    group: "adversarial",
  },

  importKeystores: {
    alias: ["keystore"], // Backwards compatibility with old `validator import` cmdx
    description: "Path(s) to a directory or single file path to validator keystores, i.e. Launchpad validators",
    defaultDescription: "./keystores/*.json",
    type: "array",
  },

  importKeystoresPassword: {
    alias: ["passphraseFile"], // Backwards compatibility with old `validator import` cmd
    description: "Path to a file with password to decrypt all keystores from `importKeystores` option",
    defaultDescription: "./password.txt",
    type: "string",
  },

  disableKeystoresThreadPool: {
    hidden: true,
    description:
      "Disable thread pool and instead use main thread to decrypt keystores. This can speed up decryption in testing environments like Kurtosis",
    type: "boolean",
  },

  doppelgangerProtection: {
    alias: ["doppelgangerProtectionEnabled"],
    description: "Enables Doppelganger protection",
    default: false,
    type: "boolean",
  },

  "http.requestWireFormat": {
    type: "string",
    description: `Wire format to use in HTTP requests to beacon node. Can be one of \`${WireFormat.json}\` or \`${WireFormat.ssz}\``,
    defaultDescription: `${defaultInit.requestWireFormat}`,
    group: "http",
  },

  "http.responseWireFormat": {
    type: "string",
    description: `Preferred wire format for HTTP responses from beacon node. Can be one of \`${WireFormat.json}\` or \`${WireFormat.ssz}\``,
    defaultDescription: `${defaultInit.responseWireFormat}`,
    group: "http",
  },

  "http.requestTimeout": {
    type: "number",
    description: "Timeout in milliseconds for HTTP requests to the beacon node",
    group: "http",
  },

  "clock.skipSlots": {
    hidden: true,
    description: "Skip slots when tasks take more than one slot to run",
    type: "boolean",
  },

  // External signer

  "externalSigner.urls": {
    alias: "externalSigner.url",
    description: "URL(s) to connect to external signing server(s)",
    type: "array",
    string: true,
    // Support backward compatibility: allow string in config files, convert to array
    coerce: (urls: string | string[]): string[] => {
      if (typeof urls === "string") {
        return [urls];
      }
      return urls;
    },
    group: "externalSigner",
  },

  "externalSigner.pubkeys": {
    implies: ["externalSigner.urls"],
    description:
      "List of validator public keys used by an external signer. May also provide a single string of comma-separated public keys",
    type: "array",
    string: true, // Ensures the pubkey string is not automatically converted to numbers
    coerce: (pubkeys: string[]): string[] =>
      // Parse ["0x11,0x22"] to ["0x11", "0x22"]
      pubkeys.flatMap((item) => item.split(",")).map(ensure0xPrefix),
    group: "externalSigner",
  },

  "externalSigner.fetch": {
    implies: ["externalSigner.urls"],
    conflicts: ["externalSigner.pubkeys"],
    description:
      "Fetch the list of public keys to validate from external signer(s). Cannot be used in combination with `--externalSigner.pubkeys`",
    type: "boolean",
    group: "externalSigner",
  },

  "externalSigner.fetchInterval": {
    implies: ["externalSigner.fetch"],
    description:
      "Interval in milliseconds between fetching the list of public keys from external signer(s), once per epoch by default",
    type: "number",
    group: "externalSigner",
  },

  // Distributed validator

  distributed: {
    description: "Enables specific features required to run as part of a distributed validator cluster",
    type: "boolean",
  },

  // Metrics

  metrics: {
    type: "boolean",
    description: "Enable the Prometheus metrics HTTP server",
    defaultDescription: String(validatorMetricsDefaultOptions.enabled),
    group: "metrics",
  },

  "metrics.port": {
    type: "number",
    description: "Listen TCP port for the Prometheus metrics HTTP server",
    defaultDescription: String(validatorMetricsDefaultOptions.port),
    group: "metrics",
  },

  "metrics.address": {
    type: "string",
    description: "Listen address for the Prometheus metrics HTTP server",
    defaultDescription: String(validatorMetricsDefaultOptions.address),
    group: "metrics",
  },

  // Telemetry

  telemetryEvents: {
    type: "string",
    description:
      "Export a comma-separated list of measurement profiles over OTLP logs. Use `orbit` for the block proposal duties of Izar slots. Requires `--metrics` and `eth.node.id` in `OTEL_RESOURCE_ATTRIBUTES`, the same as the beacon node's",
    group: "telemetry",
  },

  telemetryDeploymentRef: {
    type: "string",
    description:
      "The operator's reference to the deployment mapping, at most 256 characters, that the context of every telemetry event family names as `deployment_ref`. Without it, `unknown`",
    group: "telemetry",
  },

  // Monitoring

  "monitoring.endpoint": {
    type: "string",
    description:
      "Enables monitoring service for sending clients stats to the specified endpoint of a remote service (e.g. beaconcha.in)",
    group: "monitoring",
  },

  "monitoring.interval": {
    type: "number",
    description: "Interval in milliseconds between sending client stats to the remote service",
    defaultDescription: String(validatorMonitoringDefaultOptions.interval),
    group: "monitoring",
  },

  "monitoring.initialDelay": {
    type: "number",
    description: "Initial delay in milliseconds before client stats are sent to the remote service",
    defaultDescription: String(validatorMonitoringDefaultOptions.initialDelay),
    group: "monitoring",
    hidden: true,
  },

  "monitoring.requestTimeout": {
    type: "number",
    description: "Timeout in milliseconds for sending client stats to the remote service",
    defaultDescription: String(validatorMonitoringDefaultOptions.requestTimeout),
    group: "monitoring",
    hidden: true,
  },

  "monitoring.collectSystemStats": {
    type: "boolean",
    description:
      "Enable collecting system stats. This should only be enabled if validator client and beacon node are running on different hosts.",
    defaultDescription: String(validatorMonitoringDefaultOptions.collectSystemStats),
    group: "monitoring",
    hidden: true,
  },

  // For testing only

  interopIndexes: {
    hidden: true,
    description: "Range(s) (inclusive) of interop key indexes to validate with: 0..16",
    type: "array",
    coerce: (indexes: string[]): number[] =>
      // Parse ["11..13,15..17"] to ["11..13", "15..17"]
      indexes.flatMap((item) => item.split(",")).flatMap(parseRange),
  },

  fromMnemonic: {
    hidden: true,
    description: "UNSAFE. Run keys from a mnemonic. Requires mnemonicIndexes option",
    type: "string",
  },

  mnemonicIndexes: {
    hidden: true,
    description: "UNSAFE. Range(s) (inclusive) of mnemonic key indexes to validate with: 0..16",
    type: "array",
    coerce: (indexes: string[]): number[] =>
      // Parse ["11..13,15..17"] to ["11..13", "15..17"]
      indexes.flatMap((item) => item.split(",")).flatMap(parseRange),
  },

  "pq.mnemonicFile": {
    description:
      "Izar only. File with the mnemonic the XMSS keys and VRF trees of the validators are derived from (ERC-8517). Requires `--pq.accounts`, `--pq.xmssLeaves` and `--pq.vrfSlots`",
    type: "string",
    group: "pq",
  },

  "pq.accounts": {
    description: "Izar only. Range(s) (inclusive) of ERC-8517 accounts of the mnemonic to validate with: 0..63",
    type: "array",
    coerce: (indexes: string[]): number[] => indexes.flatMap((item) => item.split(",")).flatMap(parseRange),
    group: "pq",
  },

  "pq.keystoresDir": {
    description:
      "Izar only. Directory of ERC-8519 keystores named `0x<xmss pubkey>.json`, in place of `--pq.mnemonicFile`. Requires `--pq.secretsDir`, `--pq.xmssLeaves` and `--pq.vrfSlots`",
    type: "string",
    group: "pq",
  },

  "pq.secretsDir": {
    description:
      "Izar only. Directory of the passwords of the keystores of `--pq.keystoresDir`, named `0x<xmss pubkey>.txt`",
    type: "string",
    group: "pq",
  },

  "pq.xmssLeaves": {
    description:
      "Izar only. Leaves the XMSS keys of the network are built over, as 0:2^b-1. A key over other leaves has another public key, so it must match the genesis tool",
    type: "string",
    group: "pq",
  },

  "pq.vrfSlots": {
    description:
      "Izar only. Slots the VRF trees of the network are built over, as first:last. A tree over other slots has another root, so it must match the genesis tool",
    type: "string",
    group: "pq",
  },

  "pq.xmssCacheUrl": {
    description:
      "Izar only. URL or path of the XMSS key cache file of the genesis tool (`<id>.xmss`), to load the keys of `--pq.keystoresDir` from instead of generating them. An http(s) URL must serve range requests",
    type: "string",
    group: "pq",
  },

  "pq.vrfStateUrl": {
    description:
      "Izar only. URL or path of the VRF state file of the genesis tool (`<id>.vrf`), to load the VRF trees of `--pq.keystoresDir` or `--pq.mnemonicFile` from instead of building them. An http(s) URL must serve range requests",
    type: "string",
    group: "pq",
  },

  "pq.initLeafRecords": {
    description:
      "Izar only. Create an XMSS leaf record for keys without one instead of refusing to start. Only for keys that never signed, a key that signed before would sign again at used leaves and expose them",
    type: "boolean",
    group: "pq",
  },

  "pq.minLeaf": {
    description:
      "Izar only. First XMSS leaf the keys may sign at. For keys that signed on another network, set it above the last leaf used there. A leaf record that is further along is not changed",
    type: "number",
    group: "pq",
  },

  "pq.insecureInteropKeys": {
    hidden: true,
    description:
      "INSECURE, for interop testing only. Sign with the XMSS key and VRF tree derived from the BLS secret key of each local validator, as Lighthouse --insecure-interop-pq-signers",
    type: "boolean",
    group: "pq",
  },
};
