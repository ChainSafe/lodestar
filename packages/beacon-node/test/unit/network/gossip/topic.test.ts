import {describe, expect, it} from "vitest";
import snappyWasm from "@chainsafe/snappy-wasm";
import {createBeaconConfig} from "@lodestar/config";
import {config as chainConfig} from "@lodestar/config/default";
import {
  ATTESTATION_SUBNET_COUNT,
  BYTES_PER_CELL,
  ForkName,
  GENESIS_EPOCH,
  MAX_ATTESTER_SLASHING_SIZE,
  MAX_SIGNED_AGGREGATE_AND_PROOF_SIZE,
  MAX_SIGNED_EXECUTION_PAYLOAD_BID_SIZE,
  MAX_SIGNED_EXECUTION_PAYLOAD_BID_SIZE_HEZE,
  MAX_SIGNED_INCLUSION_LIST_SIZE,
  SLOTS_PER_EPOCH,
  ZERO_HASH,
} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {DataTransformSnappy} from "../../../../src/network/gossip/encoding.js";
import {GossipEncoding, GossipTopicMap, GossipType} from "../../../../src/network/gossip/index.js";
import {
  GossipTopicCache,
  getAllowedTopics,
  getCoreTopicsAtFork,
  getGossipSSZMaxSize,
  getGossipSSZType,
  gossipTopicAllowPublishToZeroPeers,
  parseGossipTopic,
  stringifyGossipTopic,
} from "../../../../src/network/gossip/topic.js";
import {NetworkConfig} from "../../../../src/network/networkConfig.js";
import {computeNodeId} from "../../../../src/network/subnets/index.js";
import {CustodyConfig} from "../../../../src/util/dataColumns.js";
import {computeMaxGloasDataColumnSidecarSize} from "../../../../src/util/sszBytes.js";
import {getValidPeerId} from "../../../utils/peer.js";

describe("network / gossip / topic", () => {
  const config = createBeaconConfig({...chainConfig, GLOAS_FORK_EPOCH: 700000, HEZE_FORK_EPOCH: 800000}, ZERO_HASH);
  const encoding = GossipEncoding.ssz_snappy;
  const maxDataColumnSidecarSize = computeMaxGloasDataColumnSidecarSize(config);
  const getMaxSize = (topic: Parameters<typeof getGossipSSZType>[0], cfg = config): number =>
    getGossipSSZMaxSize(topic, cfg, getGossipSSZType(topic));

  // Enforce with Typescript that we test all GossipType
  const testCases: {[K in GossipType]: {topic: GossipTopicMap[K]; topicStr: string}[]} = {
    [GossipType.beacon_block]: [
      {
        topic: {type: GossipType.beacon_block, boundary: {fork: ForkName.phase0, epoch: GENESIS_EPOCH}, encoding},
        topicStr: "/eth2/f5a5fd42/beacon_block/ssz_snappy",
      },
    ],
    [GossipType.data_column_sidecar]: [
      {
        topic: {
          type: GossipType.data_column_sidecar,
          subnet: 1,
          boundary: {fork: ForkName.fulu, epoch: config.FULU_FORK_EPOCH},
          encoding,
        },
        topicStr: "/eth2/4ba67af9/data_column_sidecar_1/ssz_snappy",
      },
    ],
    [GossipType.beacon_aggregate_and_proof]: [
      {
        topic: {
          type: GossipType.beacon_aggregate_and_proof,
          boundary: {fork: ForkName.phase0, epoch: GENESIS_EPOCH},
          encoding,
        },
        topicStr: "/eth2/f5a5fd42/beacon_aggregate_and_proof/ssz_snappy",
      },
    ],
    [GossipType.beacon_attestation]: [
      {
        topic: {
          type: GossipType.beacon_attestation,
          boundary: {fork: ForkName.phase0, epoch: GENESIS_EPOCH},
          subnet: 5,
          encoding,
        },
        topicStr: "/eth2/f5a5fd42/beacon_attestation_5/ssz_snappy",
      },
    ],
    [GossipType.voluntary_exit]: [
      {
        topic: {type: GossipType.voluntary_exit, boundary: {fork: ForkName.phase0, epoch: GENESIS_EPOCH}, encoding},
        topicStr: "/eth2/f5a5fd42/voluntary_exit/ssz_snappy",
      },
    ],
    [GossipType.bls_to_execution_change]: [
      {
        topic: {
          type: GossipType.bls_to_execution_change,
          boundary: {fork: ForkName.capella, epoch: config.CAPELLA_FORK_EPOCH},
          encoding,
        },
        topicStr: "/eth2/e7b4bb67/bls_to_execution_change/ssz_snappy",
      },
    ],
    [GossipType.proposer_slashing]: [
      {
        topic: {
          type: GossipType.proposer_slashing,
          boundary: {fork: ForkName.phase0, epoch: GENESIS_EPOCH},
          encoding,
        },
        topicStr: "/eth2/f5a5fd42/proposer_slashing/ssz_snappy",
      },
    ],
    [GossipType.attester_slashing]: [
      {
        topic: {
          type: GossipType.attester_slashing,
          boundary: {fork: ForkName.phase0, epoch: GENESIS_EPOCH},
          encoding,
        },
        topicStr: "/eth2/f5a5fd42/attester_slashing/ssz_snappy",
      },
    ],
    [GossipType.sync_committee_contribution_and_proof]: [
      {
        topic: {
          type: GossipType.sync_committee_contribution_and_proof,
          boundary: {fork: ForkName.altair, epoch: config.ALTAIR_FORK_EPOCH},
          encoding,
        },
        topicStr: "/eth2/16abab34/sync_committee_contribution_and_proof/ssz_snappy",
      },
    ],
    [GossipType.sync_committee]: [
      {
        topic: {
          type: GossipType.sync_committee,
          boundary: {fork: ForkName.altair, epoch: config.ALTAIR_FORK_EPOCH},
          subnet: 5,
          encoding,
        },
        topicStr: "/eth2/16abab34/sync_committee_5/ssz_snappy",
      },
    ],
    [GossipType.light_client_finality_update]: [
      {
        topic: {
          type: GossipType.light_client_finality_update,
          boundary: {fork: ForkName.altair, epoch: config.ALTAIR_FORK_EPOCH},
          encoding,
        },
        topicStr: "/eth2/16abab34/light_client_finality_update/ssz_snappy",
      },
    ],
    [GossipType.light_client_optimistic_update]: [
      {
        topic: {
          type: GossipType.light_client_optimistic_update,
          boundary: {fork: ForkName.altair, epoch: config.ALTAIR_FORK_EPOCH},
          encoding,
        },
        topicStr: "/eth2/16abab34/light_client_optimistic_update/ssz_snappy",
      },
    ],
    [GossipType.execution_payload]: [
      {
        topic: {
          type: GossipType.execution_payload,
          boundary: {fork: ForkName.gloas, epoch: config.GLOAS_FORK_EPOCH},
          encoding,
        },
        topicStr: "/eth2/a41d57bd/execution_payload/ssz_snappy",
      },
    ],
    [GossipType.payload_attestation_message]: [
      {
        topic: {
          type: GossipType.payload_attestation_message,
          boundary: {fork: ForkName.gloas, epoch: config.GLOAS_FORK_EPOCH},
          encoding,
        },
        topicStr: "/eth2/a41d57bd/payload_attestation_message/ssz_snappy",
      },
    ],
    [GossipType.execution_payload_bid]: [
      {
        topic: {
          type: GossipType.execution_payload_bid,
          boundary: {fork: ForkName.gloas, epoch: config.GLOAS_FORK_EPOCH},
          encoding,
        },
        topicStr: "/eth2/a41d57bd/execution_payload_bid/ssz_snappy",
      },
    ],
    [GossipType.proposer_preferences]: [
      {
        topic: {
          type: GossipType.proposer_preferences,
          boundary: {fork: ForkName.gloas, epoch: config.GLOAS_FORK_EPOCH},
          encoding,
        },
        topicStr: "/eth2/a41d57bd/proposer_preferences/ssz_snappy",
      },
    ],
    [GossipType.inclusion_list]: [
      {
        topic: {
          type: GossipType.inclusion_list,
          boundary: {fork: ForkName.heze, epoch: config.HEZE_FORK_EPOCH},
          encoding,
        },
        topicStr: "/eth2/29065f35/inclusion_list/ssz_snappy",
      },
    ],
  };

  for (const topics of Object.values(testCases)) {
    if (topics.length === 0) throw Error("Must have a least 1 testCase for each GossipType");

    for (const {topic, topicStr} of topics) {
      it(`should encode gossip topic ${topic.type} ${topic.boundary.fork} ${topic.encoding}`, async () => {
        const topicStrRes = stringifyGossipTopic(config, topic);
        expect(topicStrRes).toBe(topicStr);
      });

      it(`should decode gossip topic ${topicStr}`, async () => {
        const outputTopic = parseGossipTopic(config, topicStr);
        expect(outputTopic).toEqual(topic);
      });
    }
  }

  const badTopicStrings: string[] = [
    // completely invalid
    "/different/protocol/entirely",
    // invalid fork digest
    "/eth2/ffffffff/beacon_attestation_5/ssz_snappy",
    // invalid gossip type
    "/eth2/f5a5fd42/beacon_attestation_foo/ssz_snappy",
    // invalid gossip type
    "/eth2/f5a5fd42/something_different/ssz_snappy",
    "/eth2/f5a5fd42/beacon_attestation/ssz_snappy",
    "/eth2/f5a5fd42/beacon_attestation_/ssz_snappy",
    "/eth2/f5a5fd42/beacon_attestation_PP/ssz_snappy",
    // invalid encoding
    "/eth2/f5a5fd42/beacon_attestation_5/ssz_supersnappy",
  ];
  for (const topicStr of badTopicStrings) {
    it(`should fail to decode invalid gossip topic string ${topicStr}`, async () => {
      // topicStr
      expect(() => parseGossipTopic(config, topicStr)).toThrow();
    });
  }

  it("should provide finite gossip size limits for every gossip type", () => {
    for (const {topic} of Object.values(testCases).flat()) {
      const maxSize = getMaxSize(topic);

      expect(Number.isFinite(maxSize)).toBe(true);
      expect(maxSize).toBeGreaterThanOrEqual(getGossipSSZType(topic).minSize);
    }
  });

  it("should match the preset p2p size bounds for Gloas progressive objects", () => {
    const boundary = {fork: ForkName.gloas, epoch: config.GLOAS_FORK_EPOCH};

    expect({
      [GossipType.beacon_block]: getMaxSize({type: GossipType.beacon_block, boundary, encoding}),
      [GossipType.beacon_aggregate_and_proof]: getMaxSize({
        type: GossipType.beacon_aggregate_and_proof,
        boundary,
        encoding,
      }),
      [GossipType.attester_slashing]: getMaxSize({
        type: GossipType.attester_slashing,
        boundary,
        encoding,
      }),
      [GossipType.execution_payload_bid]: getMaxSize({
        type: GossipType.execution_payload_bid,
        boundary,
        encoding,
      }),
    }).toEqual({
      [GossipType.beacon_block]: config.MAX_PAYLOAD_SIZE,
      [GossipType.beacon_aggregate_and_proof]: MAX_SIGNED_AGGREGATE_AND_PROOF_SIZE,
      [GossipType.attester_slashing]: MAX_ATTESTER_SLASHING_SIZE,
      [GossipType.execution_payload_bid]: MAX_SIGNED_EXECUTION_PAYLOAD_BID_SIZE,
    });
  });

  it("should match the serialized size of a sidecar with the maximum scheduled blobs", () => {
    const maxBlobs = config.BLOB_SCHEDULE.reduce(
      (max, e) => Math.max(max, e.MAX_BLOBS_PER_BLOCK),
      config.MAX_BLOBS_PER_BLOCK_ELECTRA
    );
    const sidecar = ssz.gloas.DataColumnSidecar.defaultValue();
    sidecar.column = Array.from({length: maxBlobs}, () => new Uint8Array(BYTES_PER_CELL));
    sidecar.kzgProofs = Array.from({length: maxBlobs}, () => new Uint8Array(ssz.deneb.KZGProof.fixedSize));
    expect(maxDataColumnSidecarSize).toBe(ssz.gloas.DataColumnSidecar.serialize(sidecar).length);
  });

  it("should bound Gloas sidecars by the blob schedule and preserve Fulu bounds", () => {
    const gossipTopicCache = new GossipTopicCache(config);
    const transform = new DataTransformSnappy(gossipTopicCache, null);

    const gloasTopic = {
      type: GossipType.data_column_sidecar,
      boundary: {fork: ForkName.gloas, epoch: config.GLOAS_FORK_EPOCH},
      subnet: 1,
      encoding,
    } as const;
    const gloasTopicStr = stringifyGossipTopic(config, gloasTopic);
    gossipTopicCache.setTopic(gloasTopicStr, gloasTopic);
    expect(getMaxSize(gloasTopic)).toBe(maxDataColumnSidecarSize);
    expect(() => transform.outboundTransform(gloasTopicStr, new Uint8Array(maxDataColumnSidecarSize))).not.toThrow();
    expect(() => transform.outboundTransform(gloasTopicStr, new Uint8Array(maxDataColumnSidecarSize + 1))).toThrow(
      `ssz_snappy encoded data length ${maxDataColumnSidecarSize + 1}`
    );
    expect(
      transform.inboundTransform(gloasTopicStr, snappyWasm.compress(new Uint8Array(maxDataColumnSidecarSize))).length
    ).toBe(maxDataColumnSidecarSize);
    expect(() =>
      transform.inboundTransform(gloasTopicStr, snappyWasm.compress(new Uint8Array(maxDataColumnSidecarSize + 1)))
    ).toThrow(`ssz_snappy decoded data length ${maxDataColumnSidecarSize + 1}`);

    const fuluTopic = {
      type: GossipType.data_column_sidecar,
      boundary: {fork: ForkName.fulu, epoch: config.FULU_FORK_EPOCH},
      subnet: 1,
      encoding,
    } as const;
    const fuluTopicStr = stringifyGossipTopic(config, fuluTopic);
    gossipTopicCache.setTopic(fuluTopicStr, fuluTopic);
    const fuluMaxSize = Math.min(getGossipSSZType(fuluTopic).maxSize, config.MAX_PAYLOAD_SIZE);
    expect(fuluMaxSize).toBeGreaterThan(maxDataColumnSidecarSize);
    expect(() => transform.outboundTransform(fuluTopicStr, new Uint8Array(maxDataColumnSidecarSize + 1))).not.toThrow();
    expect(() => transform.outboundTransform(fuluTopicStr, new Uint8Array(fuluMaxSize + 1))).toThrow(
      `ssz_snappy encoded data length ${fuluMaxSize + 1}`
    );
    expect(
      transform.inboundTransform(fuluTopicStr, snappyWasm.compress(new Uint8Array(maxDataColumnSidecarSize + 1))).length
    ).toBe(maxDataColumnSidecarSize + 1);
  });

  it("should use MAX_BLOBS_PER_BLOCK_ELECTRA when the blob schedule is empty", () => {
    const config = createBeaconConfig({...chainConfig, BLOB_SCHEDULE: []}, ZERO_HASH);
    const sidecar = ssz.gloas.DataColumnSidecar.defaultValue();
    sidecar.column = Array.from({length: config.MAX_BLOBS_PER_BLOCK_ELECTRA}, () => new Uint8Array(BYTES_PER_CELL));
    sidecar.kzgProofs = Array.from(
      {length: config.MAX_BLOBS_PER_BLOCK_ELECTRA},
      () => new Uint8Array(ssz.deneb.KZGProof.fixedSize)
    );
    expect(computeMaxGloasDataColumnSidecarSize(config)).toBe(ssz.gloas.DataColumnSidecar.serialize(sidecar).length);
  });

  it("should accept the largest future blob limit even when a later entry decreases it", () => {
    const config = createBeaconConfig(
      {
        ...chainConfig,
        GLOAS_FORK_EPOCH: 700000,
        BLOB_SCHEDULE: [
          {EPOCH: 700001, MAX_BLOBS_PER_BLOCK: 32},
          {EPOCH: 700002, MAX_BLOBS_PER_BLOCK: 12},
        ],
      },
      ZERO_HASH
    );
    const gossipTopicCache = new GossipTopicCache(config);
    const transform = new DataTransformSnappy(gossipTopicCache, null);
    const sidecar = ssz.gloas.DataColumnSidecar.defaultValue();
    sidecar.slot = 700001 * SLOTS_PER_EPOCH;
    sidecar.column = Array.from({length: 32}, () => new Uint8Array(BYTES_PER_CELL));
    sidecar.kzgProofs = Array.from({length: 32}, () => new Uint8Array(ssz.deneb.KZGProof.fixedSize));
    const serialized = ssz.gloas.DataColumnSidecar.serialize(sidecar);

    for (const epoch of [700000, 700001, 700002]) {
      const topicStr = stringifyGossipTopic(config, {
        type: GossipType.data_column_sidecar,
        boundary: config.getForkBoundaryAtEpoch(epoch),
        subnet: 0,
        encoding,
      });
      expect(gossipTopicCache.getTypeSizes(topicStr).maxSize, `epoch ${epoch}`).toBe(serialized.length);
      const compressed = transform.outboundTransform(topicStr, serialized);
      expect(new Uint8Array(transform.inboundTransform(topicStr, compressed)), `epoch ${epoch}`).toEqual(serialized);
      expect(
        () => transform.inboundTransform(topicStr, snappyWasm.compress(new Uint8Array(serialized.length + 1))),
        `epoch ${epoch}`
      ).toThrow(`ssz_snappy decoded data length ${serialized.length + 1}`);
    }
  });

  it("should use the Heze bid size limit post-Heze", () => {
    const boundary = {fork: ForkName.heze, epoch: config.HEZE_FORK_EPOCH};

    expect(getMaxSize({type: GossipType.execution_payload_bid, boundary, encoding})).toBe(
      MAX_SIGNED_EXECUTION_PAYLOAD_BID_SIZE_HEZE
    );
  });

  it("should bound inclusion lists by the preset signed inclusion list size", () => {
    const boundary = {fork: ForkName.heze, epoch: config.HEZE_FORK_EPOCH};

    const topic = {type: GossipType.inclusion_list, boundary, encoding} as const;
    expect(getGossipSSZMaxSize(topic, config, getGossipSSZType(topic))).toBe(MAX_SIGNED_INCLUSION_LIST_SIZE);
  });

  it("should cap Gloas progressive gossip objects at or below their theoretical SSZ max", () => {
    const boundary = {fork: ForkName.gloas, epoch: config.GLOAS_FORK_EPOCH};

    for (const topic of [
      {type: GossipType.beacon_block, boundary, encoding},
      {type: GossipType.beacon_aggregate_and_proof, boundary, encoding},
      {type: GossipType.attester_slashing, boundary, encoding},
      {type: GossipType.execution_payload, boundary, encoding},
      {type: GossipType.execution_payload_bid, boundary, encoding},
      {type: GossipType.data_column_sidecar, boundary, subnet: 1, encoding},
    ] as const) {
      expect(getMaxSize(topic)).toBeLessThanOrEqual(getGossipSSZType(topic).maxSize);
    }
  });

  it("should reject gossip bytes above the per-topic limit before outbound compression", () => {
    const topic = {
      type: GossipType.beacon_aggregate_and_proof,
      boundary: {fork: ForkName.gloas, epoch: config.GLOAS_FORK_EPOCH},
      encoding,
    } as const;
    const topicStr = stringifyGossipTopic(config, topic);
    const gossipTopicCache = new GossipTopicCache(config);
    const transform = new DataTransformSnappy(gossipTopicCache, null);

    gossipTopicCache.setTopic(topicStr, topic);

    expect(() =>
      transform.outboundTransform(topicStr, new Uint8Array(MAX_SIGNED_AGGREGATE_AND_PROOF_SIZE + 1))
    ).toThrow(`ssz_snappy encoded data length ${MAX_SIGNED_AGGREGATE_AND_PROOF_SIZE + 1}`);
  });

  describe("getAllowedTopics", () => {
    // A config with every fork scheduled so all fork boundaries (and their topics) are present
    const allForksConfig = createBeaconConfig(
      {
        ...chainConfig,
        ALTAIR_FORK_EPOCH: 1,
        BELLATRIX_FORK_EPOCH: 2,
        CAPELLA_FORK_EPOCH: 3,
        DENEB_FORK_EPOCH: 4,
        ELECTRA_FORK_EPOCH: 5,
        FULU_FORK_EPOCH: 6,
        GLOAS_FORK_EPOCH: 7,
      },
      ZERO_HASH
    );
    const nodeId = computeNodeId(getValidPeerId());
    const networkConfig: NetworkConfig = {
      nodeId,
      config: allForksConfig,
      custodyConfig: new CustodyConfig({nodeId, config: allForksConfig}),
    };
    const allowedTopics = getAllowedTopics(networkConfig);

    const findBoundary = (fork: ForkName) => {
      const boundary = allForksConfig.forkBoundariesAscendingEpochOrder.find((b) => b.fork === fork);
      if (!boundary) throw Error(`no boundary for fork ${fork}`);
      return boundary;
    };

    it("is a superset of every topic the node may subscribe to across all forks", () => {
      for (const boundary of allForksConfig.forkBoundariesAscendingEpochOrder) {
        const topics = getCoreTopicsAtFork(networkConfig, boundary.fork, {
          subscribeAllSubnets: true,
          disableLightClientServer: false,
        });
        for (const topic of topics) {
          const topicStr = stringifyGossipTopic(allForksConfig, {...topic, boundary});
          expect(allowedTopics.has(topicStr), `missing subscribed topic ${topicStr}`).toBe(true);
        }
      }
    });

    it("includes all attestation subnets", () => {
      const boundary = findBoundary(ForkName.phase0);
      for (let subnet = 0; subnet < ATTESTATION_SUBNET_COUNT; subnet++) {
        const topicStr = stringifyGossipTopic(allForksConfig, {type: GossipType.beacon_attestation, subnet, boundary});
        expect(allowedTopics.has(topicStr), `missing ${topicStr}`).toBe(true);
      }
    });

    it("includes ALL data column subnets at fulu, not just the sampled ones", () => {
      const boundary = findBoundary(ForkName.fulu);
      for (let subnet = 0; subnet < allForksConfig.DATA_COLUMN_SIDECAR_SUBNET_COUNT; subnet++) {
        const topicStr = stringifyGossipTopic(allForksConfig, {
          type: GossipType.data_column_sidecar,
          subnet,
          boundary,
        });
        expect(allowedTopics.has(topicStr), `missing ${topicStr}`).toBe(true);
      }
    });

    it("only contains valid, parseable topic strings", () => {
      expect(allowedTopics.size).toBeGreaterThan(0);
      for (const topicStr of allowedTopics) {
        expect(() => parseGossipTopic(allForksConfig, topicStr), `unparseable allowed topic ${topicStr}`).not.toThrow();
      }
    });

    it("excludes attacker-controlled topics (out-of-range subnet, unknown digest, garbage)", () => {
      const boundary = findBoundary(ForkName.phase0);
      // Valid fork digest + format, but out-of-range attestation subnet
      const outOfRangeSubnet = stringifyGossipTopic(allForksConfig, {
        type: GossipType.beacon_attestation,
        subnet: 9999,
        boundary,
      });
      expect(allowedTopics.has(outOfRangeSubnet)).toBe(false);
      // Unknown fork digest
      expect(allowedTopics.has("/eth2/ffffffff/beacon_attestation_5/ssz_snappy")).toBe(false);
      // Garbage
      expect(allowedTopics.has("/attacker/garbage/topic")).toBe(false);
    });
  });

  describe("gossipTopicAllowPublishToZeroPeers", () => {
    it("has an entry for every gossip type", () => {
      for (const gossipType of Object.values(GossipType)) {
        expect(gossipTopicAllowPublishToZeroPeers[gossipType]).toBeTypeOf("boolean");
      }
    });

    it("only opts out for topics that tolerate reaching no peer", () => {
      const allowed = Object.values(GossipType).filter((type) => gossipTopicAllowPublishToZeroPeers[type]);

      // A publish that reached no peer is a failed broadcast and must surface to the caller. Adding a
      // topic here silently turns that failure into a success, so it should be a deliberate change.
      expect(allowed.sort()).toEqual(
        [
          GossipType.data_column_sidecar,
          GossipType.light_client_finality_update,
          GossipType.light_client_optimistic_update,
        ].sort()
      );
    });
  });

  describe("getCoreTopicsAtFork at pq", () => {
    const pqConfig = createBeaconConfig(
      {
        ...chainConfig,
        ALTAIR_FORK_EPOCH: 1,
        BELLATRIX_FORK_EPOCH: 2,
        CAPELLA_FORK_EPOCH: 3,
        DENEB_FORK_EPOCH: 4,
        ELECTRA_FORK_EPOCH: 5,
        FULU_FORK_EPOCH: 6,
        GLOAS_FORK_EPOCH: 7,
        PQ_FORK_EPOCH: 8,
      },
      ZERO_HASH
    );
    const nodeId = computeNodeId(getValidPeerId());
    const networkConfig: NetworkConfig = {
      nodeId,
      config: pqConfig,
      custodyConfig: new CustodyConfig({nodeId, config: pqConfig}),
    };
    // pq removes sync committees and with them the light client protocol
    const removedAtPq = [
      GossipType.sync_committee_contribution_and_proof,
      GossipType.sync_committee,
      GossipType.light_client_optimistic_update,
      GossipType.light_client_finality_update,
    ];

    it("subscribes to no sync committee or light client topic", () => {
      const types = getCoreTopicsAtFork(networkConfig, ForkName.pq, {
        subscribeAllSubnets: true,
        disableLightClientServer: false,
      }).map((topic) => topic.type);
      for (const type of removedAtPq) {
        expect(types, `pq still subscribes to ${type}`).not.toContain(type);
      }
    });

    it("still subscribes to them at gloas", () => {
      const types = getCoreTopicsAtFork(networkConfig, ForkName.gloas, {
        subscribeAllSubnets: true,
        disableLightClientServer: false,
      }).map((topic) => topic.type);
      for (const type of removedAtPq) {
        expect(types, `gloas no longer subscribes to ${type}`).toContain(type);
      }
    });
  });
});
