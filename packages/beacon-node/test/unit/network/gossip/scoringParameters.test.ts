import type {TopicScoreParams} from "@libp2p/gossipsub/score";
import {describe, expect, it} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {mainnetChainConfig} from "@lodestar/config/configs";
import {ATTESTATION_SUBNET_COUNT, ForkName, GENESIS_EPOCH, SLOTS_PER_EPOCH} from "@lodestar/params";
import {ZERO_HASH} from "../../../../src/constants/index.js";
import {FORK_EPOCH_LOOKAHEAD} from "../../../../src/network/forks.js";
import {computeGossipPeerScoreParams, gossipScoreThresholds} from "../../../../src/network/gossip/scoringParameters.js";
import {stringifyGossipTopic} from "../../../../src/network/gossip/topic.js";
import {GossipType} from "../../../../src/network/index.js";

/**
 * Refer to Teku tests at
 * https://github.com/ConsenSys/teku/blob/e18ab9903442410aa04b590c4cc46734e13d3ffd/networking/eth2/src/test/java/tech/pegasys/teku/networking/eth2/gossip/config/GossipScoringConfiguratorTest.java#L38
 */
describe("computeGossipPeerScoreParams", () => {
  const config = createBeaconConfig(mainnetChainConfig, ZERO_HASH);
  // Cheap stub on new BeaconConfig instance
  config.forkBoundary2ForkDigest = () => Buffer.alloc(4, 1);
  config.forkDigest2ForkBoundary = () => ({fork: ForkName.phase0, epoch: GENESIS_EPOCH});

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
    const params = computeGossipPeerScoreParams({config, eth2Context});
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
    const params = computeGossipPeerScoreParams({config, eth2Context});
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
    const scoresAtEpoch = (currentEpoch: number) =>
      computeGossipPeerScoreParams({
        config,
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
    expect(scoresAtEpoch(bpoEpoch + FORK_EPOCH_LOOKAHEAD)?.[oldTopic]).toBeDefined();
    expect(scoresAtEpoch(bpoEpoch + FORK_EPOCH_LOOKAHEAD + 1)?.[oldTopic]).toBeUndefined();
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
        config,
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
    // Attestations spread over ATTESTATION_SUBNET_COUNT_PQ subnets
    const subnetCount = config.ATTESTATION_SUBNET_COUNT_PQ;
    expect(
      topics[stringifyGossipTopic(config, {type: GossipType.beacon_attestation, subnet: subnetCount, boundary})]
    ).toBeUndefined();

    for (let subnet = 0; subnet < subnetCount; subnet++) {
      const params = topics[stringifyGossipTopic(config, {type: GossipType.beacon_attestation, subnet, boundary})];
      expect(params.topicWeight).toBe(1 / subnetCount);
      expect(params.meshMessageDeliveriesWeight).toBeLessThan(0);
      expect(params.firstMessageDeliveriesCap).toBeGreaterThan(0);
    }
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
