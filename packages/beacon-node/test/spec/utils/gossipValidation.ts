import {EventEmitter} from "node:events";
import fs from "node:fs";
import path from "node:path";
import {generateKeyPair} from "@libp2p/crypto/keys";
import {expect} from "vitest";
import snappyWasm from "@chainsafe/snappy-wasm";
import {BeaconConfig, createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {ExecutionStatus, LVHInvalidJudged} from "@lodestar/fork-choice";
import {testLogger} from "@lodestar/logger/test-utils";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {
  ForkName,
  ForkPostFulu,
  ForkPostGloas,
  ForkPreFulu,
  ForkPreGloas,
  SLOTS_PER_EPOCH,
  isForkPostElectra,
  isForkPostFulu,
  isForkPostGloas,
} from "@lodestar/params";
import {
  BeaconStateAllForks,
  DataAvailabilityStatus,
  ExecutionPayloadStatus,
  IBeaconStateView,
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
  computeTimeAtSlot,
  isExecutionStateType,
} from "@lodestar/state-transition";
import {BeaconBlock, RootHex, SignedBeaconBlock, ssz, sszTypesFor} from "@lodestar/types";
import {fromHex, loadYaml, toHex, toRootHex} from "@lodestar/utils";
import {
  BlockInputColumns,
  BlockInputNoData,
  BlockInputPreData,
  BlockInputSource,
  IBlockInput,
} from "../../../src/chain/blocks/blockInput/index.js";
import {PayloadEnvelopeInputSource} from "../../../src/chain/blocks/payloadEnvelopeInput/index.js";
import {AttestationImportOpt} from "../../../src/chain/blocks/types.js";
import {GossipAction, GossipActionError} from "../../../src/chain/errors/gossipValidation.js";
import {BeaconChain, ChainEvent} from "../../../src/chain/index.js";
import {defaultChainOptions} from "../../../src/chain/options.js";
import {RegenCaller} from "../../../src/chain/regen/interface.js";
import {validateGossipAggregateAndProof} from "../../../src/chain/validation/aggregateAndProof.js";
import {GossipAttestation, validateGossipAttestationsSameAttData} from "../../../src/chain/validation/attestation.js";
import {validateGossipAttesterSlashing} from "../../../src/chain/validation/attesterSlashing.js";
import {validateGossipBlock} from "../../../src/chain/validation/block.js";
import {validateGossipBlsToExecutionChange} from "../../../src/chain/validation/blsToExecutionChange.js";
import {
  validateGossipFuluDataColumnSidecar,
  validateGossipGloasDataColumnSidecar,
} from "../../../src/chain/validation/dataColumnSidecar.js";
import {validateGossipExecutionPayloadBid} from "../../../src/chain/validation/executionPayloadBid.js";
import {
  validateGossipExecutionPayloadEnvelope,
  validateGossipExecutionPayloadEnvelopeSerialized,
} from "../../../src/chain/validation/executionPayloadEnvelope.js";
import {validateGossipPayloadAttestationMessage} from "../../../src/chain/validation/payloadAttestationMessage.js";
import {validateGossipProposerPreferences} from "../../../src/chain/validation/proposerPreferences.js";
import {validateGossipProposerSlashing} from "../../../src/chain/validation/proposerSlashing.js";
import {validateGossipSyncCommittee} from "../../../src/chain/validation/syncCommittee.js";
import {validateSyncCommitteeGossipContributionAndProof} from "../../../src/chain/validation/syncCommitteeContributionAndProof.js";
import {validateGossipVoluntaryExit} from "../../../src/chain/validation/voluntaryExit.js";
import {ZERO_HASH_HEX} from "../../../src/constants/constants.js";
import {ExecutionEngineMockBackend} from "../../../src/execution/engine/mock.js";
import {getExecutionEngineFromBackend} from "../../../src/execution/index.js";
import {GossipType} from "../../../src/network/gossip/interface.js";
import type {IClock} from "../../../src/util/clock.js";
import {getBeaconAttestationGossipIndex, getSlotFromBeaconAttestationSerialized} from "../../../src/util/sszBytes.js";
import {getMockedBeaconDb} from "../../mocks/mockedBeaconDb.js";
import {loadSpecTestConfig} from "./loadSpecTestConfig.js";
import {createAnchorStateView} from "./stateTransition.js";

/**
 * A test clock that models gossip clock disparity from a millisecond timestamp.
 * Unlike ClockStopped which returns exact slot values, this clock computes
 * currentSlotWithGossipDisparity correctly for spec conformance tests.
 */
class GossipTestClock extends EventEmitter implements IClock {
  genesisTime: number;
  private currentTimeMs: number;
  private secondsPerSlot: number;
  private maxDisparityMs: number;

  constructor(genesisTimeSec: number, secondsPerSlot: number, maxDisparityMs: number) {
    super();
    this.genesisTime = genesisTimeSec;
    this.currentTimeMs = genesisTimeSec * 1000;
    this.secondsPerSlot = secondsPerSlot;
    this.maxDisparityMs = maxDisparityMs;
  }

  get currentSlot(): number {
    return Math.floor((this.currentTimeMs / 1000 - this.genesisTime) / this.secondsPerSlot);
  }

  get currentSlotWithGossipDisparity(): number {
    // Model: if we're within maxDisparityMs of next slot, return next slot
    // Spec: current_time_ms + MAXIMUM_GOSSIP_CLOCK_DISPARITY >= block_time_ms
    // This means: nextSlotTimeMs - currentTimeMs <= maxDisparityMs
    const slot = this.currentSlot;
    const nextSlotTimeMs = (this.genesisTime + (slot + 1) * this.secondsPerSlot) * 1000;
    if (nextSlotTimeMs - this.currentTimeMs <= this.maxDisparityMs) {
      return slot + 1;
    }
    return slot;
  }

  get currentEpoch(): number {
    return computeEpochAtSlot(this.currentSlot);
  }

  slotWithFutureTolerance(toleranceSec: number): number {
    return Math.floor((this.currentTimeMs / 1000 + toleranceSec - this.genesisTime) / this.secondsPerSlot);
  }

  slotWithPastTolerance(toleranceSec: number): number {
    return Math.floor((this.currentTimeMs / 1000 - toleranceSec - this.genesisTime) / this.secondsPerSlot);
  }

  isCurrentSlotGivenGossipDisparity(slot: number): boolean {
    const current = this.currentSlot;
    if (slot === current) return true;
    const nextSlotTimeMs = (this.genesisTime + (current + 1) * this.secondsPerSlot) * 1000;
    if (nextSlotTimeMs - this.currentTimeMs <= this.maxDisparityMs) {
      return slot === current + 1;
    }
    const currentSlotTimeMs = (this.genesisTime + current * this.secondsPerSlot) * 1000;
    if (this.currentTimeMs - currentSlotTimeMs <= this.maxDisparityMs) {
      return slot === current - 1;
    }
    return false;
  }

  async waitForSlot(): Promise<void> {
    // Not used in tests
  }

  secFromSlot(slot: number, toSec?: number): number {
    const slotTimeSec = this.genesisTime + slot * this.secondsPerSlot;
    return (toSec ?? this.currentTimeMs / 1000) - slotTimeSec;
  }

  msFromSlot(slot: number, toMs?: number): number {
    const slotTimeMs = (this.genesisTime + slot * this.secondsPerSlot) * 1000;
    return (toMs ?? this.currentTimeMs) - slotTimeMs;
  }

  /** Set the current Unix time in milliseconds */
  setCurrentTimeMs(ms: number): void {
    this.currentTimeMs = ms;
  }

  /** Also support setSlot for block import phases */
  setSlot(slot: number): void {
    this.currentTimeMs = (this.genesisTime + slot * this.secondsPerSlot) * 1000;
  }
}

type MetaPayloadStatus = "VALID" | "NOT_VALIDATED" | "INVALIDATED";
type GossipResult = "valid" | "ignore" | "reject";

interface MetaYaml {
  topic: GossipType;
  blocks?: {
    block: string;
    failed?: boolean;
    pending?: boolean;
    late?: boolean;
    payload_status?: MetaPayloadStatus;
    payload?: string;
  }[];
  finalized_checkpoint?: {epoch: bigint; root?: string; block?: string};
  messages: {
    current_time_ms?: bigint;
    subnet_id?: bigint;
    message: string;
    expected: GossipResult;
    reason?: string;
  }[];
}

const gossipTopicByHandler = {
  gossip_beacon_block: GossipType.beacon_block,
  gossip_beacon_aggregate_and_proof: GossipType.beacon_aggregate_and_proof,
  gossip_beacon_attestation: GossipType.beacon_attestation,
  gossip_proposer_slashing: GossipType.proposer_slashing,
  gossip_attester_slashing: GossipType.attester_slashing,
  gossip_voluntary_exit: GossipType.voluntary_exit,
  gossip_sync_committee_message: GossipType.sync_committee,
  gossip_sync_committee_contribution_and_proof: GossipType.sync_committee_contribution_and_proof,
  gossip_bls_to_execution_change: GossipType.bls_to_execution_change,
  gossip_execution_payload_envelope: GossipType.execution_payload,
  gossip_data_column_sidecar: GossipType.data_column_sidecar,
  gossip_execution_payload_bid: GossipType.execution_payload_bid,
  gossip_payload_attestation_message: GossipType.payload_attestation_message,
  gossip_proposer_preferences: GossipType.proposer_preferences,
} as const satisfies Record<string, GossipType>;

export function isGossipValidationHandler(topicHandler: string): topicHandler is keyof typeof gossipTopicByHandler {
  return topicHandler in gossipTopicByHandler;
}

function getGossipTopic(topicHandler: string): GossipType {
  if (!isGossipValidationHandler(topicHandler)) {
    throw Error(`Unsupported gossip test handler ${topicHandler}`);
  }
  return gossipTopicByHandler[topicHandler];
}

/** Bid vectors also send the proposer preferences and the payload envelope that a bid needs */
function getMessageTopic(vectorTopic: GossipType, messageName: string): GossipType {
  if (messageName.startsWith("proposer_preferences_")) return GossipType.proposer_preferences;
  if (messageName.startsWith("execution_payload_envelope_")) return GossipType.execution_payload;
  return vectorTopic;
}

function loadMeta(testCaseDir: string): MetaYaml {
  const raw = fs.readFileSync(path.join(testCaseDir, "meta.yaml"), "utf8");
  return loadYaml<MetaYaml>(raw);
}

function loadSszSnappy(testCaseDir: string, name: string): Uint8Array {
  const compressed = fs.readFileSync(path.join(testCaseDir, `${name}.ssz_snappy`));
  return snappyWasm.decompress(compressed);
}

function loadState(testCaseDir: string, fork: ForkName): BeaconStateAllForks {
  const bytes = loadSszSnappy(testCaseDir, "state");
  return sszTypesFor(fork).BeaconState.deserializeToViewDU(bytes) as BeaconStateAllForks;
}

function loadSignedBlock(testCaseDir: string, fork: ForkName, name: string): SignedBeaconBlock {
  return sszTypesFor(fork).SignedBeaconBlock.deserialize(loadSszSnappy(testCaseDir, name)) as SignedBeaconBlock;
}

/**
 * The anchor state with `anchorBlock` as its latest block. Some vectors start the store at a block that their anchor
 * state does not know, which Lodestar cannot do.
 */
function createAnchorStateForBlock(
  fork: ForkName,
  anchorState: BeaconStateAllForks,
  anchorBlock: BeaconBlock,
  config: BeaconConfig
): IBeaconStateView {
  const {slot, proposerIndex, parentRoot, stateRoot, body} = anchorBlock;
  if (anchorState.latestBlockHeader.slot === slot) {
    return createAnchorStateView(anchorState, config);
  }

  const bodyRoot = sszTypesFor(fork).BeaconBlockBody.hashTreeRoot(body);
  anchorState.latestBlockHeader = ssz.phase0.BeaconBlockHeader.toViewDU({
    slot,
    proposerIndex,
    parentRoot,
    stateRoot,
    bodyRoot,
  });
  const anchorStateView = createAnchorStateView(anchorState, config);
  // The chain looks up the state by the state root of the block
  anchorStateView.hashTreeRoot = () => stateRoot;
  return anchorStateView;
}

type FinalizedCheckpoint = {epoch: number; rootHex: RootHex};

function loadBlockRootHex(testCaseDir: string, fork: ForkName, name: string): RootHex {
  const signedBlock = loadSignedBlock(testCaseDir, fork, name);
  return toHex(sszTypesFor(fork).BeaconBlock.hashTreeRoot(signedBlock.message));
}

function resolveFinalizedCheckpoint(
  meta: MetaYaml,
  testCaseDir: string,
  fork: ForkName,
  blockRootsByName: Map<string, RootHex>
): FinalizedCheckpoint | null {
  const cp = meta.finalized_checkpoint;
  if (!cp) return null;

  let rootHex: RootHex | null = null;
  if (cp.root) {
    rootHex = toRootHex(fromHex(cp.root));
  }
  if (cp.block) {
    const blockRootHex = blockRootsByName.get(cp.block) ?? loadBlockRootHex(testCaseDir, fork, cp.block);
    blockRootsByName.set(cp.block, blockRootHex);
    if (rootHex !== null && rootHex !== blockRootHex) {
      throw new Error(`finalized_checkpoint.root does not match root of ${cp.block}`);
    }
    rootHex = blockRootHex;
  }

  if (rootHex === null) {
    throw new Error("finalized_checkpoint must include either root or block");
  }

  if (cp.epoch == null) {
    throw new Error("finalized_checkpoint must include an epoch");
  }
  return {epoch: Number(cp.epoch), rootHex};
}

function setFinalizedCheckpoint(chain: BeaconChain, checkpoint: FinalizedCheckpoint): void {
  const checkpointWithHex = {
    epoch: checkpoint.epoch,
    root: fromHex(checkpoint.rootHex),
    rootHex: checkpoint.rootHex,
  };

  const forkChoice = chain.forkChoice as unknown as {
    fcStore: {
      finalizedCheckpoint: typeof checkpointWithHex;
      unrealizedFinalizedCheckpoint: typeof checkpointWithHex;
    };
    protoArray: {
      finalizedEpoch: number;
      finalizedRoot: RootHex;
    };
    updateHead?: () => unknown;
  };

  forkChoice.fcStore.finalizedCheckpoint = checkpointWithHex;
  forkChoice.fcStore.unrealizedFinalizedCheckpoint = checkpointWithHex;
  forkChoice.protoArray.finalizedEpoch = checkpoint.epoch;
  forkChoice.protoArray.finalizedRoot = checkpoint.rootHex;
  forkChoice.updateHead?.();
}

/** The checkpoint of the states decides whether a builder is active */
function setStateFinalizedCheckpoint(chain: BeaconChain, checkpoint: FinalizedCheckpoint): void {
  const finalizedCheckpoint = {epoch: checkpoint.epoch, root: fromHex(checkpoint.rootHex)};
  const getBlockSlotState = chain.regen.getBlockSlotState.bind(chain.regen);
  chain.regen.getBlockSlotState = async (...args) =>
    Object.defineProperty(await getBlockSlotState(...args), "finalizedCheckpoint", {value: finalizedCheckpoint});
}

function getDataAvailabilityStatusForFork(fork: ForkName): DataAvailabilityStatus {
  switch (fork) {
    case ForkName.deneb:
    case ForkName.electra:
    case ForkName.fulu:
    case ForkName.gloas:
    case ForkName.heze:
    case ForkName.izar:
      return DataAvailabilityStatus.Available;

    default:
      return DataAvailabilityStatus.PreData;
  }
}

function computePostState(
  parentState: IBeaconStateView,
  signedBlock: SignedBeaconBlock,
  fork: ForkName
): IBeaconStateView {
  return parentState.stateTransition(
    {block: signedBlock},
    {
      verifyStateRoot: true,
      verifyProposer: true,
      executionPayloadStatus: ExecutionPayloadStatus.valid,
      dataAvailabilityStatus: getDataAvailabilityStatusForFork(fork),
    },
    {}
  );
}

/** Record the block's payload as received, as `on_execution_payload_envelope` would, with its EL verdict */
function importBlockPayload(
  chain: BeaconChain,
  testCaseDir: string,
  fork: ForkName,
  signedBlock: SignedBeaconBlock<ForkPostGloas>,
  blockRootHex: RootHex,
  payloadName: string,
  payloadStatus: MetaPayloadStatus | undefined
): void {
  const envelopeType = isForkPostGloas(fork)
    ? sszTypesFor(fork).SignedExecutionPayloadEnvelope
    : ssz.gloas.SignedExecutionPayloadEnvelope;
  const envelope = envelopeType.deserialize(loadSszSnappy(testCaseDir, payloadName));
  const {payload} = envelope.message;
  chain.seenPayloadEnvelopeInputCache
    .add({
      blockRootHex,
      block: signedBlock,
      forkName: fork,
      sampledColumns: chain.custodyConfig.sampledColumns,
      custodyColumns: chain.custodyConfig.custodyColumns,
      seenTimestampSec: 0,
      source: PayloadEnvelopeInputSource.gossip,
    })
    .addPayloadEnvelope({envelope, source: PayloadEnvelopeInputSource.gossip, seenTimestampSec: 0});
  chain.forkChoice.onExecutionPayload(
    blockRootHex,
    toRootHex(payload.blockHash),
    payload.blockNumber,
    payload.gasLimit,
    payloadStatus === undefined || payloadStatus === "VALID" ? ExecutionStatus.Valid : ExecutionStatus.Syncing,
    DataAvailabilityStatus.Available
  );
  if (payloadStatus === "INVALIDATED") {
    chain.forkChoice.validateLatestHash({
      executionStatus: ExecutionStatus.Invalid,
      latestValidExecHash: toRootHex(payload.parentHash),
      invalidateFromBlockRoot: blockRootHex,
      invalidateFromBlockHash: toRootHex(payload.blockHash),
      judged: LVHInvalidJudged.FromBlock,
    });
  }
}

function invalidateImportedBlock(chain: BeaconChain, blockRootHex: RootHex, parentRootHex: RootHex): void {
  const parentBlock = chain.forkChoice.getBlockHexDefaultStatus(parentRootHex);
  if (!parentBlock?.executionPayloadBlockHash) {
    throw new Error(`Cannot invalidate ${blockRootHex}: parent ${parentRootHex} has no latest valid execution hash`);
  }
  const block = chain.forkChoice.getBlockHexDefaultStatus(blockRootHex);
  if (!block?.executionPayloadBlockHash) {
    throw new Error(`Cannot invalidate ${blockRootHex}: block has no execution payload hash`);
  }

  chain.forkChoice.validateLatestHash({
    executionStatus: ExecutionStatus.Invalid,
    latestValidExecHash: parentBlock.executionPayloadBlockHash,
    invalidateFromBlockRoot: blockRootHex,
    invalidateFromBlockHash: block.executionPayloadBlockHash,
    judged: LVHInvalidJudged.FromBlock,
  });
}

function isDescendantAtFinalizedCheckpoint(
  chain: BeaconChain,
  blockRootHex: RootHex,
  checkpoint: FinalizedCheckpoint
): boolean {
  try {
    const finalizedSlot = computeStartSlotAtEpoch(checkpoint.epoch);
    return chain.forkChoice.getAncestor(blockRootHex, finalizedSlot).blockRoot === checkpoint.rootHex;
  } catch {
    return false;
  }
}

/** Mirror `PrepareNextSlotScheduler`, which processes the head state to an epoch before the epoch starts */
async function precomputeEpochTransition(chain: BeaconChain): Promise<void> {
  const head = chain.forkChoice.getHead();
  const {currentEpoch} = chain.clock;
  const epochStartSlot = computeStartSlotAtEpoch(currentEpoch);
  if (currentEpoch > computeEpochAtSlot(head.slot) && epochStartSlot - head.slot <= SLOTS_PER_EPOCH) {
    await chain.regen.getBlockSlotState(head, epochStartSlot, {dontTransferCache: true}, RegenCaller.precomputeEpoch);
  }
}

async function getGossipResult(validate: () => Promise<void>): Promise<GossipResult> {
  try {
    await validate();
    return "valid";
  } catch (e) {
    if (e instanceof GossipActionError) {
      return e.action === GossipAction.IGNORE ? "ignore" : "reject";
    }
    throw e;
  }
}

export async function runGossipValidationTest(
  fork: ForkName,
  topicHandler: string,
  testCaseDir: string
): Promise<void> {
  const meta = loadMeta(testCaseDir);
  const topic = getGossipTopic(topicHandler);
  if (meta.topic !== topic) {
    throw Error(`Gossip test topic mismatch for ${topicHandler}: expected ${topic}, got ${meta.topic}`);
  }

  const anchorState = loadState(testCaseDir, fork);
  const testCaseConfig = {...getConfig(fork), ...loadSpecTestConfig(testCaseDir)};
  // Lodestar derives the fork of a state or block from its slot. Some vectors have Gloas states and blocks from before
  // their Gloas fork epoch, so Gloas is active from genesis until the messages are validated.
  const beaconConfig = createBeaconConfig(
    isForkPostGloas(fork) ? {...testCaseConfig, GLOAS_FORK_EPOCH: 0} : testCaseConfig,
    anchorState.genesisValidatorsRoot
  );

  const genesisTimeSec = Number(anchorState.genesisTime);
  const clock = new GossipTestClock(
    genesisTimeSec,
    beaconConfig.SLOT_DURATION_MS / 1000,
    beaconConfig.MAXIMUM_GOSSIP_CLOCK_DISPARITY
  );

  const controller = new AbortController();
  const executionEngineBackend = new ExecutionEngineMockBackend({
    onlyPredefinedResponses: false,
    genesisBlockHash: isExecutionStateType(anchorState)
      ? toHex(anchorState.latestExecutionPayloadHeader.blockHash)
      : ZERO_HASH_HEX,
  });
  const executionEngine = getExecutionEngineFromBackend(executionEngineBackend, {
    signal: controller.signal,
    logger: testLogger("executionEngine"),
  });
  const anchorStateView = meta.blocks
    ? createAnchorStateForBlock(
        fork,
        anchorState,
        loadSignedBlock(testCaseDir, fork, meta.blocks[0].block).message,
        beaconConfig
      )
    : createAnchorStateView(anchorState, beaconConfig);

  const chain = new BeaconChain(
    {
      ...defaultChainOptions,
      // Disable non-spec maxSkipSlots check for conformance tests
      maxSkipSlots: undefined,
      blsVerifyAllMainThread: true,
      disableArchiveOnCheckpoint: true,
      disableLightClientServerOnImportBlockHead: true,
      disableOnBlockError: true,
      disablePrepareNextSlot: true,
      proposerBoost: true,
      proposerBoostReorg: true,
    },
    {
      privateKey: await generateKeyPair("secp256k1"),
      config: beaconConfig,
      pubkeyCache,
      db: getMockedBeaconDb(),
      dataDir: ".",
      dbName: ",",
      logger: testLogger("spec-gossip"),
      processShutdownCallback: () => {},
      clock,
      metrics: null,
      validatorMonitor: null,
      anchorState: anchorStateView,
      isAnchorStateFinalized: true,
      earliestAvailableSlot: anchorStateView.slot,
      executionEngine,
      executionBuilder: undefined,
    }
  );

  chain.emitter.removeAllListeners(ChainEvent.forkChoiceFinalized);

  try {
    const blockRootsByName = new Map<string, RootHex>();
    const blockStatesByRoot = new Map<RootHex, IBeaconStateView>();
    const rejectedFailedBlockRoots = new Set<RootHex>();
    const envelopeResults = new Map<string, GossipResult>();

    const importPayload = async (
      signedBlock: SignedBeaconBlock<ForkPostGloas>,
      blockRootHex: RootHex,
      payloadName: string,
      payloadStatus: MetaPayloadStatus | undefined
    ): Promise<void> => {
      // Lodestar ignores the envelope of an imported payload as already known, the spec only one that was seen on
      // gossip. An envelope that is also a message is therefore validated before its payload is imported.
      if (meta.messages.some(({message}) => message === payloadName)) {
        const envelope = sszTypesFor(fork as ForkPostGloas).SignedExecutionPayloadEnvelope.deserialize(
          loadSszSnappy(testCaseDir, payloadName)
        );
        envelopeResults.set(
          payloadName,
          await getGossipResult(() => validateGossipExecutionPayloadEnvelope(chain, envelope))
        );
      }
      importBlockPayload(chain, testCaseDir, fork, signedBlock, blockRootHex, payloadName, payloadStatus);
    };

    if (meta.blocks) {
      for (const [index, blockEntry] of meta.blocks.entries()) {
        const signedBlock = loadSignedBlock(testCaseDir, fork, blockEntry.block);
        const slot = signedBlock.message.slot;
        const blockRootHex = toHex(beaconConfig.getForkTypes(slot).BeaconBlock.hashTreeRoot(signedBlock.message));
        blockRootsByName.set(blockEntry.block, blockRootHex);

        if (index === 0) {
          // We assume the first block in meta.blocks is the anchor block whose post-state is
          // the loaded anchor state. Assert this to avoid silently mis-seeding the state map.
          if (blockEntry.failed) {
            throw new Error(`First block ${blockEntry.block} must not be marked as failed`);
          }
          if (slot !== anchorState.slot) {
            throw new Error(`First block slot ${slot} does not match anchor state slot ${anchorState.slot}`);
          }
          blockStatesByRoot.set(blockRootHex, anchorStateView);
          if (blockEntry.payload) {
            await importPayload(
              signedBlock as SignedBeaconBlock<ForkPostGloas>,
              blockRootHex,
              blockEntry.payload,
              blockEntry.payload_status
            );
          }
          continue;
        }

        // A block that is queued for processing is not known to fork choice
        if (blockEntry.pending) continue;

        const parentRootHex = toRootHex(signedBlock.message.parentRoot);
        const parentState = blockStatesByRoot.get(parentRootHex);
        if (!parentState) {
          if (blockEntry.failed) {
            rejectedFailedBlockRoots.add(blockRootHex);
            continue;
          }
          throw new Error(`Missing parent state for ${blockEntry.block} with parent ${parentRootHex}`);
        }

        // Failed blocks only need a post-state if they'll be imported into fork-choice
        // (payload_status=VALID). Skip the state transition otherwise — it would be wasted
        // work, and would throw for fixtures that intentionally include consensus-invalid blocks.
        if (blockEntry.failed && blockEntry.payload_status !== "VALID") {
          rejectedFailedBlockRoots.add(blockRootHex);
          continue;
        }

        const postState = computePostState(parentState, signedBlock, fork);

        if (blockEntry.failed) {
          // payload_status === "VALID" (filtered above)
          clock.setSlot(slot);
          chain.forkChoice.updateTime(slot);
          chain.forkChoice.onBlock(
            signedBlock.message,
            postState,
            0,
            0,
            slot,
            ExecutionStatus.Valid,
            getDataAvailabilityStatusForFork(fork)
          );
          blockStatesByRoot.set(blockRootHex, postState);
          continue;
        }

        // Post-gloas the status belongs to the block's payload, applied when the payload is imported below
        if (blockEntry.payload_status === "INVALIDATED" && !isForkPostGloas(fork)) {
          clock.setSlot(slot);
          chain.forkChoice.updateTime(slot);
          chain.forkChoice.onBlock(
            signedBlock.message,
            postState,
            0,
            0,
            slot,
            ExecutionStatus.Syncing,
            getDataAvailabilityStatusForFork(fork)
          );
          blockStatesByRoot.set(blockRootHex, postState);
          invalidateImportedBlock(chain, blockRootHex, parentRootHex);
          continue;
        }

        clock.setSlot(slot);
        chain.forkChoice.updateTime(slot);

        // A late block arrives at the end of its slot
        const seenTimestampSec = blockEntry.late ? computeTimeAtSlot(beaconConfig, slot + 1, genesisTimeSec) : 0;
        const blockProps = {
          forkName: fork,
          blockRootHex,
          source: BlockInputSource.gossip,
          seenTimestampSec,
          daOutOfRange: true,
        };
        let blockImport: IBlockInput;
        if (isForkPostGloas(fork)) {
          blockImport = BlockInputNoData.createFromBlock({
            ...blockProps,
            block: signedBlock as SignedBeaconBlock<ForkPostGloas>,
          });
          // Mirror gossip block handler: seed the envelope input so envelope vectors find their block
          chain.seenPayloadEnvelopeInputCache.add({
            blockRootHex,
            block: signedBlock as SignedBeaconBlock<ForkPostGloas>,
            forkName: fork,
            sampledColumns: chain.custodyConfig.sampledColumns,
            custodyColumns: chain.custodyConfig.custodyColumns,
            seenTimestampSec: 0,
            source: PayloadEnvelopeInputSource.gossip,
          });
        } else if (isForkPostFulu(fork)) {
          blockImport = BlockInputColumns.createFromBlock({
            ...blockProps,
            block: signedBlock as SignedBeaconBlock<ForkPostFulu & ForkPreGloas>,
            sampledColumns: [],
            custodyColumns: [],
          });
        } else {
          blockImport = BlockInputPreData.createFromBlock({
            ...blockProps,
            block: signedBlock as SignedBeaconBlock<ForkPreFulu>,
          });
        }

        await chain.processBlock(blockImport, {
          seenTimestampSec,
          importAttestations: AttestationImportOpt.Force,
          validSignatures: false,
        });

        blockStatesByRoot.set(blockRootHex, postState);
        if (blockEntry.payload) {
          await importPayload(
            signedBlock as SignedBeaconBlock<ForkPostGloas>,
            blockRootHex,
            blockEntry.payload,
            blockEntry.payload_status
          );
        }
      }
    }

    (chain as {config: BeaconConfig}).config = createBeaconConfig(testCaseConfig, anchorState.genesisValidatorsRoot);

    // The spec only marks the proposer of a gossip block as seen, Lodestar that of every imported block
    chain.seenBlockProposers["proposerIndexesBySlot"].clear();

    // Most of the vectors sign unknown blocks. Lodestar ignores those ahead of the spec, see
    // https://github.com/ethereum/consensus-specs/pull/4015
    if (topic === GossipType.sync_committee || topic === GossipType.sync_committee_contribution_and_proof) {
      chain.forkChoice.hasBlockHex = () => true;
    }

    const finalizedCheckpoint = resolveFinalizedCheckpoint(meta, testCaseDir, fork, blockRootsByName);
    if (finalizedCheckpoint) {
      // The bid and preferences rules only consult the finalized checkpoint of the state. The bid vectors finalize the
      // epoch before the current one, which a chain cannot. Fork choice would no longer know the dependent block of the
      // preferences, which is older than the finalized block.
      if (topic === GossipType.execution_payload_bid) {
        setStateFinalizedCheckpoint(chain, finalizedCheckpoint);
      } else {
        setFinalizedCheckpoint(chain, finalizedCheckpoint);
      }
    }

    const failedBlockRoots = new Set<RootHex>(
      (meta.blocks ?? [])
        .filter((blockEntry) => blockEntry.failed === true)
        .map((blockEntry) => {
          const rootHex = blockRootsByName.get(blockEntry.block);
          if (!rootHex) throw new Error(`Missing cached root for block ${blockEntry.block}`);
          return rootHex;
        })
    );

    for (const message of meta.messages) {
      if (message.current_time_ms !== undefined) {
        clock.setCurrentTimeMs(Number(message.current_time_ms));
        await precomputeEpochTransition(chain);
      }

      const result =
        envelopeResults.get(message.message) ??
        (await getGossipResult(() =>
          validateMessageForTopic(
            chain,
            fork,
            getMessageTopic(topic, message.message),
            testCaseDir,
            message,
            failedBlockRoots,
            rejectedFailedBlockRoots,
            finalizedCheckpoint
          )
        ));

      expect(result).toEqualWithMessage(
        message.expected,
        `Unexpected gossip result for ${topicHandler}/${path.basename(testCaseDir)}/${message.message}`
      );
    }
  } finally {
    controller.abort();
    await chain.close();
  }
}

async function validateMessageForTopic(
  chain: BeaconChain,
  fork: ForkName,
  topic: GossipType,
  testCaseDir: string,
  message: MetaYaml["messages"][number],
  failedBlockRoots: Set<RootHex>,
  rejectedFailedBlockRoots: Set<RootHex>,
  finalizedCheckpoint: FinalizedCheckpoint | null
): Promise<void> {
  const bytes = rejectOnInvalidSerializedBytes(() => loadSszSnappy(testCaseDir, message.message));

  switch (topic) {
    case GossipType.beacon_block: {
      const signedBlock = rejectOnInvalidSerializedBytes(() => sszTypesFor(fork).SignedBeaconBlock.deserialize(bytes));
      const parentRootHex = toRootHex(signedBlock.message.parentRoot);

      if (rejectedFailedBlockRoots.has(parentRootHex)) {
        throw new GossipActionError(GossipAction.REJECT, {code: "SPEC_PARENT_BLOCK_FAILED"});
      }

      if (
        finalizedCheckpoint !== null &&
        !isDescendantAtFinalizedCheckpoint(chain, parentRootHex, finalizedCheckpoint)
      ) {
        throw new GossipActionError(GossipAction.REJECT, {code: "SPEC_FINALIZED_NOT_ANCESTOR"});
      }

      await validateGossipBlock(chain.config, chain, signedBlock, fork);
      chain.seenBlockProposers.add(
        signedBlock.message.slot,
        signedBlock.message.proposerIndex,
        toRootHex(sszTypesFor(fork).BeaconBlock.hashTreeRoot(signedBlock.message))
      );
      break;
    }

    case GossipType.beacon_aggregate_and_proof: {
      const aggregate = rejectOnInvalidSerializedBytes(() =>
        sszTypesFor(fork).SignedAggregateAndProof.deserialize(bytes)
      );
      const beaconBlockRootHex = toRootHex(aggregate.message.aggregate.data.beaconBlockRoot);

      if (failedBlockRoots.has(beaconBlockRootHex)) {
        throw new GossipActionError(GossipAction.REJECT, {code: "SPEC_BLOCK_FAILED_VALIDATION"});
      }

      if (
        finalizedCheckpoint !== null &&
        !isDescendantAtFinalizedCheckpoint(chain, beaconBlockRootHex, finalizedCheckpoint)
      ) {
        throw new GossipActionError(GossipAction.IGNORE, {code: "SPEC_FINALIZED_NOT_ANCESTOR"});
      }

      await validateGossipAggregateAndProof(fork, chain, aggregate, bytes);
      break;
    }

    case GossipType.beacon_attestation: {
      const attestation = rejectOnInvalidSerializedBytes(() =>
        isForkPostElectra(fork)
          ? sszTypesFor(fork).SingleAttestation.deserialize(bytes)
          : sszTypesFor(fork).Attestation.deserialize(bytes)
      );
      const beaconBlockRootHex = toRootHex(attestation.data.beaconBlockRoot);

      if (failedBlockRoots.has(beaconBlockRootHex)) {
        throw new GossipActionError(GossipAction.REJECT, {code: "SPEC_BLOCK_FAILED_VALIDATION"});
      }

      if (
        finalizedCheckpoint !== null &&
        !isDescendantAtFinalizedCheckpoint(chain, beaconBlockRootHex, finalizedCheckpoint)
      ) {
        throw new GossipActionError(GossipAction.IGNORE, {code: "SPEC_FINALIZED_NOT_ANCESTOR"});
      }

      const attDataBase64 = getBeaconAttestationGossipIndex(fork, bytes);
      const attSlot = getSlotFromBeaconAttestationSerialized(fork, bytes);
      if (attDataBase64 == null || attSlot == null) {
        throw new GossipActionError(GossipAction.REJECT, {code: "SPEC_INVALID_ATTESTATION_SERIALIZATION"});
      }

      const gossipAttestation: GossipAttestation = {
        attestation: null,
        serializedData: bytes,
        attSlot,
        attDataBase64,
        subnet: Number(message.subnet_id ?? 0),
      };

      const batchResult = await validateGossipAttestationsSameAttData(fork, chain, [gossipAttestation]);
      const first = batchResult.results[0];
      if (first?.err) throw first.err;
      break;
    }

    case GossipType.proposer_slashing: {
      const slashing = rejectOnInvalidSerializedBytes(() => sszTypesFor(fork).ProposerSlashing.deserialize(bytes));
      const verifiedDomain = await validateGossipProposerSlashing(chain, slashing);
      // Mirror gossip handler: insert into opPool so duplicate detection works
      chain.opPool.insertProposerSlashing(slashing, verifiedDomain);
      break;
    }

    case GossipType.attester_slashing: {
      const slashing = rejectOnInvalidSerializedBytes(() => sszTypesFor(fork).AttesterSlashing.deserialize(bytes));
      const verifiedDomains = await validateGossipAttesterSlashing(chain, slashing);
      // Mirror gossip handler: insert into opPool + fork choice
      chain.opPool.insertAttesterSlashing(fork, slashing, verifiedDomains);
      chain.forkChoice.onAttesterSlashing(slashing);
      break;
    }

    case GossipType.voluntary_exit: {
      const exit = rejectOnInvalidSerializedBytes(() => sszTypesFor(fork).SignedVoluntaryExit.deserialize(bytes));
      await validateGossipVoluntaryExit(chain, exit);
      // Mirror gossip handler: insert into opPool so duplicate detection works
      chain.opPool.insertVoluntaryExit(exit);
      break;
    }

    case GossipType.sync_committee: {
      const syncCommitteeMessage = rejectOnInvalidSerializedBytes(() =>
        ssz.altair.SyncCommitteeMessage.deserialize(bytes)
      );

      if (failedBlockRoots.has(toRootHex(syncCommitteeMessage.beaconBlockRoot))) {
        throw new GossipActionError(GossipAction.REJECT, {code: "SPEC_BLOCK_FAILED_VALIDATION"});
      }

      await validateGossipSyncCommittee(chain, syncCommitteeMessage, Number(message.subnet_id ?? 0));
      break;
    }

    case GossipType.sync_committee_contribution_and_proof: {
      const signedContributionAndProof = rejectOnInvalidSerializedBytes(() =>
        ssz.altair.SignedContributionAndProof.deserialize(bytes)
      );

      if (failedBlockRoots.has(toRootHex(signedContributionAndProof.message.contribution.beaconBlockRoot))) {
        throw new GossipActionError(GossipAction.REJECT, {code: "SPEC_BLOCK_FAILED_VALIDATION"});
      }

      await validateSyncCommitteeGossipContributionAndProof(chain, signedContributionAndProof);
      break;
    }

    case GossipType.bls_to_execution_change: {
      const blsToExecutionChange = rejectOnInvalidSerializedBytes(() =>
        ssz.capella.SignedBLSToExecutionChange.deserialize(bytes)
      );
      if (chain.clock.currentEpoch < chain.config.CAPELLA_FORK_EPOCH) {
        throw new GossipActionError(GossipAction.IGNORE, {code: "SPEC_PRE_CAPELLA"});
      }
      await validateGossipBlsToExecutionChange(chain, blsToExecutionChange);
      // Mirror gossip handler: insert into opPool so duplicate detection works
      chain.opPool.insertBlsToExecutionChange(blsToExecutionChange);
      break;
    }

    case GossipType.data_column_sidecar: {
      if (!isForkPostGloas(fork)) {
        const columnSidecar = rejectOnInvalidSerializedBytes(() => ssz.fulu.DataColumnSidecar.deserialize(bytes));
        const blockHeader = columnSidecar.signedBlockHeader.message;
        const {slot, proposerIndex} = blockHeader;
        const blockRootHex = toRootHex(ssz.phase0.BeaconBlockHeader.hashTreeRoot(blockHeader));
        const parentRootHex = toRootHex(blockHeader.parentRoot);

        // Mirror gossip handler: ignore a sidecar that is already known
        if (chain.seenDataColumnSidecars.isKnown(slot, proposerIndex, columnSidecar.index, blockRootHex)) {
          throw new GossipActionError(GossipAction.IGNORE, {code: "SPEC_SIDECAR_KNOWN"});
        }

        if (failedBlockRoots.has(parentRootHex)) {
          throw new GossipActionError(GossipAction.REJECT, {code: "SPEC_PARENT_BLOCK_FAILED"});
        }

        await validateGossipFuluDataColumnSidecar(chain, columnSidecar, Number(message.subnet_id ?? 0), null);
        chain.seenDataColumnSidecars.add(slot, proposerIndex, columnSidecar.index, blockRootHex);
        break;
      }

      const columnSidecar = rejectOnInvalidSerializedBytes(() =>
        sszTypesFor(fork as ForkPostGloas).DataColumnSidecar.deserialize(bytes)
      );
      const blockRootHex = toRootHex(columnSidecar.beaconBlockRoot);

      // Mirror network processor: drop a sidecar of a future slot
      if (columnSidecar.slot > chain.clock.currentSlotWithGossipDisparity) {
        throw new GossipActionError(GossipAction.IGNORE, {code: "SPEC_FUTURE_SLOT"});
      }

      if (failedBlockRoots.has(blockRootHex)) {
        throw new GossipActionError(GossipAction.REJECT, {code: "SPEC_BLOCK_FAILED_VALIDATION"});
      }

      // Mirror gossip handler: ignore a sidecar of an unknown block and one that is already known
      const payloadInput = chain.seenPayloadEnvelopeInputCache.get(blockRootHex);
      if (!payloadInput || payloadInput.hasColumn(columnSidecar.index)) {
        throw new GossipActionError(GossipAction.IGNORE, {code: "SPEC_BLOCK_UNKNOWN_OR_SIDECAR_KNOWN"});
      }

      await validateGossipGloasDataColumnSidecar(
        chain,
        payloadInput,
        columnSidecar,
        Number(message.subnet_id ?? 0),
        null
      );
      payloadInput.addColumn({columnSidecar, source: PayloadEnvelopeInputSource.gossip, seenTimestampSec: 0});
      break;
    }

    case GossipType.payload_attestation_message: {
      const payloadAttestationMessage = rejectOnInvalidSerializedBytes(() =>
        sszTypesFor(fork as ForkPostGloas).PayloadAttestationMessage.deserialize(bytes)
      );

      if (failedBlockRoots.has(toRootHex(payloadAttestationMessage.data.beaconBlockRoot))) {
        throw new GossipActionError(GossipAction.REJECT, {code: "SPEC_BLOCK_FAILED_VALIDATION"});
      }

      await validateGossipPayloadAttestationMessage(chain, payloadAttestationMessage);
      break;
    }

    case GossipType.proposer_preferences: {
      const preferences = rejectOnInvalidSerializedBytes(() =>
        sszTypesFor(fork as ForkPostGloas).SignedProposerPreferences.deserialize(bytes)
      );
      await validateGossipProposerPreferences(chain, preferences);
      break;
    }

    case GossipType.execution_payload_bid: {
      const bid = rejectOnInvalidSerializedBytes(() =>
        sszTypesFor(fork as ForkPostGloas).SignedExecutionPayloadBid.deserialize(bytes)
      );
      await validateGossipExecutionPayloadBid(chain, bid);
      break;
    }

    case GossipType.execution_payload: {
      const envelopeType = isForkPostGloas(fork)
        ? sszTypesFor(fork).SignedExecutionPayloadEnvelope
        : ssz.gloas.SignedExecutionPayloadEnvelope;
      const signedEnvelope = rejectOnInvalidSerializedBytes(() => envelopeType.deserialize(bytes));
      const blockRootHex = toRootHex(signedEnvelope.message.beaconBlockRoot);

      if (failedBlockRoots.has(blockRootHex)) {
        throw new GossipActionError(GossipAction.REJECT, {code: "SPEC_BLOCK_FAILED_VALIDATION"});
      }

      // Mirror gossip handler: check the transaction count before the envelope is deserialized
      validateGossipExecutionPayloadEnvelopeSerialized(chain, bytes);
      await validateGossipExecutionPayloadEnvelope(chain, signedEnvelope);
      // Mirror gossip handler: attach the envelope so duplicate detection works
      chain.seenPayloadEnvelopeInputCache.get(blockRootHex)?.addPayloadEnvelope({
        envelope: signedEnvelope,
        source: PayloadEnvelopeInputSource.gossip,
        seenTimestampSec: 0,
      });
      break;
    }

    default:
      throw new Error(`Unknown gossip topic: ${topic}`);
  }
}

function rejectOnInvalidSerializedBytes<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof Error) {
      throw new GossipActionError(GossipAction.REJECT, {code: "SPEC_INVALID_SERIALIZED_BYTES"});
    }
    throw e;
  }
}
