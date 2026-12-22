import {
  PeerScore,
  type TopicScoreParams,
  createPeerScoreParams,
  validatePeerScoreParams,
  validateTopicScoreParams,
} from "@libp2p/gossipsub/score";
import {RejectReason} from "@libp2p/gossipsub/types";
import {defaultLogger} from "@libp2p/logger";
import {describe, expect, it} from "vitest";
import {BeaconConfig, ChainConfig, createBeaconConfig} from "@lodestar/config";
import {mainnetChainConfig} from "@lodestar/config/configs";
import {ATTESTATION_SUBNET_COUNT, ForkName, GENESIS_EPOCH, SLOTS_PER_EPOCH} from "@lodestar/params";
import {ZERO_HASH} from "../../../../src/constants/index.js";
import {FORK_EPOCH_LOOKAHEAD, getActiveForkBoundaries} from "../../../../src/network/forks.js";
import {Eth2Context} from "../../../../src/network/gossip/gossipsub.js";
import {computeGossipPeerScoreParams, gossipScoreThresholds} from "../../../../src/network/gossip/scoringParameters.js";
import {getAllowedTopics, parseGossipTopic, stringifyGossipTopic} from "../../../../src/network/gossip/topic.js";
import {GossipType} from "../../../../src/network/index.js";
import {NetworkConfig} from "../../../../src/network/networkConfig.js";
import {computeNodeId} from "../../../../src/network/subnets/index.js";
import {CustodyConfig} from "../../../../src/util/dataColumns.js";
import {getValidPeerId} from "../../../utils/peer.js";

/**
 * Refer to Teku tests at
 * https://github.com/ConsenSys/teku/blob/e18ab9903442410aa04b590c4cc46734e13d3ffd/networking/eth2/src/test/java/tech/pegasys/teku/networking/eth2/gossip/config/GossipScoringConfiguratorTest.java#L38
 */
describe("computeGossipPeerScoreParams", () => {
  const config = createBeaconConfig(mainnetChainConfig, ZERO_HASH);
  // Cheap stub on new BeaconConfig instance
  config.forkBoundary2ForkDigest = () => Buffer.alloc(4, 1);
  config.forkDigest2ForkBoundary = () => ({fork: ForkName.phase0, epoch: GENESIS_EPOCH});
  const networkConfig = getTestNetworkConfig(config);

  const TOLERANCE = 0.00005;

  it("at genesis", () => {
    const eth2Context = {
      activeValidatorCount: mainnetChainConfig.MIN_GENESIS_ACTIVE_VALIDATOR_COUNT,
      currentSlot: 0,
      currentEpoch: 0,
    };
    expect(gossipScoreThresholds.gossipThreshold).toEqual(-4000);
    expect(gossipScoreThresholds.publishThreshold).toEqual(-8000);
    expect(gossipScoreThresholds.graylistThreshold).toEqual(-16000);
    expect(gossipScoreThresholds.acceptPXThreshold).toEqual(100);
    expect(gossipScoreThresholds.opportunisticGraftThreshold).toEqual(5);
    const params = computeGossipPeerScoreParams({networkConfig, eth2Context});
    const allTopics = params.topics;
    if (!allTopics) {
      throw new Error("No scoring params for topics");
    }
    validateVoluntaryExitTopicParams(allTopics);
    validateSlashingTopicParams(allTopics);
    validateAggregateTopicParams(allTopics, false);
    validateBlockTopicParams(allTopics, false);
    validateAllAttestationSubnetTopicParams(allTopics, false);
  });

  it("for mature chain", () => {
    const eth2Context = {
      activeValidatorCount: mainnetChainConfig.MIN_GENESIS_ACTIVE_VALIDATOR_COUNT,
      currentSlot: 10_000,
      currentEpoch: Math.floor(10_000 / SLOTS_PER_EPOCH),
    };
    expect(gossipScoreThresholds.gossipThreshold).toEqual(-4000);
    expect(gossipScoreThresholds.publishThreshold).toEqual(-8000);
    expect(gossipScoreThresholds.graylistThreshold).toEqual(-16000);
    expect(gossipScoreThresholds.acceptPXThreshold).toEqual(100);
    expect(gossipScoreThresholds.opportunisticGraftThreshold).toEqual(5);
    const params = computeGossipPeerScoreParams({networkConfig, eth2Context});
    const allTopics = params.topics;
    if (!allTopics) {
      throw new Error("No scoring params for topics");
    }
    validateVoluntaryExitTopicParams(allTopics);
    validateSlashingTopicParams(allTopics);
    validateAggregateTopicParams(allTopics, true);
    validateBlockTopicParams(allTopics, true);
    validateAllAttestationSubnetTopicParams(allTopics, true);
  });

  it("scores future fork and BPO digests when starting before their subscription windows", () => {
    const forkEpoch = 7;
    const bpoEpoch = 64;
    const config = createBeaconConfig(
      {
        ...mainnetChainConfig,
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: forkEpoch,
        BLOB_SCHEDULE: [{EPOCH: bpoEpoch, MAX_BLOBS_PER_BLOCK: 12}],
      },
      ZERO_HASH
    );
    const networkConfig = getTestNetworkConfig(config);
    const scoresAtEpoch = (currentEpoch: number) =>
      computeGossipPeerScoreParams({
        networkConfig,
        eth2Context: {
          activeValidatorCount: config.MIN_GENESIS_ACTIVE_VALIDATOR_COUNT,
          currentEpoch,
          currentSlot: currentEpoch * SLOTS_PER_EPOCH,
        },
      }).topics;
    const scoresFromGenesis = scoresAtEpoch(0);
    for (const epoch of [forkEpoch, bpoEpoch]) {
      const boundary = config.getForkBoundaryAtEpoch(epoch);
      const topic = stringifyGossipTopic(config, {type: GossipType.beacon_attestation, subnet: 0, boundary});
      const scoreAtBoundary = scoresAtEpoch(epoch - FORK_EPOCH_LOOKAHEAD)?.[topic];
      expect(scoreAtBoundary?.meshMessageDeliveriesWeight, topic).toBeLessThan(0);
      expect(scoresFromGenesis?.[topic], topic).toEqual(scoreAtBoundary);

      const activationOnceActive = scoresAtEpoch(epoch)?.[topic].meshMessageDeliveriesActivation ?? Number.NaN;
      expect(scoreAtBoundary?.meshMessageDeliveriesActivation, topic).toBe(
        activationOnceActive + FORK_EPOCH_LOOKAHEAD * SLOTS_PER_EPOCH * config.SLOT_DURATION_MS
      );
    }

    const oldTopic = stringifyGossipTopic(config, {
      type: GossipType.beacon_block,
      boundary: config.getForkBoundaryAtEpoch(forkEpoch),
    });
    expect(scoresFromGenesis?.[oldTopic].meshMessageDeliveriesWeight).toBe(0);
    expect(scoresAtEpoch(forkEpoch)?.[oldTopic].meshMessageDeliveriesWeight).toBeLessThan(0);
    expect(scoresAtEpoch(bpoEpoch + FORK_EPOCH_LOOKAHEAD - 1)?.[oldTopic]).toBeDefined();
    expect(scoresAtEpoch(bpoEpoch + FORK_EPOCH_LOOKAHEAD)?.[oldTopic]).toBeUndefined();
  });

  describe("scores invalid messages on every topic of active fork boundaries", () => {
    const forksChainConfig: ChainConfig = {
      ...mainnetChainConfig,
      ALTAIR_FORK_EPOCH: 1,
      BELLATRIX_FORK_EPOCH: 2,
      CAPELLA_FORK_EPOCH: 3,
      DENEB_FORK_EPOCH: 4,
      ELECTRA_FORK_EPOCH: 5,
      FULU_FORK_EPOCH: 6,
      BLOB_SCHEDULE: [{EPOCH: 7, MAX_BLOBS_PER_BLOCK: 12}],
      GLOAS_FORK_EPOCH: 8,
    };
    const testCases: {id: string; chainConfig: ChainConfig; epochs: number[]}[] = [
      {id: "mainnet", chainConfig: mainnetChainConfig, epochs: [0, 450_000]},
      {id: "forks at different epochs", chainConfig: forksChainConfig, epochs: [0, 20]},
      {
        id: "through heze and izar",
        chainConfig: {...forksChainConfig, HEZE_FORK_EPOCH: 9, IZAR_FORK_EPOCH: 10},
        epochs: [0, 9, 20],
      },
    ];

    for (const {id, chainConfig, epochs} of testCases) {
      const config = createBeaconConfig(chainConfig, ZERO_HASH);
      const networkConfig = getTestNetworkConfig(config);

      for (const currentEpoch of epochs) {
        it(`${id} at epoch ${currentEpoch}`, () => {
          const params = computeGossipPeerScoreParams({networkConfig, eth2Context: eth2ContextAtEpoch(currentEpoch)});
          const activeForkDigests = new Set(
            getActiveForkBoundaries(config, currentEpoch, Infinity).map((boundary) =>
              config.forkBoundary2ForkDigestHex(boundary)
            )
          );
          const allowedTopics = getAllowedTopics(networkConfig);
          for (const topic of allowedTopics) {
            const forkDigest = config.forkBoundary2ForkDigestHex(parseGossipTopic(config, topic).boundary);
            const topicParams = params.topics?.[topic];
            if (!activeForkDigests.has(forkDigest)) {
              expect(topicParams, topic).toBeUndefined();
              continue;
            }
            if (topicParams === undefined) throw Error(`No score params for ${topic}`);
            expect(() => validateTopicScoreParams(topicParams), topic).not.toThrow();
            expect(topicParams.topicWeight * topicParams.invalidMessageDeliveriesWeight, topic).toBeLessThan(0);
          }
          for (const topic of Object.keys(params.topics ?? {})) {
            expect(allowedTopics.has(topic), topic).toBe(true);
          }
          expect(() => validatePeerScoreParams(createPeerScoreParams(params))).not.toThrow();
        });
      }
    }

    it("only penalizes invalid messages on data column, sync committee and light client topics", () => {
      const config = createBeaconConfig(forksChainConfig, ZERO_HASH);
      const currentEpoch = 20;
      const topics =
        computeGossipPeerScoreParams({
          networkConfig: getTestNetworkConfig(config),
          eth2Context: eth2ContextAtEpoch(currentEpoch),
        }).topics ?? {};
      const boundary = config.getForkBoundaryAtEpoch(currentEpoch);

      for (const topic of [
        stringifyGossipTopic(config, {type: GossipType.data_column_sidecar, subnet: 0, boundary}),
        stringifyGossipTopic(config, {type: GossipType.sync_committee, subnet: 0, boundary}),
        stringifyGossipTopic(config, {type: GossipType.sync_committee_contribution_and_proof, boundary}),
        stringifyGossipTopic(config, {type: GossipType.light_client_finality_update, boundary}),
        stringifyGossipTopic(config, {type: GossipType.light_client_optimistic_update, boundary}),
      ]) {
        assertInvalidMessagePenaltyOnly(topics[topic], topic);
      }

      const blockTopic = stringifyGossipTopic(config, {type: GossipType.beacon_block, boundary});
      expect(topics[blockTopic].meshMessageDeliveriesWeight).toBeLessThan(0);
    });

    it("penalizes a rejected data column sidecar in gossipsub peer score", () => {
      const config = createBeaconConfig(forksChainConfig, ZERO_HASH);
      const currentEpoch = 20;
      const params = computeGossipPeerScoreParams({
        networkConfig: getTestNetworkConfig(config),
        eth2Context: eth2ContextAtEpoch(currentEpoch),
      });
      const topic = stringifyGossipTopic(config, {
        type: GossipType.data_column_sidecar,
        subnet: 0,
        boundary: config.getForkBoundaryAtEpoch(currentEpoch),
      });
      const peerScore = new PeerScore(createPeerScoreParams(params), null, defaultLogger(), {scoreCacheValidityMs: 0});
      const peer = "peer";
      const msgId = "msg";
      peerScore.addPeer(peer);
      peerScore.graft(peer, topic);
      peerScore.validateMessage(msgId);
      peerScore.rejectMessage(peer, msgId, topic, RejectReason.Reject);
      expect(peerScore.score(peer)).closeTo(-142.5, TOLERANCE);

      peerScore.refreshScores();
      const decay = params.topics?.[topic].invalidMessageDeliveriesDecay ?? Number.NaN;
      expect(peerScore.score(peer)).closeTo(-142.5 * decay * decay, TOLERANCE);
      const topicStats = peerScore.peerStats.get(peer)?.topics[topic];
      if (topicStats === undefined) throw Error(`No peer stats for ${topic}`);
      for (const [key, value] of Object.entries(topicStats)) {
        expect(Number.isFinite(Number(value)), key).toBe(true);
      }
    });
  });

  it("scores the izar topics", () => {
    const config = createBeaconConfig(
      {
        ...mainnetChainConfig,
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
        GLOAS_FORK_EPOCH: 0,
        HEZE_FORK_EPOCH: 0,
        IZAR_FORK_EPOCH: 0,
      },
      ZERO_HASH
    );
    const currentEpoch = 10;
    const topics =
      computeGossipPeerScoreParams({
        networkConfig: getTestNetworkConfig(config),
        eth2Context: {activeValidatorCount: 64, currentEpoch, currentSlot: currentEpoch * SLOTS_PER_EPOCH},
      }).topics ?? {};
    const boundary = config.getForkBoundaryAtEpoch(currentEpoch);
    expect(boundary.fork).toBe(ForkName.izar);

    for (const type of [
      GossipType.voluntary_exit,
      GossipType.bls_to_execution_change,
      GossipType.beacon_aggregate_and_proof,
    ] as const) {
      expect(topics[stringifyGossipTopic(config, {type, boundary})], type).toBeUndefined();
    }
    expect(
      topics[stringifyGossipTopic(config, {type: GossipType.beacon_attestation, subnet: 1, boundary})]
    ).toBeUndefined();

    const params = topics[stringifyGossipTopic(config, {type: GossipType.beacon_attestation, subnet: 0, boundary})];
    expect(params.topicWeight).toBe(1);
    expect(params.meshMessageDeliveriesWeight).toBeLessThan(0);
    expect(params.firstMessageDeliveriesCap).toBeGreaterThan(0);
  });

  function validateVoluntaryExitTopicParams(topics: Record<string, TopicScoreParams>): void {
    const topicString = stringifyGossipTopic(config, {
      type: GossipType.voluntary_exit,
      boundary: {fork: ForkName.phase0, epoch: GENESIS_EPOCH},
    });
    const params = topics[topicString];
    assertMessageRatePenaltiesDisabled(params);
    expect(params.topicWeight).toEqual(0.05);
    expect(params.timeInMeshWeight).closeTo(0.03333, TOLERANCE);
    expect(params.timeInMeshQuantum).toEqual(12 * 1000);
    expect(params.timeInMeshCap).toEqual(300);
    expect(params.firstMessageDeliveriesWeight).closeTo(1.8407, TOLERANCE);
    expect(params.firstMessageDeliveriesDecay).closeTo(0.99856, TOLERANCE);
    expect(params.firstMessageDeliveriesCap).closeTo(21.73035, TOLERANCE);
    expect(params.invalidMessageDeliveriesWeight).closeTo(-2850, TOLERANCE);
    expect(params.invalidMessageDeliveriesDecay).closeTo(0.99713, TOLERANCE);
  }

  function validateSlashingTopicParams(topics: Record<string, TopicScoreParams>): void {
    const attesterSlashingTopicString = stringifyGossipTopic(config, {
      type: GossipType.attester_slashing,
      boundary: {fork: ForkName.phase0, epoch: GENESIS_EPOCH},
    });
    const proposerSlashingTopicString = stringifyGossipTopic(config, {
      type: GossipType.proposer_slashing,
      boundary: {fork: ForkName.phase0, epoch: GENESIS_EPOCH},
    });
    validateSlashingTopicScoreParams(topics[attesterSlashingTopicString]);
    validateSlashingTopicScoreParams(topics[proposerSlashingTopicString]);
  }

  function validateSlashingTopicScoreParams(params: TopicScoreParams): void {
    assertMessageRatePenaltiesDisabled(params);
    expect(params.topicWeight).toEqual(0.05);
    expect(params.timeInMeshWeight).closeTo(0.03333, TOLERANCE);
    expect(params.timeInMeshQuantum).toEqual(12 * 1000);
    expect(params.timeInMeshCap).toEqual(300.0);
    expect(params.firstMessageDeliveriesWeight).closeTo(36.81486, TOLERANCE);
    expect(params.firstMessageDeliveriesDecay).closeTo(0.998561, TOLERANCE);
    expect(params.firstMessageDeliveriesCap).closeTo(1.08652, TOLERANCE);
    expect(params.invalidMessageDeliveriesWeight).closeTo(-2850.0, TOLERANCE);
    expect(params.invalidMessageDeliveriesDecay).closeTo(0.99713, TOLERANCE);
  }

  function validateAggregateTopicParams(topics: Record<string, TopicScoreParams>, penaltiesActive: boolean): void {
    const topicString = stringifyGossipTopic(config, {
      type: GossipType.beacon_aggregate_and_proof,
      boundary: {fork: ForkName.phase0, epoch: GENESIS_EPOCH},
    });
    const params = topics[topicString];

    expect(params.topicWeight).toEqual(0.5);
    expect(params.timeInMeshWeight).closeTo(0.03333, TOLERANCE);
    expect(params.timeInMeshQuantum).toEqual(12 * 1000);
    expect(params.timeInMeshCap).toEqual(300.0);
    expect(params.firstMessageDeliveriesWeight).closeTo(0.33509, TOLERANCE);
    expect(params.firstMessageDeliveriesDecay).closeTo(0.86596, TOLERANCE);
    expect(params.firstMessageDeliveriesCap).closeTo(119.3712, TOLERANCE);
    expect(params.invalidMessageDeliveriesWeight).closeTo(-285.0, TOLERANCE);
    expect(params.invalidMessageDeliveriesDecay).closeTo(0.99713, TOLERANCE);

    // Check message rate penalty params
    expect(params.meshMessageDeliveriesDecay).closeTo(0.930572, TOLERANCE);
    expect(params.meshMessageDeliveriesCap).closeTo(68.6255, TOLERANCE);
    expect(params.meshMessageDeliveriesActivation).toEqual(384 * 1000);
    expect(params.meshMessageDeliveriesWindow).toEqual(12 * 1000);
    expect(params.meshFailurePenaltyWeight).closeTo(-0.96826, TOLERANCE);
    expect(params.meshFailurePenaltyDecay).closeTo(0.93057, TOLERANCE);

    if (penaltiesActive) {
      expect(params.meshMessageDeliveriesWeight).closeTo(-0.96826, TOLERANCE);
      expect(params.meshMessageDeliveriesThreshold).closeTo(17.15638, TOLERANCE);
    } else {
      expect(params.meshMessageDeliveriesWeight).toEqual(0.0);
      expect(params.meshMessageDeliveriesThreshold).toEqual(0.0);
    }
  }

  function validateBlockTopicParams(topics: Record<string, TopicScoreParams>, penaltiesActive: boolean): void {
    const topicString = stringifyGossipTopic(config, {
      type: GossipType.beacon_block,
      boundary: {fork: ForkName.phase0, epoch: GENESIS_EPOCH},
    });
    const params = topics[topicString];

    expect(params.topicWeight).toEqual(0.5);
    expect(params.timeInMeshWeight).closeTo(0.03333, TOLERANCE);
    expect(params.timeInMeshQuantum).toEqual(12 * 1000);
    expect(params.timeInMeshCap).toEqual(300.0);
    expect(params.firstMessageDeliveriesWeight).closeTo(1.14716, TOLERANCE);
    expect(params.firstMessageDeliveriesDecay).closeTo(0.99283, TOLERANCE);
    expect(params.firstMessageDeliveriesCap).closeTo(34.8687, TOLERANCE);
    expect(params.invalidMessageDeliveriesWeight).closeTo(-285.0, TOLERANCE);
    expect(params.invalidMessageDeliveriesDecay).closeTo(0.99713, TOLERANCE);

    // Check message rate penalty params
    expect(params.meshMessageDeliveriesDecay).closeTo(0.97163, TOLERANCE);
    expect(params.meshMessageDeliveriesCap).closeTo(2.0547574, TOLERANCE);
    expect(params.meshMessageDeliveriesActivation).toEqual(384 * 1000);
    expect(params.meshMessageDeliveriesWindow).toEqual(12 * 1000);
    expect(params.meshFailurePenaltyWeight).closeTo(-607.52794, TOLERANCE);
    expect(params.meshFailurePenaltyDecay).closeTo(0.97163, TOLERANCE);

    if (penaltiesActive) {
      expect(params.meshMessageDeliveriesWeight).closeTo(-607.52794, TOLERANCE);
      expect(params.meshMessageDeliveriesThreshold).closeTo(0.68491, TOLERANCE);
    } else {
      expect(params.meshMessageDeliveriesWeight).toEqual(0.0);
      expect(params.meshMessageDeliveriesThreshold).toEqual(0.0);
    }
  }

  function validateAllAttestationSubnetTopicParams(
    topics: Record<string, TopicScoreParams>,
    penaltiesActive: boolean
  ): void {
    for (let i = 0; i < ATTESTATION_SUBNET_COUNT; i++) {
      const topicString = stringifyGossipTopic(config, {
        type: GossipType.beacon_attestation,
        boundary: {fork: ForkName.phase0, epoch: GENESIS_EPOCH},
        subnet: i,
      });
      validateAllAttestationSubnetTopicScoreParams(topics[topicString], penaltiesActive);
    }
  }

  function validateAllAttestationSubnetTopicScoreParams(params: TopicScoreParams, penaltiesActive: boolean): void {
    expect(params.topicWeight).toEqual(0.015625);
    expect(params.timeInMeshWeight).closeTo(0.03333, TOLERANCE);
    expect(params.timeInMeshQuantum).toEqual(12 * 1000);
    expect(params.timeInMeshCap).toEqual(300.0);
    expect(params.firstMessageDeliveriesWeight).closeTo(2.6807, TOLERANCE);
    expect(params.firstMessageDeliveriesDecay).closeTo(0.86596, TOLERANCE);
    expect(params.firstMessageDeliveriesCap).closeTo(14.9214, TOLERANCE);
    expect(params.invalidMessageDeliveriesWeight).closeTo(-9120.0, TOLERANCE);
    expect(params.invalidMessageDeliveriesDecay).closeTo(0.99713, TOLERANCE);

    // Check message rate penalty params
    expect(params.meshMessageDeliveriesDecay).closeTo(0.96466, TOLERANCE);
    expect(params.meshMessageDeliveriesCap).closeTo(69.88248, TOLERANCE);
    expect(params.meshMessageDeliveriesActivation).toEqual(204 * 1000);
    expect(params.meshMessageDeliveriesWindow).toEqual(12 * 1000);
    expect(params.meshFailurePenaltyWeight).closeTo(-478.07737, TOLERANCE);
    expect(params.meshFailurePenaltyDecay).closeTo(0.96466, TOLERANCE);

    if (penaltiesActive) {
      expect(params.meshMessageDeliveriesWeight).closeTo(-478.07737, TOLERANCE);
      expect(params.meshMessageDeliveriesThreshold).closeTo(4.367655, TOLERANCE);
    } else {
      expect(params.meshMessageDeliveriesWeight).toEqual(0.0);
      expect(params.meshMessageDeliveriesThreshold).toEqual(0.0);
    }
  }
});

function getTestNetworkConfig(config: BeaconConfig): NetworkConfig {
  const nodeId = computeNodeId(getValidPeerId());
  return {nodeId, config, custodyConfig: new CustodyConfig({nodeId, config})};
}

function eth2ContextAtEpoch(currentEpoch: number): Eth2Context {
  return {
    activeValidatorCount: mainnetChainConfig.MIN_GENESIS_ACTIVE_VALIDATOR_COUNT,
    currentEpoch,
    currentSlot: currentEpoch * SLOTS_PER_EPOCH,
  };
}

function assertInvalidMessagePenaltyOnly(params: TopicScoreParams | undefined, topic: string): void {
  if (params === undefined) throw Error(`No score params for ${topic}`);
  assertMessageRatePenaltiesDisabled(params);
  expect(params.timeInMeshWeight, topic).toEqual(0);
  expect(params.firstMessageDeliveriesWeight, topic).toEqual(0);
  expect(params.topicWeight * params.invalidMessageDeliveriesWeight, topic).closeTo(-142.5, 0.00005);
}

function assertMessageRatePenaltiesDisabled(params: TopicScoreParams): void {
  expect(params.meshMessageDeliveriesWeight).toEqual(0.0);
  expect(params.meshMessageDeliveriesDecay).toEqual(0.0);
  expect(params.meshMessageDeliveriesThreshold).toEqual(0.0);
  expect(params.meshMessageDeliveriesCap).toEqual(0.0);
  expect(params.meshFailurePenaltyWeight).toEqual(0.0);
  expect(params.meshFailurePenaltyDecay).toEqual(0.0);
  expect(params.meshMessageDeliveriesActivation).toEqual(0);
  expect(params.meshMessageDeliveriesWindow).toEqual(0);
}
