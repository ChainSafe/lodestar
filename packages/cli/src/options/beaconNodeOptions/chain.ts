import {
  ArchiveMode,
  DEFAULT_ARCHIVE_MODE,
  IBeaconNodeOptions,
  defaultOptions,
  parseVoteSlotPositions,
} from "@lodestar/beacon-node";
import {CliCommandOptions} from "@lodestar/utils";
import {ensure0xPrefix} from "../../util/format.js";
import {YargsError, parseAdversarialActiveSlots} from "../../util/index.js";
import {AdversarialArgs} from "./adversarial.js";
import {CircuitBreakerArgs} from "./builder.js";

type AdversarialChainOptions = IBeaconNodeOptions["chain"] & {
  adversarialReorgDelayLastSlotProposal?: boolean;
  adversarialReorgLastSlotProposalDelayBps?: number;
  adversarialReorgBuildOnParentInLastSlot?: boolean;
};

export type ChainArgs = {
  suggestedFeeRecipient: string;
  graffitiAppend?: boolean;
  serveHistoricalState?: boolean;
  "chain.blacklistedBlocks"?: string[];
  "chain.blsVerifyAllMultiThread"?: boolean;
  "chain.blsVerifyAllMainThread"?: boolean;
  "chain.disableBlsBatchVerify"?: boolean;
  "chain.persistProducedBlocks"?: boolean;
  "chain.persistProducedPayloadEnvelopes"?: boolean;
  "chain.persistInvalidSszObjects"?: boolean;
  // No need to define chain.persistInvalidSszObjects as part of ChainArgs
  // as this is defined as part of BeaconPaths
  // "chain.persistInvalidSszObjectsDir": string;
  "chain.persistOrphanedBlocks"?: boolean;
  "chain.dedupePayloads"?: boolean;
  "chain.proposerBoost"?: boolean;
  "chain.proposerBoostReorg"?: boolean;
  "chain.disableImportExecutionFcU"?: boolean;
  "chain.preaggregateSlotDistance"?: number;
  "chain.singleAttestationIgnoreProposalDuty"?: boolean;
  "chain.attDataCacheSlotDistance"?: number;
  "chain.fastConfirmation"?: boolean;
  "chain.maxSkipSlots"?: number;
  "chain.disableProposerSlashings"?: boolean;
  "chain.rejectAttesterSlashings"?: boolean;
  emitPayloadAttributes?: boolean;
  telemetryEvents?: string;
  telemetryAttestationSlots?: string;
  telemetryDeploymentRef?: string;
  telemetryAttestationProducer?: string;
  "chain.minSameMessageSignatureSetsToBatch"?: number;
  "chain.maxShufflingCacheEpochs"?: number;
  "chain.archiveStateEpochFrequency": number;
  "chain.archiveDataEpochs"?: number;
  "chain.archiveMode": ArchiveMode;
  "chain.nHistoricalStatesFileDataStore"?: boolean;
  "chain.nativeStateTransition"?: boolean;
  "chain.nativeForkChoice"?: boolean;
  "chain.maxBlockStates"?: number;
  "chain.maxCPStateEpochsInMemory"?: number;
  "chain.maxCPStateEpochsOnDisk"?: number;

  "chain.pruneHistory"?: boolean;
};

export function parseArgs(args: ChainArgs & CircuitBreakerArgs & AdversarialArgs): AdversarialChainOptions {
  const builderBanSlots = args["builder.banSlots"];
  // A missed payload is detected in the next slot, a shorter ban would already be over
  if (
    builderBanSlots !== undefined &&
    (!Number.isInteger(builderBanSlots) || builderBanSlots < 0 || builderBanSlots === 1)
  ) {
    throw new YargsError("builder.banSlots must be 0 or an integer of at least 2");
  }

  return {
    suggestedFeeRecipient: args.suggestedFeeRecipient,
    graffitiAppend: args.graffitiAppend,
    serveHistoricalState: args.serveHistoricalState,
    blacklistedBlocks: args["chain.blacklistedBlocks"],
    blsVerifyAllMultiThread: args["chain.blsVerifyAllMultiThread"],
    blsVerifyAllMainThread: args["chain.blsVerifyAllMainThread"],
    disableBlsBatchVerify: args["chain.disableBlsBatchVerify"],
    persistProducedBlocks: args["chain.persistProducedBlocks"],
    persistProducedPayloadEnvelopes: args["chain.persistProducedPayloadEnvelopes"],
    persistInvalidSszObjects: args["chain.persistInvalidSszObjects"],
    // biome-ignore lint/suspicious/noExplicitAny: We need to use `any` type here
    persistInvalidSszObjectsDir: undefined as any,
    persistOrphanedBlocks: args["chain.persistOrphanedBlocks"],
    dedupePayloads: args["chain.dedupePayloads"],
    // biome-ignore lint/suspicious/noExplicitAny: We need to use `any` type here
    persistOrphanedBlocksDir: undefined as any,
    proposerBoost: args["chain.proposerBoost"],
    proposerBoostReorg: args["chain.proposerBoostReorg"],
    adversarialActiveSlots: parseAdversarialActiveSlots(args["adversarial.activeSlots"]),
    adversarialReorgBuildOnEmpty: args["adversarial.reorg.buildOnEmpty"],
    adversarialReorgOmitPtcAttestations: args["adversarial.reorg.omitPtcAttestations"],
    adversarialReorgDelayLastSlotProposal: args["adversarial.reorg.delayLastSlotProposal"],
    adversarialReorgLastSlotProposalDelayBps: args["adversarial.reorg.lastSlotProposalDelayBps"],
    adversarialReorgBuildOnParentInLastSlot: args["adversarial.reorg.buildOnParentInLastSlot"],
    adversarialBidBlockHashEqualsParentStall: args["adversarial.bid.blockHashEqualsParentStall"],
    adversarialBidBlockHashEqualsParentMisclassify: args["adversarial.bid.blockHashEqualsParentMisclassify"],
    adversarialDelayBlockAfterEnvelope: args["adversarial.delay.blockAfterEnvelope"],
    adversarialDelayBlockAfterEnvelopeMs: args["adversarial.delay.blockAfterEnvelopeMs"],
    adversarialDelayFirstPeersBps: args["adversarial.delay.firstPeersBps"],
    adversarialDelayOtherPeersBps: args["adversarial.delay.otherPeersBps"],
    adversarialSpamUnknownRootEnvelopes: args["adversarial.spam.unknownRootEnvelopes"],
    adversarialSpamUnknownRootEnvelopesCount: args["adversarial.spam.unknownRootEnvelopesCount"],
    adversarialForkEnvelopeOnNextForkTopic: args["adversarial.fork.envelopeOnNextForkTopic"],
    adversarialBlockInvalidBody: args["adversarial.block.invalidBody"],
    adversarialReqrespWrongResponse: args["adversarial.reqresp.wrongResponse"],
    adversarialReqrespWrongResponseBps: args["adversarial.reqresp.wrongResponseBps"],
    disableImportExecutionFcU: args["chain.disableImportExecutionFcU"],
    preaggregateSlotDistance: args["chain.preaggregateSlotDistance"],
    singleAttestationIgnoreProposalDuty: args["chain.singleAttestationIgnoreProposalDuty"],
    attDataCacheSlotDistance: args["chain.attDataCacheSlotDistance"],
    fastConfirmation: args["chain.fastConfirmation"],
    maxSkipSlots: args["chain.maxSkipSlots"],
    disableProposerSlashings: args["chain.disableProposerSlashings"],
    rejectAttesterSlashings: args["chain.rejectAttesterSlashings"],
    emitPayloadAttributes: args.emitPayloadAttributes,
    minSameMessageSignatureSetsToBatch:
      args["chain.minSameMessageSignatureSetsToBatch"] ?? defaultOptions.chain.minSameMessageSignatureSetsToBatch,
    maxShufflingCacheEpochs: args["chain.maxShufflingCacheEpochs"] ?? defaultOptions.chain.maxShufflingCacheEpochs,
    archiveStateEpochFrequency: args["chain.archiveStateEpochFrequency"],
    archiveDataEpochs: args["chain.archiveDataEpochs"],
    archiveMode: args["chain.archiveMode"] ?? defaultOptions.chain.archiveMode,
    nHistoricalStatesFileDataStore:
      args["chain.nHistoricalStatesFileDataStore"] ?? defaultOptions.chain.nHistoricalStatesFileDataStore,
    nativeStateTransition: args["chain.nativeStateTransition"] ?? defaultOptions.chain.nativeStateTransition,
    nativeForkChoice: args["chain.nativeForkChoice"] ?? defaultOptions.chain.nativeForkChoice,
    maxBlockStates: args["chain.maxBlockStates"] ?? defaultOptions.chain.maxBlockStates,
    maxCPStateEpochsInMemory: args["chain.maxCPStateEpochsInMemory"] ?? defaultOptions.chain.maxCPStateEpochsInMemory,
    maxCPStateEpochsOnDisk: args["chain.maxCPStateEpochsOnDisk"] ?? defaultOptions.chain.maxCPStateEpochsOnDisk,
    // Circuit breaker thresholds are shared with the pre-gloas builder flow
    faultInspectionWindow: args["builder.faultInspectionWindow"],
    allowedFaults: args["builder.allowedFaults"],
    builderBanSlots,
    pruneHistory: args["chain.pruneHistory"] ?? !args.serveHistoricalState,
  };
}

export const options: CliCommandOptions<ChainArgs> = {
  suggestedFeeRecipient: {
    type: "string",
    description:
      "Specify fee recipient default for collecting the EL block fees and rewards (a hex string representing 20 bytes address: ^0x[a-fA-F0-9]{40}$) in case validator fails to update for a validator index before calling `produceBlock`.",
    default: defaultOptions.chain.suggestedFeeRecipient,
    group: "chain",
  },

  telemetryEvents: {
    type: "string",
    description:
      "Export a comma-separated list of measurement profiles over OTLP logs. Use `cl` for blocks and payload envelopes, `cl-attestation` for individual attestations and subnet subscriptions, and `orbit` for Izar packing and signature verification. Requires `--metrics` and `eth.node.id` in `OTEL_RESOURCE_ATTRIBUTES`",
    group: "chain",
  },

  telemetryAttestationSlots: {
    type: "string",
    description:
      "The zero-based slot positions of each epoch the `cl-attestation` telemetry measures, comma-separated. Without it, every slot is measured",
    group: "chain",
  },

  telemetryDeploymentRef: {
    type: "string",
    description:
      "The operator's reference to the deployment mapping, at most 256 characters, that the context of every telemetry event family names as `deployment_ref`. Without it, `unknown`",
    group: "chain",
  },

  telemetryAttestationProducer: {
    type: "string",
    description:
      "The deployment's reference to the validator client that produces every attestation submitted to this node's API, at most 256 characters. The `cl-attestation` telemetry then publishes those votes as `originator` with this `configured_producer` origin. Without it, as `api_submission`. Needs `--telemetry-deployment-ref`, the deployment that pins the producer",
    group: "chain",
  },

  emitPayloadAttributes: {
    type: "boolean",
    defaultDescription: String(defaultOptions.chain.emitPayloadAttributes),
    description: "Flag to SSE emit execution `payloadAttributes` before every slot",
    group: "chain",
  },

  graffitiAppend: {
    type: "boolean",
    description: "Append CL/EL client info to graffiti supplied by validator client when space allows",
    default: defaultOptions.chain.graffitiAppend,
    group: "chain",
  },

  serveHistoricalState: {
    description:
      "Regenerate finalized beacon states on demand and serve them via the REST API (e.g. `/eth/v2/debug/beacon/states/{state_id}`). \
Does not backfill historical data, only states the node already has (since genesis sync or `--checkpointState`) can be regenerated. \
Regeneration cost depends on `--chain.archiveStateEpochFrequency` and may affect validator performance. \
Disables history pruning unless `--chain.pruneHistory` is set explicitly.",
    type: "boolean",
    default: defaultOptions.chain.serveHistoricalState,
    group: "chain",
  },

  "chain.blsVerifyAllMultiThread": {
    hidden: true,
    type: "boolean",
    description: "Always use worker threads for BLS verification",
    defaultDescription: String(defaultOptions.chain.blsVerifyAllMultiThread),
    group: "chain",
  },

  "chain.blsVerifyAllMainThread": {
    hidden: true,
    type: "boolean",
    description: "Always use main threads for BLS verification",
    defaultDescription: String(defaultOptions.chain.blsVerifyAllMainThread),
    group: "chain",
  },

  "chain.blacklistedBlocks": {
    hidden: true,
    type: "array",
    string: true,
    description:
      "Comma-separated list of 0x-prefixed root hex's for blocks that should not be allowed through processing",
    group: "chain",
    coerce: (blocks: string[]): string[] =>
      blocks
        .flatMap((hex) => hex.split(","))
        .map((hex) => hex.trim())
        .map(ensure0xPrefix),
  },

  "chain.disableBlsBatchVerify": {
    hidden: true,
    type: "boolean",
    description:
      "Do not use BLS batch verify to validate all block signatures at once. \
Will double processing times. Use only for debugging purposes.",
    defaultDescription: String(defaultOptions.chain.blsVerifyAllMultiThread),
    group: "chain",
  },

  "chain.persistProducedBlocks": {
    hidden: true,
    type: "boolean",
    description: "Persist produced blocks or not for debugging purpose",
    group: "chain",
  },

  "chain.persistProducedPayloadEnvelopes": {
    hidden: true,
    type: "boolean",
    description: "Persist produced execution payload envelopes as SSZ files for debugging",
    group: "chain",
  },

  "chain.persistInvalidSszObjects": {
    hidden: true,
    type: "boolean",
    description: "Persist invalid ssz objects or not for debugging purpose",
    group: "chain",
  },

  "chain.persistOrphanedBlocks": {
    hidden: true,
    type: "boolean",
    description: "Whether to persist orphaned blocks",
    group: "chain",
  },

  "chain.dedupePayloads": {
    type: "boolean",
    description:
      "Archive finalized Gloas execution payload envelopes in header form and rebuild transactions, withdrawals and block access lists from the execution client when serving them. Serving then depends on the execution client still holding the block access list. Set to false to keep full envelopes on disk.",
    defaultDescription: String(defaultOptions.chain.dedupePayloads),
    group: "chain",
  },

  "chain.proposerBoost": {
    alias: ["chain.proposerBoostEnabled"],
    hidden: true,
    type: "boolean",
    description: "Enable proposer boost to reward a timely block",
    defaultDescription: String(defaultOptions.chain.proposerBoost),
    group: "chain",
  },

  "chain.proposerBoostReorg": {
    hidden: true,
    type: "boolean",
    description: "Enable proposer boost reorg to reorg out a late block",
    defaultDescription: String(defaultOptions.chain.proposerBoostReorg),
    group: "chain",
  },

  "chain.disableImportExecutionFcU": {
    hidden: true,
    type: "boolean",
    description: "Disable issuing FcUs to the execution engine on block import",
    group: "chain",
  },

  "chain.preaggregateSlotDistance": {
    hidden: true,
    type: "number",
    description: "Only preaggregate attestations or sync committee message since clockSlot - preaggregateSlotDistance",
    group: "chain",
  },

  "chain.singleAttestationIgnoreProposalDuty": {
    hidden: true,
    type: "boolean",
    description:
      "collect single attestations of every vote slot a block at the current slot can include regardless of block proposal duties, could be used with --subscribeAllSubnets",
    defaultDescription: "false",
    group: "chain",
  },

  "chain.attDataCacheSlotDistance": {
    hidden: true,
    type: "number",
    description: "Only cache AttestationData since clockSlot - attDataCacheSlotDistance",
    group: "chain",
  },

  "chain.fastConfirmation": {
    type: "boolean",
    description: "Enable Fast Confirmation Rule for faster block confirmation",
    defaultDescription: String(defaultOptions.chain.fastConfirmation),
    group: "chain",
  },

  "chain.maxSkipSlots": {
    hidden: true,
    type: "number",
    description: "Refuse to skip more than this many slots when processing a block or attestation",
    group: "chain",
  },

  "chain.disableProposerSlashings": {
    hidden: true,
    type: "boolean",
    description:
      "Do not produce proposer slashings from observed equivocations and do not include proposer slashings in produced blocks",
    defaultDescription: String(defaultOptions.chain.disableProposerSlashings),
    group: "chain",
  },

  "chain.rejectAttesterSlashings": {
    hidden: true,
    type: "boolean",
    description:
      "From ATTESTER_SLASHINGS_DISABLED_EPOCH until Izar, reject blocks that contain attester slashings and ignore attester slashings received outside of blocks (EIP-8560)",
    defaultDescription: String(defaultOptions.chain.rejectAttesterSlashings),
    group: "chain",
  },

  "chain.archiveStateEpochFrequency": {
    description:
      "Minimum number of epochs between archived states. When history is pruned (the default), archived states before the finalized epoch are removed, so this only controls how often the latest finalized state is persisted, and only for values below 32",
    default: defaultOptions.chain.archiveStateEpochFrequency,
    type: "number",
    group: "chain",
  },

  "chain.archiveMode": {
    hidden: true,
    choices: Object.values(ArchiveMode),
    description: `Strategy to manage archive states, only support ${DEFAULT_ARCHIVE_MODE} at this time`,
    default: defaultOptions.chain.archiveMode,
    type: "string",
    group: "chain",
  },

  "chain.minSameMessageSignatureSetsToBatch": {
    hidden: true,
    description: "Minimum number of same message signature sets to batch",
    type: "number",
    default: defaultOptions.chain.minSameMessageSignatureSetsToBatch,
    group: "chain",
  },

  "chain.maxShufflingCacheEpochs": {
    hidden: true,
    description: "Maximum ShufflingCache epochs to keep in memory",
    type: "number",
    default: defaultOptions.chain.maxShufflingCacheEpochs,
    group: "chain",
  },

  "chain.archiveDataEpochs": {
    alias: "chain.archiveBlobEpochs",
    description:
      "Number of epochs to retain finalized data columns (minimum of MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS)",
    type: "number",
    group: "chain",
  },

  "chain.nHistoricalStatesFileDataStore": {
    hidden: true,
    description: "Use fs to store checkpoint state for PersistentCheckpointStateCache or not",
    type: "boolean",
    default: defaultOptions.chain.nHistoricalStatesFileDataStore,
    group: "chain",
  },

  "chain.nativeStateTransition": {
    hidden: true,
    description: "Use native (Zig) state transition instead of JS implementation",
    type: "boolean",
    default: defaultOptions.chain.nativeStateTransition,
    group: "chain",
  },

  "chain.nativeForkChoice": {
    hidden: true,
    description: "Use native (Zig) fork choice instead of JS implementation",
    type: "boolean",
    default: defaultOptions.chain.nativeForkChoice,
    group: "chain",
  },

  "chain.maxBlockStates": {
    hidden: true,
    description: "Max block states to cache in memory, used for FIFOBlockStateCache",
    type: "number",
    default: defaultOptions.chain.maxBlockStates,
    group: "chain",
  },

  "chain.maxCPStateEpochsInMemory": {
    hidden: true,
    description: "Max epochs to cache checkpoint states in memory, used for PersistentCheckpointStateCache",
    type: "number",
    default: defaultOptions.chain.maxCPStateEpochsInMemory,
    group: "chain",
  },

  "chain.maxCPStateEpochsOnDisk": {
    hidden: true,
    description:
      "Max number of checkpoint state epochs to keep on disk. Default (Infinity) uses tiered pruning to bound disk usage during long non-finality; set a finite N to keep only the last N epochs instead (previous behavior)",
    type: "number",
    default: defaultOptions.chain.maxCPStateEpochsOnDisk,
    group: "chain",
  },

  "chain.pruneHistory": {
    description:
      "Continually prune finalized blocks and execution payload envelopes older than `MIN_EPOCHS_FOR_BLOCK_REQUESTS` (33024 epochs / ~5 months on mainnet, 14299 epochs / ~2 months from gloas) and all archived states before the finalized epoch. \
Enabled by default unless `--serveHistoricalState` is set. Set to `false` to retain historical data. \
An existing large database is pruned gradually, up to 4096 slots of blocks on startup and on every finalized checkpoint.",
    type: "boolean",
    defaultDescription: String(defaultOptions.chain.pruneHistory),
    group: "chain",
  },
};

/**
 * Parses the selected vote positions, reporting invalid values as startup configuration errors.
 */
export function parseVoteSlotsArg(
  value: string | undefined,
  flag: string,
  familySelected: boolean,
  slotsPerEpoch: number
): number[] | undefined {
  if (value === undefined) return undefined;
  if (!familySelected) {
    throw new YargsError(`--${flag} needs its event family in --telemetry-events`);
  }
  if (Array.isArray(value)) {
    throw new YargsError(`--${flag} may be given once`);
  }
  try {
    return parseVoteSlotPositions(value, slotsPerEpoch);
  } catch (e) {
    throw new YargsError(`Invalid --${flag}: ${(e as Error).message}`);
  }
}
