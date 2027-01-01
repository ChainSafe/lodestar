import {Mock, Mocked, vi} from "vitest";
import {BeaconConfig, ChainForkConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {EpochDifference, ForkChoice, ProtoBlock} from "@lodestar/fork-choice";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {Logger} from "@lodestar/utils";
import {BeaconProposerCache} from "../../src/chain/beaconProposerCache.js";
import {BuilderCircuitBreaker} from "../../src/chain/builderCircuitBreaker.js";
import {BeaconChain} from "../../src/chain/chain.js";
import {ChainEventEmitter} from "../../src/chain/emitter.js";
import {ForkChoiceExecutionEngine} from "../../src/chain/forkChoiceExecutionEngine.js";
import {LightClientServer} from "../../src/chain/lightClient/index.js";
import {ExecutionPayloadBidPool} from "../../src/chain/opPools/executionPayloadBidPool.js";
import {
  AggregatedAttestationPool,
  OpPool,
  SingleAttestationPool,
  SyncContributionAndProofPool,
} from "../../src/chain/opPools/index.js";
import {ProposerTracker} from "../../src/chain/proposerTracker.js";
import {QueuedStateRegenerator} from "../../src/chain/regen/index.js";
import {SeenExecutionPayloadBids} from "../../src/chain/seenCache/seenExecutionPayloadBids.js";
import {SeenBlockInput} from "../../src/chain/seenCache/seenGossipBlockInput.js";
import {ShufflingCache} from "../../src/chain/shufflingCache.js";
import type {IXmssVerifier} from "../../src/chain/xmss/index.js";
import {BuilderApiClient, DEFAULT_BUILDER_BID_DEADLINE_MS} from "../../src/execution/builder/apiClient.js";
import {ExecutionBuilderHttp} from "../../src/execution/builder/http.js";
import {Clock} from "../../src/util/clock.js";
import {getMockedClock} from "./clock.js";
import {getMockedLogger} from "./loggerMock.js";

export type MockedBeaconChain = Mocked<BeaconChain> & {
  logger: Mocked<Logger>;
  forkChoice: MockedForkChoice;
  executionEngine: Mocked<ForkChoiceExecutionEngine>;
  executionBuilder: Mocked<ExecutionBuilderHttp>;
  builderCircuitBreaker: Mocked<BuilderCircuitBreaker>;
  executionPayloadBidPool: Mocked<ExecutionPayloadBidPool>;
  builderApiClient: Mocked<BuilderApiClient>;
  opPool: Mocked<OpPool>;
  aggregatedAttestationPool: Mocked<AggregatedAttestationPool>;
  syncContributionAndProofPool: Mocked<SyncContributionAndProofPool>;
  beaconProposerCache: Mocked<BeaconProposerCache>;
  seenBlockInputCache: Mocked<SeenBlockInput>;
  shufflingCache: Mocked<ShufflingCache>;
  regen: Mocked<QueuedStateRegenerator>;
  xmss: Mocked<IXmssVerifier>;
  bls: {
    verifySignatureSets: Mock<() => boolean>;
    verifySignatureSetsSameMessage: Mock<() => boolean>;
    close: Mock;
    canAcceptWork: Mock<() => boolean>;
  };
  lightClientServer: Mocked<LightClientServer>;
};

vi.mock("@lodestar/fork-choice", async (importActual) => {
  const mod = await importActual<typeof import("@lodestar/fork-choice")>();

  const ForkChoice = vi.fn().mockImplementation(function MockedForkChoice() {
    return {
      updateTime: vi.fn(),
      getJustifiedBlock: vi.fn(),
      getFinalizedBlock: vi.fn(),
      getHead: vi.fn(),
      getHeadRoot: vi.fn(),
      getDependentRoot: vi.fn(),
      getBlockHex: vi.fn(),
      getBlock: vi.fn(),
      getBlockDefaultStatus: vi.fn(),
      getBlockHexDefaultStatus: vi.fn(),
      getBlockHexAndBlockHash: vi.fn(),
      getAllAncestorBlocks: vi.fn(),
      getAllNonAncestorBlocks: vi.fn(),
      getAllAncestorAndNonAncestorBlocks: vi.fn(),
      getAllAncestorAndNonAncestorBlocksDefaultStatus: vi.fn(),
      iterateAncestorBlocks: vi.fn(),
      getBlockSummariesByParentRoot: vi.fn(),
      getCanonicalBlockAtSlot: vi.fn(),
      getCanonicalBlockClosestLteSlot: vi.fn(),
      getCanonicalBlockByRoot: vi.fn(),
      getFinalizedCheckpoint: vi.fn(),
      getConfirmedRoot: vi.fn(),
      getConfirmedBlock: vi.fn(),
      resumeFastConfirmation: vi.fn(),
      pauseFastConfirmation: vi.fn(),
      hasBlock: vi.fn(),
      hasBlockHex: vi.fn(),
      hasBlockHexUnsafe: vi.fn(),
      getBlockSummariesAtSlot: vi.fn(),
      notifyPtcMessages: vi.fn(),
      onAttestation: vi.fn(),
      getPtcQuorum: vi.fn(),
      shouldBuildOnFull: vi.fn(),
      getCanonicalPayloadCounts: vi.fn(),
    };
  });

  return {
    ...mod,
    ForkChoice,
  };
});

vi.mock("../../src/chain/regen/index.js");
vi.mock("../../src/chain/beaconProposerCache.js");
vi.mock("../../src/chain/seenCache/seenGossipBlockInput.js");
vi.mock("../../src/chain/shufflingCache.js");
vi.mock("../../src/chain/lightClient/index.js");

vi.mock("../../src/chain/opPools/index.js", async (importActual) => {
  const mod = await importActual<typeof import("../../src/chain/opPools/index.js")>();

  const OpPool = vi.fn().mockImplementation(function MockedOpPool() {
    return {
      hasSeenBlsToExecutionChange: vi.fn(),
      hasSeenVoluntaryExit: vi.fn(),
      hasSeenProposerSlashing: vi.fn(),
      hasSeenAttesterSlashing: vi.fn(),
      getSlashingsAndExits: vi.fn(),
    };
  });

  const AggregatedAttestationPool = vi.fn().mockImplementation(function MockedAggregatedAttestationPool() {
    return {
      getAttestationsForBlock: vi.fn(),
    };
  });

  const SyncContributionAndProofPool = vi.fn().mockImplementation(function MockedSyncContributionAndProofPool() {
    return {
      getAggregate: vi.fn(),
    };
  });

  return {
    ...mod,
    OpPool,
    AggregatedAttestationPool,
    SyncContributionAndProofPool,
  };
});

vi.mock("../../src/chain/chain.js", async (importActual) => {
  const mod = await importActual<typeof import("../../src/chain/chain.js")>();

  const BeaconChain = vi.fn().mockImplementation(function MockedBeaconChain({
    clock: clockParam,
    genesisTime,
    config,
  }: MockedBeaconChainOptions) {
    const logger = getMockedLogger();
    const clock =
      clockParam === "real" ? new Clock({config, genesisTime, signal: new AbortController().signal}) : getMockedClock();

    return {
      config,
      opts: {},
      genesisTime,
      clock,
      forkChoice: getMockedForkChoice(),
      executionEngine: {
        notifyForkchoiceUpdate: vi.fn(),
        getPayload: vi.fn(),
        getClientVersion: vi.fn(),
      },
      executionBuilder: {},
      builderCircuitBreaker: {
        isActive: vi.fn(),
        isCurrentlyActive: vi.fn().mockReturnValue(false),
        update: vi.fn(),
        isBuilderBanned: vi.fn().mockReturnValue(false),
        updateBans: vi.fn(),
      },
      executionPayloadBidPool: {
        add: vi.fn(),
        getBestBid: vi.fn(),
      },
      proposerPreferencesPool: {
        add: vi.fn(),
        get: vi.fn(),
        getAll: vi.fn(),
        isKnown: vi.fn(),
        prune: vi.fn(),
        fromPersisted: vi.fn(),
        toPersisted: vi.fn(),
      },
      builderApiClient: {
        bidDeadline: DEFAULT_BUILDER_BID_DEADLINE_MS,
        openBidStreams: vi.fn(),
        getExecutionPayloadBids: vi.fn().mockResolvedValue([]),
        submitBuilderPreferences: vi.fn(),
        submitSignedBeaconBlock: vi.fn(),
        checkStatus: vi.fn().mockResolvedValue(undefined),
      },
      opPool: new OpPool(config as BeaconConfig),
      aggregatedAttestationPool: new AggregatedAttestationPool(config as BeaconConfig),
      singleAttestationPool: new SingleAttestationPool(),
      proposerTracker: new ProposerTracker(),
      syncContributionAndProofPool: new SyncContributionAndProofPool(config, clock),
      payloadAttestationPool: {
        add: vi.fn(),
        getAll: vi.fn(),
        getPayloadAttestationsForBlock: vi.fn().mockReturnValue([]),
      },
      // @ts-expect-error
      beaconProposerCache: new BeaconProposerCache(),
      // @ts-expect-error
      seenBlockInputCache: new SeenBlockInput(),
      seenPayloadEnvelopeInputCache: {
        get: vi.fn(),
        getOrReload: vi.fn(),
        remove: vi.fn(),
        removeInvalid: vi.fn(),
      },
      seenPayloadEnvelope: vi.fn(),
      seenExecutionPayloadBids: new SeenExecutionPayloadBids(),
      getParentExecutionRequests: vi.fn(),
      shufflingCache: new ShufflingCache(),
      pubkeyCache,
      produceCommonBlockBody: vi.fn(),
      getProposerHead: vi.fn(),
      produceBlock: vi.fn(),
      produceBlindedBlock: vi.fn(),
      getCanonicalBlockAtSlot: vi.fn(),
      getBlockByRoot: vi.fn(),
      recomputeForkChoiceHead: vi.fn(),
      predictProposerHead: vi.fn(),
      getHeadStateAtCurrentEpoch: vi.fn(),
      getHeadStateAtEpoch: vi.fn(),
      getHeadState: vi.fn(),
      getStateBySlot: vi.fn(),
      updateBuilderStatus: vi.fn(),
      updateAttachedValidators: vi.fn(),
      processBlock: vi.fn(),
      processProposerEquivocation: vi.fn(),
      persistInvalidSszValue: vi.fn(),
      persistExecutionPayloadEnvelope: vi.fn(),
      persistInvalidSignature: vi.fn(),
      regenStateForAttestationVerification: vi.fn(),
      close: vi.fn(),
      logger,
      regen: new QueuedStateRegenerator({} as any),
      lightClientServer: new LightClientServer({} as any, {} as any),
      bls: {
        verifySignatureSets: vi.fn().mockResolvedValue(true),
        verifySignatureSetsSameMessage: vi.fn().mockResolvedValue([true]),
        close: vi.fn().mockResolvedValue(true),
        canAcceptWork: vi.fn().mockReturnValue(true),
      },
      xmss: {
        verifyMany: vi.fn<IXmssVerifier["verifyMany"]>(async (sets) => sets.map(() => true)),
        close: vi.fn().mockResolvedValue(undefined),
        canAcceptWork: vi.fn().mockReturnValue(true),
      },
      emitter: new ChainEventEmitter(),
    };
  });

  return {
    ...mod,
    BeaconChain,
  };
});

export type MockedBeaconChainOptions = {
  clock: "real" | "fake";
  genesisTime: number;
  config: ChainForkConfig;
};

export function getMockedBeaconChain(opts?: Partial<MockedBeaconChainOptions>): MockedBeaconChain {
  const {clock, genesisTime, config} = opts ?? {};
  // @ts-expect-error
  return new BeaconChain({
    clock: clock ?? "fake",
    genesisTime: genesisTime ?? 0,
    config: config ?? defaultConfig,
  }) as MockedBeaconChain;
}

export type MockedForkChoice = Mocked<ForkChoice>;

export function getMockedForkChoice(): MockedForkChoice {
  // ForkChoice package is mocked globally
  return vi.mocked(new ForkChoice({} as any, {} as any, {} as any, {} as any, {} as any));
}

// To avoid loading the package in test while mocked, exporting frequently used types and constants
export type {ProtoBlock};
export {EpochDifference};
