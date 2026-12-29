import {defaultOptions as defaultValidatorOptions} from "@lodestar/validator";
import {DEFAULT_ARCHIVE_MODE} from "./archiveStore/constants.js";
import {ArchiveMode, ArchiveStoreOpts} from "./archiveStore/interface.js";
import {ForkChoiceOpts} from "./forkChoice/index.js";
import {LightClientServerOpts} from "./lightClient/index.js";
import type {TelemetryFamily} from "./pq/telemetry/types.js";
import {ShufflingCacheOpts} from "./shufflingCache.js";
import {DEFAULT_MAX_BLOCK_STATES, FIFOBlockStateCacheOpts} from "./stateCache/fifoBlockStateCache.js";
import {
  DEFAULT_MAX_CP_STATE_EPOCHS_IN_MEMORY,
  DEFAULT_MAX_CP_STATE_ON_DISK,
  PersistentCheckpointStateCacheOpts,
} from "./stateCache/persistentCheckpointsCache.js";
import {ValidatorMonitorOpts} from "./validatorMonitor.js";

export {ArchiveMode, DEFAULT_ARCHIVE_MODE};

export const DEFAULT_ADVERSARIAL_REORG_LAST_SLOT_PROPOSAL_DELAY_BPS = 4_000;
export const DEFAULT_ADVERSARIAL_DELAY_BLOCK_AFTER_ENVELOPE_MS = 500;
export const DEFAULT_ADVERSARIAL_DELAY_OTHER_PEERS_BPS = 8000;
export const DEFAULT_ADVERSARIAL_SPAM_UNKNOWN_ROOT_ENVELOPES_COUNT = 64;
export const DEFAULT_ADVERSARIAL_REQRESP_WRONG_RESPONSE_BPS = 10_000;

export type IChainOptions = BlockProcessOpts &
  PoolOpts &
  SeenCacheOpts &
  ForkChoiceOpts &
  ArchiveStoreOpts &
  FIFOBlockStateCacheOpts &
  PersistentCheckpointStateCacheOpts &
  ShufflingCacheOpts &
  ValidatorMonitorOpts &
  LightClientServerOpts & {
    blsVerifyAllMainThread?: boolean;
    blsVerifyAllMultiThread?: boolean;
    blacklistedBlocks?: string[];
    persistProducedBlocks?: boolean;
    persistProducedPayloadEnvelopes?: boolean;
    /** Archive finalized Gloas payload envelopes as headers (bodies reconstructed from the EL on read) */
    dedupePayloads?: boolean;
    persistInvalidSszObjects?: boolean;
    persistInvalidSszObjectsDir?: string;
    persistOrphanedBlocks?: boolean;
    persistOrphanedBlocksDir?: string;
    skipCreateStateCacheIfAvailable?: boolean;
    suggestedFeeRecipient: string;
    graffitiAppend?: boolean;
    maxSkipSlots?: number;
    /** Do not produce proposer slashings from observed equivocations and do not include proposer slashings in produced blocks */
    disableProposerSlashings?: boolean;
    /** From `ATTESTER_SLASHINGS_DISABLED_EPOCH` until Izar, reject blocks that contain attester slashings and ignore standalone attester slashings */
    rejectAttesterSlashings?: boolean;
    /** Ensure blobs returned by the execution engine are valid */
    sanityCheckExecutionEngineBlobs?: boolean;
    /** Max number of produced block roots (blinded or full) cached for broadcast validations */
    maxCachedProducedRoots?: number;
    initialCustodyGroupCount?: number;
    minSameMessageSignatureSetsToBatch: number;
    archiveDateEpochs?: number;
    nHistoricalStatesFileDataStore?: boolean;
    nativeStateTransition?: boolean;
    /** Export the measurement events of these families over OTLP, as the OTEL_* variables configure */
    telemetry?: {
      version: string;
      families: TelemetryFamily[];
      attestationSlotPositions?: number[];
      /** The operator's reference to the mapping of this deployment, shared by every family */
      deploymentRef?: string;
      /** The deployment's reference to the producer of every vote the API is handed, for `cl-attestation` */
      attestationProducer?: string;
    };
    /** Builder circuit breaker fault inspection window in slots */
    faultInspectionWindow?: number;
    /** Canonical EMPTY blocks allowed per `faultInspectionWindow` observed blocks */
    allowedFaults?: number;
    /** ADVERSARIAL (devnet test only): omit the parent slot's PTC attestations when building on the EMPTY parent variant */
    adversarialReorgOmitPtcAttestations?: boolean;
    /** ADVERSARIAL (devnet test only): delay returning a produced last-slot block until late in the slot */
    adversarialReorgDelayLastSlotProposal?: boolean;
    /** Target time within the last slot to return the delayed block, in basis points */
    adversarialReorgLastSlotProposalDelayBps?: number;
    /** ADVERSARIAL (devnet test only): in the epoch's last slot, build on the current head's parent */
    adversarialReorgBuildOnParentInLastSlot?: boolean;
    /** ADVERSARIAL (devnet test only): self-built bid block_hash == parent_block_hash + non-empty requests root (stall) */
    adversarialBidBlockHashEqualsParentStall?: boolean;
    /** ADVERSARIAL (devnet test only): self-built bid block_hash == parent_block_hash + empty requests root (misclassify) */
    adversarialBidBlockHashEqualsParentMisclassify?: boolean;
    /** ADVERSARIAL (devnet test only): gossip an own self-built block only after its execution payload envelope */
    adversarialDelayBlockAfterEnvelope?: boolean;
    /** Delay between gossiping the own envelope and its block */
    adversarialDelayBlockAfterEnvelopeMs?: number;
    /** ADVERSARIAL (devnet test only): share of the peers in basis points that get own blocks and envelopes first */
    adversarialDelayFirstPeersBps?: number;
    /** Time at which all other peers get them, in basis points of the slot duration from the start of the slot */
    adversarialDelayOtherPeersBps?: number;
    /** ADVERSARIAL (devnet test only): before revealing an own envelope, send copies with random block roots to target peers */
    adversarialSpamUnknownRootEnvelopes?: boolean;
    /** Number of unknown-root envelope copies sent per reveal, unless set at runtime */
    adversarialSpamUnknownRootEnvelopesCount?: number;
    /** ADVERSARIAL (devnet test only): gossip own envelopes on the topic of the next fork, before the genuine one or instead of it */
    adversarialForkEnvelopeOnNextForkTopic?: "before" | "instead";
    /** ADVERSARIAL (devnet test only): produce own blocks that pass gossip validation and fail in the import */
    adversarialBlockInvalidBody?: "wrongStateRoot" | "wrongVoteSignature";
    /** ADVERSARIAL (devnet test only): answer req/resp requests wrongly */
    adversarialReqrespWrongResponse?:
      | "envelopeSignature"
      | "envelopeGasLimit"
      | "missingEnvelope"
      | "blockSignature"
      | "missingColumns";
    /** Share of the requests that get the wrong answer, in basis points */
    adversarialReqrespWrongResponseBps?: number;
    /** Length in slots of the first ban of a builder that did not deliver a valid payload, 0 disables builder bans */
    builderBanSlots?: number;
  };

export type BlockProcessOpts = {
  /**
   * Do not use BLS batch verify to validate all block signatures at once.
   * Will double processing times. Use only for debugging purposes.
   */
  disableBlsBatchVerify?: boolean;
  /** Used for fork_choice spec tests */
  disableOnBlockError?: boolean;
  /** Used for fork_choice spec tests */
  disablePrepareNextSlot?: boolean;
  /**
   * Used to connect beacon in follow mode to an EL,
   * will still issue fcU for block proposal
   */
  disableImportExecutionFcU?: boolean;
  emitPayloadAttributes?: boolean;

  /**
   * Used to specify to specify to run verifications only and not
   * to save the block or log transitions for e.g. doing
   * broadcastValidation while publishing the block
   */
  verifyOnly?: boolean;
  /** Used to specify to skip execution payload validation */
  skipVerifyExecutionPayload?: boolean;
};

export type PoolOpts = {
  /**
   * Only preaggregate attestation/sync committee message since clockSlot - preaggregateSlotDistance
   */
  preaggregateSlotDistance?: number;
  /**
   * Dev only: collect single attestations of every vote slot a block at the clock slot can include regardless of
   * proposal duties, so that any produced block can pack them. Combine with `subscribeAllSubnets`
   */
  singleAttestationIgnoreProposalDuty?: boolean;
};

export type SeenCacheOpts = {
  /**
   * Slot distance from current slot to cache AttestationData
   */
  attDataCacheSlotDistance?: number;
};

export const defaultChainOptions: IChainOptions = {
  blsVerifyAllMainThread: false,
  blsVerifyAllMultiThread: false,
  blacklistedBlocks: [],
  disableBlsBatchVerify: false,
  proposerBoost: true,
  proposerBoostReorg: true,
  dedupePayloads: true,
  fastConfirmation: false,
  // ADVERSARIAL (devnet test only): enable with --adversarial.reorg.buildOnEmpty=true
  adversarialReorgBuildOnEmpty: false,
  // ADVERSARIAL (devnet test only): enable with --adversarial.reorg.omitPtcAttestations=true
  adversarialReorgOmitPtcAttestations: false,
  // ADVERSARIAL (devnet test only): enable with --adversarial.reorg.delayLastSlotProposal=true
  adversarialReorgDelayLastSlotProposal: false,
  adversarialReorgLastSlotProposalDelayBps: DEFAULT_ADVERSARIAL_REORG_LAST_SLOT_PROPOSAL_DELAY_BPS,
  // ADVERSARIAL (devnet test only): enable with --adversarial.reorg.buildOnParentInLastSlot=true
  adversarialReorgBuildOnParentInLastSlot: false,
  // ADVERSARIAL (devnet test only): enable with --adversarial.bid.blockHashEqualsParentStall=true
  adversarialBidBlockHashEqualsParentStall: false,
  // ADVERSARIAL (devnet test only): enable with --adversarial.bid.blockHashEqualsParentMisclassify=true
  adversarialBidBlockHashEqualsParentMisclassify: false,
  // ADVERSARIAL (devnet test only): enable with --adversarial.delay.blockAfterEnvelope=true
  adversarialDelayBlockAfterEnvelope: false,
  adversarialDelayBlockAfterEnvelopeMs: DEFAULT_ADVERSARIAL_DELAY_BLOCK_AFTER_ENVELOPE_MS,
  // ADVERSARIAL (devnet test only): used with --adversarial.delay.firstPeersBps
  adversarialDelayOtherPeersBps: DEFAULT_ADVERSARIAL_DELAY_OTHER_PEERS_BPS,
  // ADVERSARIAL (devnet test only): enable with --adversarial.spam.unknownRootEnvelopes=true
  adversarialSpamUnknownRootEnvelopes: false,
  adversarialSpamUnknownRootEnvelopesCount: DEFAULT_ADVERSARIAL_SPAM_UNKNOWN_ROOT_ENVELOPES_COUNT,
  // ADVERSARIAL (devnet test only): used with --adversarial.reqresp.wrongResponse
  adversarialReqrespWrongResponseBps: DEFAULT_ADVERSARIAL_REQRESP_WRONG_RESPONSE_BPS,
  suggestedFeeRecipient: defaultValidatorOptions.suggestedFeeRecipient,
  graffitiAppend: true,
  serveHistoricalState: false,
  archiveStateEpochFrequency: 1024,
  archiveMode: DEFAULT_ARCHIVE_MODE,
  pruneHistory: true,
  emitPayloadAttributes: false,
  // for gossip block validation, it's unlikely we see a reorg with 32 slots
  // for attestation validation, having this value ensures we don't have to regen states most of the time
  maxSkipSlots: 32,
  disableProposerSlashings: false,
  rejectAttesterSlashings: true,
  // should be less than or equal to MIN_SIGNATURE_SETS_TO_BATCH_VERIFY
  minSameMessageSignatureSetsToBatch: 2,
  // as of Feb 2025, this option turned out to be very useful:
  //   - it allows to share a persisted checkpoint state to other nodes
  //   - users can prune the persisted checkpoint state files manually to save disc space
  //   - it helps debug easier when network is unfinalized
  nHistoricalStatesFileDataStore: true,
  nativeStateTransition: true,
  nativeForkChoice: false,
  maxBlockStates: DEFAULT_MAX_BLOCK_STATES,
  maxCPStateEpochsInMemory: DEFAULT_MAX_CP_STATE_EPOCHS_IN_MEMORY,
  maxCPStateEpochsOnDisk: DEFAULT_MAX_CP_STATE_ON_DISK,
};
