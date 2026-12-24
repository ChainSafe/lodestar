import fs from "node:fs";
import path from "node:path";
import {generateKeyPair} from "@libp2p/crypto/keys";
import {expect, vi} from "vitest";
import snappyWasm from "@chainsafe/snappy-wasm";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {testLogger} from "@lodestar/logger/test-utils";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName, ForkPostGloas, SLOTS_PER_EPOCH, isForkPostGloas} from "@lodestar/params";
import {
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
  computeTimeAtSlot,
  isExecutionStateType,
} from "@lodestar/state-transition";
import {Epoch, RootHex, SignedBeaconBlock, Slot, sszTypesFor} from "@lodestar/types";
import {fromHex, loadYaml, toHex, toRootHex} from "@lodestar/utils";
import {BlockInputSource} from "../../../src/chain/blocks/blockInput/index.js";
import {
  PayloadEnvelopeInput,
  PayloadEnvelopeInputSource,
} from "../../../src/chain/blocks/payloadEnvelopeInput/index.js";
import {AttestationImportOpt} from "../../../src/chain/blocks/types.js";
import {
  AttestationErrorCode,
  AttestationErrorType,
  BlockErrorCode,
  BlockErrorType,
  DataColumnSidecarErrorCode,
  DataColumnSidecarErrorType,
  ExecutionPayloadEnvelopeErrorCode,
  ExecutionPayloadEnvelopeErrorType,
  GossipAction,
  GossipActionError,
  PayloadAttestationErrorCode,
  PayloadAttestationErrorType,
} from "../../../src/chain/errors/index.js";
import {BeaconChain} from "../../../src/chain/index.js";
import {defaultChainOptions} from "../../../src/chain/options.js";
import {RegenCaller} from "../../../src/chain/regen/interface.js";
import {ZERO_HASH_HEX} from "../../../src/constants/constants.js";
import {ExecutionPayloadStatus} from "../../../src/execution/engine/interface.js";
import {ExecutionEngineMockBackend} from "../../../src/execution/engine/mock.js";
import {getExecutionEngineFromBackend} from "../../../src/execution/index.js";
import {INetworkCore} from "../../../src/network/core/index.js";
import {NetworkEventBus} from "../../../src/network/events.js";
import {
  BatchGossipHandlerFn,
  GossipHandlerFn,
  GossipHandlerParam,
  GossipHandlers,
  GossipTopic,
  GossipType,
} from "../../../src/network/gossip/interface.js";
import {AggregatorTracker} from "../../../src/network/processor/aggregatorTracker.js";
import {getGossipHandlers} from "../../../src/network/processor/gossipHandlers.js";
import {nextEventLoop} from "../../../src/util/eventLoop.js";
import {getBeaconAttestationGossipIndex, getSlotFromBeaconAttestationSerialized} from "../../../src/util/sszBytes.js";
import {getMockedBeaconDb} from "../../mocks/mockedBeaconDb.js";
import {loadSpecTestConfig} from "./loadSpecTestConfig.js";
import {createBeaconStateViewForTest} from "./stateTransition.js";

type GossipResult = "valid" | "ignore" | "reject";

type UnknownBlockErrorType =
  | AttestationErrorType
  | BlockErrorType
  | DataColumnSidecarErrorType
  | ExecutionPayloadEnvelopeErrorType
  | PayloadAttestationErrorType;

type MetaBlock = {
  block: string;
  failed?: boolean;
  pending?: boolean;
  payload_status?: "VALID" | "NOT_VALIDATED" | "INVALIDATED";
  payload?: string;
  late?: boolean;
};

interface MetaYaml {
  topic: GossipType;
  blocks?: MetaBlock[];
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
  gossip_data_column_sidecar: GossipType.data_column_sidecar,
  gossip_execution_payload_envelope: GossipType.execution_payload,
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

/** The block has to be in fork choice, a node cannot finalize a block that it does not have */
function setFinalizedCheckpoint(chain: BeaconChain, epoch: Epoch, rootHex: RootHex): void {
  expect(chain.forkChoice.hasBlockHex(rootHex), `Finalized block ${rootHex} is not in fork choice`).toBe(true);
  const checkpointWithHex = {epoch, root: fromHex(rootHex), rootHex};

  const forkChoice = chain.forkChoice as unknown as {
    fcStore: {
      finalizedCheckpoint: typeof checkpointWithHex;
      unrealizedFinalizedCheckpoint: typeof checkpointWithHex;
    };
    protoArray: {
      finalizedEpoch: number;
      finalizedRoot: RootHex;
    };
  };

  forkChoice.fcStore.finalizedCheckpoint = checkpointWithHex;
  forkChoice.fcStore.unrealizedFinalizedCheckpoint = checkpointWithHex;
  forkChoice.protoArray.finalizedEpoch = epoch;
  forkChoice.protoArray.finalizedRoot = rootHex;
}

/** Reading the current slot makes the clock emit all slots up to the new time */
function setTime(chain: BeaconChain, timeMs: number): Slot {
  vi.setSystemTime(timeMs);
  return chain.clock.currentSlot;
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

/**
 * Lodestar drops a block that fails the import, so it reports the block as unknown where the spec knows that it is
 * invalid. Only this error is translated, and only for a block that the vector marks as failed.
 */
export function getGossipResult(e: unknown, failedBlocks: Map<RootHex, MetaBlock>): GossipResult {
  // Any other error is a bug and not a verdict
  if (!(e instanceof GossipActionError)) throw e;

  const error: UnknownBlockErrorType = e.type;
  switch (error.code) {
    case BlockErrorCode.PARENT_BLOCK_UNKNOWN: {
      const parent = failedBlocks.get(error.parentRoot);
      if (!parent) break;
      // The spec ignores a block with a failed parent if the EL has verified the payload of the parent
      return parent.payload_status === "VALID" || parent.payload_status === "INVALIDATED" ? "ignore" : "reject";
    }
    case AttestationErrorCode.UNKNOWN_OR_PREFINALIZED_BEACON_BLOCK_ROOT:
      if (failedBlocks.has(error.root)) return "reject";
      break;
    case DataColumnSidecarErrorCode.PARENT_UNKNOWN:
      if (failedBlocks.has(error.parentRoot)) return "reject";
      break;
    case DataColumnSidecarErrorCode.BLOCK_UNKNOWN:
    case ExecutionPayloadEnvelopeErrorCode.BLOCK_ROOT_UNKNOWN:
    case PayloadAttestationErrorCode.UNKNOWN_BLOCK_ROOT:
      if (failedBlocks.has(error.blockRoot)) return "reject";
      break;
  }

  return e.action === GossipAction.IGNORE ? "ignore" : "reject";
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

  const anchorState = sszTypesFor(fork).BeaconState.deserializeToViewDU(loadSszSnappy(testCaseDir, "state"));
  const beaconConfig = createBeaconConfig(
    {...getConfig(fork), ...loadSpecTestConfig(testCaseDir)},
    anchorState.genesisValidatorsRoot
  );
  const getSlotStartMs = (slot: Slot): number => computeTimeAtSlot(beaconConfig, slot, anchorState.genesisTime) * 1000;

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
  const blocksByRoot = new Map<RootHex, SignedBeaconBlock>();
  const db = getMockedBeaconDb();
  // The chain loads blocks from the db when it finalizes. Not a mock, vitest keeps all mocks and what they refer to.
  Object.assign(db.block, {get: async (root: Uint8Array) => blocksByRoot.get(toRootHex(root)) ?? null});
  const anchorStateView = createBeaconStateViewForTest(fork, anchorState, beaconConfig);
  const logger = testLogger("spec-gossip");

  // Only the date is faked, the chain runs on its own clock
  vi.useFakeTimers({toFake: ["Date"], now: getSlotStartMs(anchorState.slot)});
  const chain = new BeaconChain(
    {
      ...defaultChainOptions,
      blsVerifyAllMainThread: true,
      disableArchiveOnCheckpoint: true,
      disableLightClientServerOnImportBlockHead: true,
      disableOnBlockError: true,
      disablePrepareNextSlot: true,
    },
    {
      privateKey: await generateKeyPair("secp256k1"),
      config: beaconConfig,
      pubkeyCache,
      db,
      dataDir: ".",
      dbName: ",",
      logger,
      processShutdownCallback: () => {},
      metrics: null,
      validatorMonitor: null,
      anchorState: anchorStateView,
      isAnchorStateFinalized: true,
      earliestAvailableSlot: anchorStateView.slot,
      executionEngine,
      executionBuilder: undefined,
    }
  );

  try {
    const blockRootsByName = new Map<string, RootHex>();
    const failedBlocks = new Map<RootHex, MetaBlock>();
    const payloadInputsByMessage = new Map<string, PayloadEnvelopeInput>();

    for (const [index, blockEntry] of (meta.blocks ?? []).entries()) {
      // A pending block is not imported yet, so production does not know it
      if (blockEntry.pending) continue;

      const signedBlock = sszTypesFor(fork).SignedBeaconBlock.deserialize(
        loadSszSnappy(testCaseDir, blockEntry.block)
      ) as SignedBeaconBlock;
      const {slot, body} = signedBlock.message;
      const blockRootHex = toRootHex(beaconConfig.getForkTypes(slot).BeaconBlock.hashTreeRoot(signedBlock.message));
      blockRootsByName.set(blockEntry.block, blockRootHex);
      blocksByRoot.set(blockRootHex, signedBlock);

      const envelope = blockEntry.payload
        ? sszTypesFor(fork as ForkPostGloas).SignedExecutionPayloadEnvelope.deserialize(
            loadSszSnappy(testCaseDir, blockEntry.payload)
          )
        : null;
      const payload = envelope?.message.payload ?? ("executionPayload" in body ? body.executionPayload : null);
      if (payload) {
        const blockHash = toRootHex(payload.blockHash);
        const verified = blockEntry.payload_status === undefined || blockEntry.payload_status === "VALID";
        executionEngineBackend.addPredefinedPayloadStatus(blockHash, {
          status: verified ? ExecutionPayloadStatus.VALID : ExecutionPayloadStatus.SYNCING,
          latestValidHash: verified ? blockHash : null,
          validationError: null,
        });
      }

      setTime(chain, getSlotStartMs(slot));
      const seenTimestampSec = getSlotStartMs(blockEntry.late ? slot + 1 : slot) / 1000;
      const payloadInput = isForkPostGloas(fork)
        ? chain.seenPayloadEnvelopeInputCache.add({
            blockRootHex,
            block: signedBlock as SignedBeaconBlock<ForkPostGloas>,
            forkName: fork,
            sampledColumns: chain.custodyConfig.sampledColumns,
            custodyColumns: chain.custodyConfig.custodyColumns,
            seenTimestampSec,
            source: PayloadEnvelopeInputSource.gossip,
          })
        : null;

      // The first block is the anchor block
      if (index > 0) {
        const blockImport = chain.processBlock(
          chain.seenBlockInputCache.getByBlock({
            block: signedBlock,
            blockRootHex,
            source: BlockInputSource.gossip,
            seenTimestampSec,
          }),
          {seenTimestampSec, importAttestations: AttestationImportOpt.Force}
        );
        if (blockEntry.failed) {
          // The block has to be invalid for production, not only for the vector
          await expect(blockImport).rejects.toMatchObject({type: {code: BlockErrorCode.INVALID_STATE_ROOT}});
          failedBlocks.set(blockRootHex, blockEntry);
          continue;
        }
        await blockImport;
      }

      if (payloadInput && envelope && blockEntry.payload) {
        if (meta.messages.some(({message}) => message === blockEntry.payload)) {
          // Bid vectors also send the payload of the head as a message. Lodestar ignores a payload that it already has,
          // so it is imported once it arrives with its message.
          payloadInputsByMessage.set(blockEntry.payload, payloadInput);
        } else {
          payloadInput.addPayloadEnvelope({envelope, source: PayloadEnvelopeInputSource.gossip, seenTimestampSec});
          await chain.processExecutionPayload(payloadInput);
        }
      }

      if (payload && blockEntry.payload_status === "INVALIDATED") {
        const blockHash = toRootHex(payload.blockHash);
        executionEngineBackend.addPredefinedPayloadStatus(blockHash, {
          status: ExecutionPayloadStatus.INVALID,
          latestValidHash: toRootHex(payload.parentHash),
          validationError: null,
        });
        await chain.executionEngine.notifyForkchoiceUpdate(fork, blockRootHex, blockHash, ZERO_HASH_HEX, ZERO_HASH_HEX);
      }
    }

    if (meta.finalized_checkpoint) {
      const {epoch, root, block} = meta.finalized_checkpoint;
      const rootHex = root ?? blockRootsByName.get(block ?? "");
      if (rootHex === undefined) throw Error(`Unknown finalized block ${block}`);
      setFinalizedCheckpoint(chain, Number(epoch), rootHex);
    }

    const gossipHandlers = getGossipHandlers(
      {
        chain,
        config: beaconConfig,
        logger,
        metrics: null,
        events: new NetworkEventBus(),
        aggregatorTracker: new AggregatorTracker(),
        core: {reportPeer: () => {}} as unknown as INetworkCore,
      },
      {}
    );

    for (const {message, expected, current_time_ms, subnet_id} of meta.messages) {
      if (current_time_ms !== undefined) {
        setTime(chain, Number(current_time_ms));
        await precomputeEpochTransition(chain);
      }

      let result: GossipResult;
      let error: unknown;
      try {
        await sendMessage(
          gossipHandlers,
          {
            type: getMessageTopic(topic, message),
            subnet: Number(subnet_id ?? 0),
            boundary: {fork, epoch: beaconConfig.forks[fork].epoch},
          } as GossipTopic,
          loadSszSnappy(testCaseDir, message)
        );
        result = "valid";
      } catch (e) {
        error = e;
        result = getGossipResult(e, failedBlocks);
      }

      expect(result).toEqualWithMessage(
        expected,
        `Unexpected gossip result for ${topicHandler}/${path.basename(testCaseDir)}/${message}: ${error ?? "accepted"}`
      );

      // The handler does not wait for the import
      const payloadInput = payloadInputsByMessage.get(message);
      if (payloadInput) await chain.processExecutionPayload(payloadInput);
    }
  } finally {
    controller.abort();
    await chain.close();
    vi.useRealTimers();
  }
}

async function sendMessage(
  gossipHandlers: GossipHandlers,
  topic: GossipTopic,
  serializedData: Uint8Array
): Promise<void> {
  const {fork} = topic.boundary;
  const param: GossipHandlerParam = {
    gossipData: {serializedData},
    topic,
    peerIdStr: "spec-test",
    seenTimestampSec: Date.now() / 1000,
  };

  if (topic.type === GossipType.beacon_attestation) {
    // Set by the network processor
    param.gossipData.msgSlot = getSlotFromBeaconAttestationSerialized(fork, serializedData);
    param.gossipData.indexed = getBeaconAttestationGossipIndex(fork, serializedData) ?? undefined;
    const [error] = await (gossipHandlers[topic.type] as BatchGossipHandlerFn)([param]);
    if (error) throw error;
  } else {
    await (gossipHandlers[topic.type] as GossipHandlerFn)(param);
  }

  // The handler adds the message to the pools after it has returned the verdict
  await nextEventLoop();
}
