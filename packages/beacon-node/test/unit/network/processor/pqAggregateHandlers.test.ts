import {beforeEach, describe, expect, it, vi} from "vitest";
import {BitArray} from "@chainsafe/ssz";
import {createBeaconConfig, createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {MAX_COMMITTEES_PER_SLOT_PQ, TOTAL_PROOF_CHUNKS} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {AttestationError, AttestationErrorCode, GossipAction} from "../../../../src/chain/errors/index.js";
import {IBeaconChain} from "../../../../src/chain/index.js";
import {InsertOutcome} from "../../../../src/chain/opPools/types.js";
import {addPqAggregate} from "../../../../src/chain/pq/index.js";
import {
  PqEvent,
  PqTelemetry,
  PqTelemetryExporter,
  TelemetryRecord,
  TelemetrySession,
  captureRawTimePoint,
} from "../../../../src/chain/pq/telemetry/index.js";
import {validateApiPqAggregate} from "../../../../src/chain/validation/aggregateAndProof.js";
import {NetworkEvent, NetworkEventBus} from "../../../../src/network/events.js";
import {subscribePqAggregateEvents} from "../../../../src/network/processor/pqAggregateHandlers.js";

vi.mock("../../../../src/chain/validation/aggregateAndProof.js", () => ({
  validateApiPqAggregate: vi.fn(),
  validatePqAggregateHeader: vi.fn(),
}));

vi.mock("../../../../src/chain/pq/index.js", () => ({
  addPqAggregate: vi.fn(),
}));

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

const TOPIC = "/eth2/01020304/beacon_aggregate_and_proof/ssz_snappy";
const ATT_DATA_ROOT = `0x${"aa".repeat(32)}`;

describe("network / processor / pqAggregateHandlers", () => {
  let records: TelemetryRecord[];
  let events: NetworkEventBus;
  let invalidEvents: string[];
  let chain: IBeaconChain;

  beforeEach(() => {
    vi.clearAllMocks();
    records = [];
    invalidEvents = [];
    events = new NetworkEventBus();
    events.on(NetworkEvent.pqAggregateInvalid, ({aggregateKey}) => {
      invalidEvents.push(aggregateKey);
    });

    const exporter: PqTelemetryExporter = {export: (record) => void records.push(record), close: async () => {}};
    const pqTelemetry = new PqTelemetry(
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
    records = [];

    chain = {
      config,
      pqTelemetry,
      pqAttestationPool: {},
      forkChoice: {onAttestation: vi.fn()},
      emitter: {emit: vi.fn()},
    } as unknown as IBeaconChain;

    subscribePqAggregateEvents({chain, events, logger: testLogger()});
  });

  function makeSignedHeader(): {
    headerBytes: Uint8Array;
    proofBytes: Uint8Array;
    woofHeaderRoot: string;
  } {
    const signedHeader = ssz.pq.SignedAggregateHeader.defaultValue();
    signedHeader.message.aggregatorIndex = 5;
    signedHeader.message.aggregate.data.slot = 10;
    signedHeader.message.aggregate.aggregationBits = BitArray.fromBoolArray([true, false, true, false]);
    signedHeader.message.aggregate.committeeBits = BitArray.fromSingleBit(MAX_COMMITTEES_PER_SLOT_PQ, 1);
    return {
      headerBytes: ssz.pq.SignedAggregateHeader.serialize(signedHeader),
      proofBytes: new Uint8Array(64).fill(9),
      woofHeaderRoot: toRootHex(ssz.pq.AggregateHeader.hashTreeRoot(signedHeader.message)),
    };
  }

  async function flushMicrotasks(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it("wires completed waggle receipt through validation and pool insertion into PQ telemetry", async () => {
    const {headerBytes, proofBytes, woofHeaderRoot} = makeSignedHeader();
    vi.mocked(validateApiPqAggregate).mockResolvedValue({
      indexedAttestation: {
        attestingIndices: [10, 12],
        data: ssz.phase0.AttestationData.defaultValue(),
        proof: proofBytes,
      },
      committeeValidatorIndices: new Uint32Array([10, 11, 12, 13]),
      attDataRootHex: ATT_DATA_ROOT,
    });
    vi.mocked(addPqAggregate).mockReturnValue(InsertOutcome.NewData);

    const ready = captureRawTimePoint();
    events.emit(NetworkEvent.pqAggregateCompleted, {
      aggregateKey: "agg-1",
      topic: TOPIC,
      woofHeaderRoot,
      slot: 10,
      aggregatorIndex: 5,
      headerBytes,
      proofBytes,
      from: "peer-1",
      telemetry: {
        trackingId: "waggle-track-1",
        reconstructionReady: ready,
        progress: {
          headerReady: ready,
          firstValidPiece: ready,
          pieceOffsetsUs: Array.from({length: TOTAL_PROOF_CHUNKS}, () => 0),
        },
      },
    });
    await flushMicrotasks();

    expect(records.map((record) => record.event_name)).toEqual([PqEvent.aggregateReceived, PqEvent.aggregateProcessed]);
    expect(records[0].data).toMatchObject({
      message: {topic: TOPIC, transport: "waggle", woof_header_root: woofHeaderRoot, slot: 10, aggregator_index: 5},
      tracking: {id: "waggle-track-1"},
    });
    expect(records[1].data).toMatchObject({
      message: records[0].data.message,
      attempt: records[0].data.attempt,
      receipt_attempt: records[0].data.attempt,
      submitted: {missing: "not_applicable"},
      admission: {outcome: "not_applicable"},
      outcome: "accepted",
      decision_stage: "validation",
      pool_outcome: "inserted",
      vote: {slot: 10, committee_index: 1, signers: 2, committee: {members: 4, state_root: {missing: "not_exposed"}}},
      sizes: {
        ssz_bytes: {missing: "not_exposed"},
        compressed_payload_bytes: {missing: "not_exposed"},
        proof_bytes: 64,
      },
    });
    expect(invalidEvents).toEqual([]);
  });

  it("records malformed, validation-refused, pool-error, and incomplete waggle events", async () => {
    const {headerBytes, proofBytes, woofHeaderRoot} = makeSignedHeader();
    const ready = captureRawTimePoint();

    // 1. Malformed header bytes
    events.emit(NetworkEvent.pqAggregateCompleted, {
      aggregateKey: "agg-malformed",
      topic: TOPIC,
      woofHeaderRoot,
      slot: 10,
      aggregatorIndex: 5,
      headerBytes: new Uint8Array([1, 2, 3]),
      proofBytes,
      from: "peer-1",
      telemetry: {trackingId: "waggle-track-2", reconstructionReady: ready},
    });

    // 2. Validation rejected
    vi.mocked(validateApiPqAggregate).mockRejectedValueOnce(
      new AttestationError(GossipAction.REJECT, {code: AttestationErrorCode.INVALID_SIGNATURE})
    );
    events.emit(NetworkEvent.pqAggregateCompleted, {
      aggregateKey: "agg-rejected",
      topic: TOPIC,
      woofHeaderRoot,
      slot: 10,
      aggregatorIndex: 5,
      headerBytes,
      proofBytes,
      from: "peer-1",
      telemetry: {trackingId: "waggle-track-3", reconstructionReady: ready},
    });

    // 3. Pool throws after validation passes
    vi.mocked(validateApiPqAggregate).mockResolvedValueOnce({
      indexedAttestation: {
        attestingIndices: [10, 12],
        data: ssz.phase0.AttestationData.defaultValue(),
        proof: proofBytes,
      },
      committeeValidatorIndices: new Uint32Array([10, 11, 12, 13]),
      attDataRootHex: ATT_DATA_ROOT,
    });
    vi.mocked(addPqAggregate).mockImplementationOnce(() => {
      throw Error("pool failure");
    });
    events.emit(NetworkEvent.pqAggregateCompleted, {
      aggregateKey: "agg-pool-err",
      topic: TOPIC,
      woofHeaderRoot,
      slot: 10,
      aggregatorIndex: 5,
      headerBytes,
      proofBytes,
      from: "peer-1",
      telemetry: {trackingId: "waggle-track-4", reconstructionReady: ready},
    });

    // 4. Incomplete tracker event
    events.emit(NetworkEvent.pqAggregateIncomplete, {
      topic: TOPIC,
      woofHeaderRoot,
      slot: 10,
      aggregatorIndex: 5,
      trackingId: "waggle-track-5",
      terminal: ready,
      outcome: "expired",
      reason: "timeout",
      reconstructionReady: null,
    });

    await flushMicrotasks();

    const processed = records.filter((record) => record.event_name === PqEvent.aggregateProcessed);
    expect(processed).toHaveLength(3);
    expect(processed[0].data).toMatchObject({
      outcome: "rejected",
      decision_stage: "decode",
      reason: "decode_error",
      metadata_status: "malformed",
    });
    expect(processed[1].data).toMatchObject({
      outcome: "rejected",
      decision_stage: "validation",
      reason: "invalid",
      pool_outcome: "not_applicable",
    });
    expect(processed[2].data).toMatchObject({
      outcome: "accepted",
      decision_stage: "validation",
      pool_outcome: "error",
      pool_reason: "pool_error",
    });

    const incomplete = records.filter((record) => record.event_name === PqEvent.aggregateReceiveIncomplete);
    expect(incomplete).toHaveLength(1);
    expect(incomplete[0].data).toMatchObject({
      tracking: {id: "waggle-track-5"},
      outcome: "expired",
      reason: "timeout",
    });
    expect(invalidEvents).toEqual(["agg-malformed", "agg-rejected"]);
  });
});
