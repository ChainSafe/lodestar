import {generateKeyPair} from "@libp2p/crypto/keys";
import {describe, expect, it, vi} from "vitest";
import {BitArray} from "@chainsafe/ssz";
import {createBeaconConfig, createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {MAX_COMMITTEES_PER_SLOT_PQ} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {ChainEventEmitter} from "../../../../src/chain/emitter.js";
import {
  PqEvent,
  PqTelemetry,
  PqTelemetryExporter,
  TelemetryRecord,
  TelemetrySession,
  captureRawTimePoint,
} from "../../../../src/chain/pq/telemetry/index.js";
import {NetworkEventBus} from "../../../../src/network/events.js";
import {Network} from "../../../../src/network/network.js";
import {waggleTopicAtBoundary} from "../../../../src/network/waggle/eth2Waggle.js";

describe("network / waggle / publishPqAggregate", () => {
  const config = createBeaconConfig(
    createChainForkConfig({
      ...defaultChainConfig,
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
      PQ_FORK_EPOCH: 0,
    }),
    Buffer.alloc(32, 0x01)
  );

  async function setup(publishPqAggregate: ReturnType<typeof vi.fn>): Promise<{
    network: Network;
    telemetry: PqTelemetry;
    records: TelemetryRecord[];
  }> {
    const records: TelemetryRecord[] = [];
    const exporter: PqTelemetryExporter = {export: (record) => void records.push(record), close: async () => {}};
    const telemetry = new PqTelemetry(
      config,
      {
        nodeId: "lodestar-1",
        clientCommit: "v0/abcdef",
        proverLogInvRate: 2,
        genesisTime: 1_800_000_000,
        getCommitteesPerSlot: () => 2,
      },
      new TelemetrySession({nodeId: "lodestar-1", serviceName: "lodestar-bn"}, () => exporter, null, testLogger())
    );
    records.length = 0;

    const network = new Network({
      opts: {},
      privateKey: await generateKeyPair("secp256k1"),
      config,
      chain: {clock: {currentSlot: 10}, emitter: new ChainEventEmitter(), pqTelemetry: telemetry},
      logger: testLogger(),
      networkEventBus: new NetworkEventBus(),
      networkProcessor: {},
      core: {publishPqAggregate},
      aggregatorTracker: {},
      metrics: null,
    } as unknown as ConstructorParameters<typeof Network>[0]);

    return {network, telemetry, records};
  }

  function makeSignedPqAggregate() {
    const signed = ssz.pq.SignedPqAggregate.defaultValue();
    signed.signedAggregateHeader.message.aggregatorIndex = 7;
    signed.signedAggregateHeader.message.aggregate.data.slot = 10;
    signed.signedAggregateHeader.message.aggregate.aggregationBits = BitArray.fromBoolArray([true, true, false, false]);
    signed.signedAggregateHeader.message.aggregate.committeeBits = BitArray.fromSingleBit(
      MAX_COMMITTEES_PER_SLOT_PQ,
      1
    );
    signed.proof = new Uint8Array(128).fill(3);
    return signed;
  }

  it("wires accepted, no_topic, and failing publishes into PQ telemetry", async () => {
    const signed = makeSignedPqAggregate();
    const expectedTopic = waggleTopicAtBoundary(config, config.getForkBoundaryAtEpoch(0));
    const expectedRoot = toRootHex(ssz.pq.AggregateHeader.hashTreeRoot(signed.signedAggregateHeader.message));

    const corePublish = vi
      .fn()
      .mockImplementationOnce(async () => {
        const invoked = captureRawTimePoint();
        return {
          outcome: "accepted",
          invoked,
          at: {unixNs: invoked.unixNs + 1_000_000n, monoNs: invoked.monoNs + 1_000_000n},
        };
      })
      .mockImplementationOnce(async () => ({
        outcome: "no_topic",
        at: captureRawTimePoint(),
      }))
      .mockRejectedValueOnce(Error("worker disconnected"));

    const {network, telemetry, records} = await setup(corePublish);
    telemetry.committeeDuty(10, 1, 4, 0);
    telemetry.closeCollection(10, 1, 4, 2);

    await network.publishPqAggregate(signed);
    await network.publishPqAggregate(signed);
    await expect(network.publishPqAggregate(signed)).rejects.toThrow("worker disconnected");

    const pubs = records.filter((record) => record.event_name === PqEvent.aggregatePublication);
    const duties = records.filter((record) => record.event_name === PqEvent.dutyCompleted);
    expect(pubs).toHaveLength(3);
    expect(pubs[0].data).toMatchObject({
      message: {
        topic: expectedTopic,
        transport: "waggle",
        woof_header_root: expectedRoot,
        slot: 10,
        aggregator_index: 7,
      },
      result: {outcome: "accepted", stage: "network", reason: "none"},
      origin_dispatch: {missing: "not_exposed"},
      sizes: {
        ssz_bytes: {missing: "not_exposed"},
        compressed_payload_bytes: {missing: "not_exposed"},
        proof_bytes: 128,
      },
    });
    expect(pubs[1].data).toMatchObject({
      invoked: {missing: "not_reached"},
      origin_dispatch: {missing: "not_reached"},
      result: {outcome: "failed", stage: "local", reason: "no_topic"},
    });
    expect(pubs[2].data).toMatchObject({
      invoked: {missing: "not_exposed"},
      origin_dispatch: {missing: "not_exposed"},
      result: {outcome: "failed", stage: "network", reason: "other"},
    });
    expect(duties).toHaveLength(1);
    expect(duties[0].data).toMatchObject({
      kind: "committee",
      slot: 10,
      outcome: "published",
      publication: pubs[0].data.publication,
      published_at: pubs[0].data.invoked,
    });
  });
});
