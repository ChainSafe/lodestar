import {EventEmitter} from "node:events";
import fs from "node:fs";
import path from "node:path";
import {generateKeyPair} from "@libp2p/crypto/keys";
import {expect} from "vitest";
import snappyWasm from "@chainsafe/snappy-wasm";
import {createBeaconConfig} from "@lodestar/config";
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
  isForkPostElectra,
  isForkPostFulu,
  isForkPostGloas,
} from "@lodestar/params";
import {
  BeaconStateAllForks,
  BeaconStateView,
  DataAvailabilityStatus,
  ExecutionPayloadStatus,
  IBeaconStateView,
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
  createCachedBeaconState,
  isExecutionStateType,
} from "@lodestar/state-transition";
import {RootHex, SignedBeaconBlock, ssz, sszTypesFor} from "@lodestar/types";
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
import {GossipAction, GossipActionError, GossipErrorCode} from "../../../src/chain/errors/gossipValidation.js";
import {BeaconChain, ChainEvent} from "../../../src/chain/index.js";
import {defaultChainOptions} from "../../../src/chain/options.js";
import {validateGossipAggregateAndProof} from "../../../src/chain/validation/aggregateAndProof.js";
import {GossipAttestation, validateGossipAttestationsSameAttData} from "../../../src/chain/validation/attestation.js";
import {validateGossipAttesterSlashing} from "../../../src/chain/validation/attesterSlashing.js";
import {validateGossipBlock} from "../../../src/chain/validation/block.js";
import {validateGossipBlsToExecutionChange} from "../../../src/chain/validation/blsToExecutionChange.js";
import {validateGossipExecutionPayloadEnvelope} from "../../../src/chain/validation/executionPayloadEnvelope.js";
import {validateGossipInclusionList} from "../../../src/chain/validation/inclusionList.js";
import {validateGossipProposerSlashing} from "../../../src/chain/validation/proposerSlashing.js";
import {validateGossipSyncCommittee} from "../../../src/chain/validation/syncCommittee.js";
import {validateSyncCommitteeGossipContributionAndProof} from "../../../src/chain/validation/syncCommitteeContributionAndProof.js";
import {validateGossipVoluntaryExit} from "../../../src/chain/validation/voluntaryExit.js";
import {ZERO_HASH_HEX} from "../../../src/constants/constants.js";
import {ExecutionEngineMockBackend} from "../../../src/execution/engine/mock.js";
import {getExecutionEngineFromBackend} from "../../../src/execution/index.js";
import {GossipType} from "../../../src/network/gossip/interface.js";
import {createExtractBlockSlotRootFns} from "../../../src/network/processor/extractSlotRootFns.js";
import type {IClock} from "../../../src/util/clock.js";
import {
  getBeaconAttestationGossipIndex,
  getSlotFromBeaconAttestationSerialized,
  isFarFutureSlotAtOffset,
} from "../../../src/util/sszBytes.js";
import {getMockedBeaconDb} from "../../mocks/mockedBeaconDb.js";
import {loadSpecTestConfig} from "./loadSpecTestConfig.js";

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

interface MetaYaml {
  topic: GossipType;
  blocks?: {block: string; failed?: boolean; payload_status?: MetaPayloadStatus; payload?: string}[];
  finalized_checkpoint?: {epoch: bigint; root?: string; block?: string};
  messages: {
    current_time_ms?: bigint;
    subnet_id?: bigint;
    message: string;
    expected: "valid" | "ignore" | "reject";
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
  gossip_inclusion_list: GossipType.inclusion_list,
  gossip_execution_payload_envelope: GossipType.execution_payload,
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
  return sszTypesFor(fork).BeaconState.deserializeToViewDU(bytes);
}

type FinalizedCheckpoint = {epoch: number; rootHex: RootHex};

function loadBlockRootHex(testCaseDir: string, fork: ForkName, name: string): RootHex {
  const signedBlock = sszTypesFor(fork).SignedBeaconBlock.deserialize(loadSszSnappy(testCaseDir, name));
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

function getDataAvailabilityStatusForFork(fork: ForkName): DataAvailabilityStatus {
  switch (fork) {
    case ForkName.deneb:
    case ForkName.electra:
    case ForkName.fulu:
    case ForkName.gloas:
    case ForkName.heze:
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
  const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.deserialize(loadSszSnappy(testCaseDir, payloadName));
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
  chain.forkChoice.recordPayloadInclusionListSatisfaction(blockRootHex, true);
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

function mapErrorToResult(e: unknown): "valid" | "ignore" | "reject" {
  if (e instanceof GossipActionError) {
    return e.action === GossipAction.IGNORE ? "ignore" : "reject";
  }
  throw e;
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
  const beaconConfig = createBeaconConfig(testCaseConfig, anchorState.genesisValidatorsRoot);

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
  pubkeyCache.syncPubkeys(anchorState.validators.getAllReadonlyValues());
  const cachedState = createCachedBeaconState(
    anchorState,
    {config: beaconConfig, pubkeyCache},
    {skipSyncPubkeys: true}
  );
  const anchorStateView = new BeaconStateView(cachedState);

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

    if (meta.blocks) {
      for (const [index, blockEntry] of meta.blocks.entries()) {
        const signedBlock = sszTypesFor(fork).SignedBeaconBlock.deserialize(
          loadSszSnappy(testCaseDir, blockEntry.block)
        );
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
            importBlockPayload(
              chain,
              testCaseDir,
              fork,
              signedBlock as SignedBeaconBlock<ForkPostGloas>,
              blockRootHex,
              blockEntry.payload,
              blockEntry.payload_status
            );
          }
          continue;
        }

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

        const blockProps = {
          forkName: fork,
          blockRootHex,
          source: BlockInputSource.gossip,
          seenTimestampSec: 0,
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
          seenTimestampSec: 0,
          importAttestations: AttestationImportOpt.Force,
          validSignatures: false,
        });

        blockStatesByRoot.set(blockRootHex, postState);
        if (blockEntry.payload) {
          importBlockPayload(
            chain,
            testCaseDir,
            fork,
            signedBlock as SignedBeaconBlock<ForkPostGloas>,
            blockRootHex,
            blockEntry.payload,
            blockEntry.payload_status
          );
        }
      }
    }

    const finalizedCheckpoint = resolveFinalizedCheckpoint(meta, testCaseDir, fork, blockRootsByName);
    if (finalizedCheckpoint) {
      setFinalizedCheckpoint(chain, finalizedCheckpoint);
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
      }

      let result: "valid" | "ignore" | "reject";
      try {
        await validateMessageForTopic(
          chain,
          fork,
          topic,
          testCaseDir,
          message,
          failedBlockRoots,
          rejectedFailedBlockRoots,
          finalizedCheckpoint
        );
        result = "valid";
      } catch (e) {
        result = mapErrorToResult(e);
      }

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
      ignoreFarFutureSlot(topic, fork, bytes);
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
      ignoreFarFutureSlot(topic, fork, bytes);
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
          ? ssz.electra.SingleAttestation.deserialize(bytes)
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
      ignoreFarFutureSlot(topic, fork, bytes);
      const exit = rejectOnInvalidSerializedBytes(() => sszTypesFor(fork).SignedVoluntaryExit.deserialize(bytes));
      await validateGossipVoluntaryExit(chain, exit);
      // Mirror gossip handler: insert into opPool so duplicate detection works
      chain.opPool.insertVoluntaryExit(exit);
      break;
    }

    case GossipType.sync_committee: {
      ignoreFarFutureSlot(topic, fork, bytes);
      const syncCommitteeMessage = rejectOnInvalidSerializedBytes(() =>
        ssz.altair.SyncCommitteeMessage.deserialize(bytes)
      );
      await validateGossipSyncCommittee(chain, syncCommitteeMessage, Number(message.subnet_id ?? 0));
      break;
    }

    case GossipType.sync_committee_contribution_and_proof: {
      const signedContributionAndProof = rejectOnInvalidSerializedBytes(() =>
        ssz.altair.SignedContributionAndProof.deserialize(bytes)
      );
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

    case GossipType.inclusion_list: {
      const signedInclusionList = rejectOnInvalidSerializedBytes(() => ssz.heze.SignedInclusionList.deserialize(bytes));
      const {committeeIndices} = await validateGossipInclusionList(chain, signedInclusionList);
      // Mirror gossip handler: store the list so later vectors see it
      chain.inclusionListStore.process(signedInclusionList, committeeIndices, true);
      break;
    }

    case GossipType.execution_payload: {
      const signedEnvelope = rejectOnInvalidSerializedBytes(() =>
        ssz.gloas.SignedExecutionPayloadEnvelope.deserialize(bytes)
      );
      const blockRootHex = toRootHex(signedEnvelope.message.beaconBlockRoot);

      if (failedBlockRoots.has(blockRootHex)) {
        throw new GossipActionError(GossipAction.REJECT, {code: "SPEC_BLOCK_FAILED_VALIDATION"});
      }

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

const extractSlotRootFns = createExtractBlockSlotRootFns();

/**
 * Mirror the network processor, which drops a slot >= 2^32 as a future slot, and the gossip handlers, which ignore it,
 * before deserializing
 */
function ignoreFarFutureSlot(topic: GossipType, fork: ForkName, bytes: Uint8Array): void {
  const isFarFutureSlot =
    topic === GossipType.sync_committee || topic === GossipType.voluntary_exit
      ? isFarFutureSlotAtOffset(bytes, 0)
      : (extractSlotRootFns[topic]?.(bytes, fork)?.slot ?? 0) >= 2 ** 32;
  if (isFarFutureSlot) {
    throw new GossipActionError(GossipAction.IGNORE, {code: GossipErrorCode.FUTURE_SLOT});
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
