import {TopicValidatorResult} from "@libp2p/gossipsub";
import {Mock, beforeEach, describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {createBeaconConfig} from "@lodestar/config";
import {config} from "@lodestar/config/default";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName, GENESIS_EPOCH} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {MapDef} from "@lodestar/utils";
import {ChainEvent, ChainEventEmitter} from "../../../../src/chain/emitter.js";
import {GossipErrorCode} from "../../../../src/chain/errors/gossipValidation.js";
import {IBeaconChain} from "../../../../src/chain/interface.js";
import {
  ClEvent,
  ClTelemetry,
  ClockReading,
  RecordData,
  TelemetryRecord,
  TelemetrySession,
  VoteTelemetry,
  allVoteSlotPositions,
  getErrorType,
} from "../../../../src/chain/pq/telemetry/index.js";
import {IBeaconDb} from "../../../../src/db/interface.js";
import {NetworkEvent, NetworkEventBus} from "../../../../src/network/events.js";
import {GossipType} from "../../../../src/network/gossip/interface.js";
import {PeerAction} from "../../../../src/network/peers/score/interface.js";
import {
  MAX_AWAITING_MESSAGES_PER_ROOT,
  MAX_BUFFERED_ROOTS_PER_SLOT,
  MAX_SEARCHED_ROOTS_PER_SLOT,
  MAX_UNKNOWN_ROOTS_SLOT_CACHE_SIZE,
  NetworkProcessor,
  NetworkProcessorModules,
} from "../../../../src/network/processor/index.js";
import {PendingGossipsubMessage} from "../../../../src/network/processor/types.js";
import {PeerIdStr} from "../../../../src/util/peerId.js";
import {ClockStopped} from "../../../mocks/clock.js";

// per-(root, topic) message caps, read from the source so the tests track the real limits
const MAX_BID_PER_ROOT = MAX_AWAITING_MESSAGES_PER_ROOT[GossipType.execution_payload_bid] as number;
const MAX_EXECUTION_PAYLOAD_PER_ROOT = MAX_AWAITING_MESSAGES_PER_ROOT[GossipType.execution_payload] as number;
const MAX_DATA_COLUMN_PER_ROOT = MAX_AWAITING_MESSAGES_PER_ROOT[GossipType.data_column_sidecar] as number;

// When a gossip message points at a block we don't have yet, we hold the message and look the block up.
// A malicious peer could flood us with messages pointing at blocks that will never arrive, so we put two
// limits in place: how much we're willing to hold in memory, and how many block lookups we'll start.
// These tests exercise both limits, and check that a real block is still recovered when an attacker floods.
describe("NetworkProcessor: handling gossip that points at an unknown block", () => {
  const clockSlot = 1000;
  const peerIdStr = "16Uiu2HAmTestGossipPeer" as PeerIdStr;

  let processor: NetworkProcessor;
  let chain: IBeaconChain;
  let emitter: ChainEventEmitter;
  let unknownBlockRootSpy: Mock<(data: unknown) => void>;
  let unknownEnvelopeBlockRootSpy: Mock<(data: unknown) => void>;
  let unknownEnvelopeBlockRootSlotSpy: Mock<(data: unknown) => void>;
  let reportPeerSpy: Mock<(peer: PeerIdStr, action: PeerAction, actionName: string) => void>;
  let modules: NetworkProcessorModules;

  beforeEach(() => {
    emitter = new ChainEventEmitter();
    unknownBlockRootSpy = vi.fn();
    unknownEnvelopeBlockRootSpy = vi.fn();
    unknownEnvelopeBlockRootSlotSpy = vi.fn();
    reportPeerSpy = vi.fn();
    // the unknown-root search (recovery signal to BlockInputSync) is emitted here - our observable surface
    emitter.on(ChainEvent.unknownBlockRoot, (data) => unknownBlockRootSpy(data));
    emitter.on(ChainEvent.unknownEnvelopeBlockRoot, (data) => unknownEnvelopeBlockRootSpy(data));
    emitter.on(ChainEvent.unknownEnvelopeBlockRootSlot, (data) => unknownEnvelopeBlockRootSlotSpy(data));

    chain = {
      clock: new ClockStopped(clockSlot),
      emitter,
      forkChoice: {
        hasBlockHexUnsafe: vi.fn().mockReturnValue(false),
        hasPayloadHexUnsafe: vi.fn().mockReturnValue(false),
        getBlockHexAndBlockHash: vi.fn().mockReturnValue(undefined),
        getBlockHexDefaultStatus: vi.fn().mockReturnValue(null),
      },
      seenBlock: vi.fn().mockReturnValue(false),
      seenPayloadEnvelope: vi.fn().mockReturnValue(false),
      // messages of known blocks go to the validation queue, keep them there
      blsThreadPoolCanAcceptWork: vi.fn().mockReturnValue(false),
    } as unknown as IBeaconChain;

    modules = {
      chain,
      core: {reportPeer: reportPeerSpy},
      db: null as unknown as IBeaconDb,
      events: new NetworkEventBus(),
      config,
      logger: {debug: vi.fn(), verbose: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()},
      metrics: null,
      gossipHandlers: {},
    } as unknown as NetworkProcessorModules;

    processor = new NetworkProcessor(modules, {});
  });

  function emit(topicType: GossipType, fork: ForkName, data: Uint8Array): void {
    (processor as unknown as {events: NetworkEventBus}).events.emit(NetworkEvent.pendingGossipsubMessage, {
      topic: {type: topicType, boundary: {fork, epoch: GENESIS_EPOCH}},
      msg: {data},
      msgId: "id",
      propagationSource: peerIdStr,
      clientAgent: "",
      clientVersion: "",
      seenTimestampSec: 0,
      startProcessUnixSec: null,
    } as unknown as PendingGossipsubMessage);
  }

  /** An aggregate that votes for a different unknown block per `rootByte` (each becomes a distinct unknown block). */
  function processAggregate(rootByte: number, slot = clockSlot): void {
    const signedAggregateAndProof = ssz.phase0.SignedAggregateAndProof.defaultValue();
    signedAggregateAndProof.message.aggregate.data.slot = slot;
    signedAggregateAndProof.message.aggregate.data.beaconBlockRoot = Buffer.alloc(32, rootByte);
    const data = ssz.phase0.SignedAggregateAndProof.serialize(signedAggregateAndProof);
    emit(GossipType.beacon_aggregate_and_proof, ForkName.phase0, data);
  }

  /** A gloas aggregate voting that the payload of the unknown block is present (index = 1). */
  function processGloasAggregatePayloadPresent(rootByte: number, slot = clockSlot): void {
    const signedAggregateAndProof = ssz.gloas.SignedAggregateAndProof.defaultValue();
    signedAggregateAndProof.message.aggregate.data.slot = slot;
    signedAggregateAndProof.message.aggregate.data.beaconBlockRoot = Buffer.alloc(32, rootByte);
    signedAggregateAndProof.message.aggregate.data.index = 1;
    const data = ssz.gloas.SignedAggregateAndProof.serialize(signedAggregateAndProof);
    emit(GossipType.beacon_aggregate_and_proof, ForkName.gloas, data);
  }

  /** A PTC vote that the payload of the unknown block is present. */
  function processPayloadAttestationMessage(rootByte = 0xee): void {
    const payloadAttestationMessage = ssz.gloas.PayloadAttestationMessage.defaultValue();
    payloadAttestationMessage.data.slot = clockSlot;
    payloadAttestationMessage.data.beaconBlockRoot = Buffer.alloc(32, rootByte);
    payloadAttestationMessage.data.payloadPresent = true;
    const data = ssz.gloas.PayloadAttestationMessage.serialize(payloadAttestationMessage);
    emit(GossipType.payload_attestation_message, ForkName.gloas, data);
  }

  /** Competing bids from different builders, all for the same unknown block (they pile up under one block). */
  function processBid(builderIndex: number): void {
    const signedBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    signedBid.message.slot = clockSlot;
    signedBid.message.builderIndex = builderIndex;
    signedBid.message.parentBlockRoot = Buffer.alloc(32, 0xaa);
    signedBid.message.parentBlockHash = Buffer.alloc(32, 0xbb);
    const data = ssz.gloas.SignedExecutionPayloadBid.serialize(signedBid);
    emit(GossipType.execution_payload_bid, ForkName.gloas, data);
  }

  /** Data column messages (one per column index), all for the same unknown block. */
  function processDataColumn(index: number, rootByte = 0xcc): void {
    const sidecar = ssz.gloas.DataColumnSidecar.defaultValue();
    sidecar.index = index;
    sidecar.slot = clockSlot;
    sidecar.beaconBlockRoot = Buffer.alloc(32, rootByte);
    const data = ssz.gloas.DataColumnSidecar.serialize(sidecar);
    emit(GossipType.data_column_sidecar, ForkName.gloas, data);
  }

  /** An execution payload for an unknown block (there is only ever one payload per block). */
  function processExecutionPayload(rootByte = 0xdd): void {
    const signedEnvelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
    signedEnvelope.message.payload.slotNumber = clockSlot;
    signedEnvelope.message.beaconBlockRoot = Buffer.alloc(32, rootByte);
    const data = ssz.gloas.SignedExecutionPayloadEnvelope.serialize(signedEnvelope);
    emit(GossipType.execution_payload, ForkName.gloas, data);
  }

  /** A sync committee message signing an unknown block. */
  function processSyncCommitteeMessage(rootByte: number): void {
    const syncCommitteeMessage = ssz.altair.SyncCommitteeMessage.defaultValue();
    syncCommitteeMessage.slot = clockSlot;
    syncCommitteeMessage.beaconBlockRoot = Buffer.alloc(32, rootByte);
    const data = ssz.altair.SyncCommitteeMessage.serialize(syncCommitteeMessage);
    emit(GossipType.sync_committee, ForkName.altair, data);
  }

  /** A sync committee contribution signing an unknown block. */
  function processContributionAndProof(rootByte: number): void {
    const signedContributionAndProof = ssz.altair.SignedContributionAndProof.defaultValue();
    signedContributionAndProof.message.contribution.slot = clockSlot;
    signedContributionAndProof.message.contribution.beaconBlockRoot = Buffer.alloc(32, rootByte);
    const data = ssz.altair.SignedContributionAndProof.serialize(signedContributionAndProof);
    emit(GossipType.sync_committee_contribution_and_proof, ForkName.altair, data);
  }

  function bufferedBlockCount(): number {
    return (processor as unknown as {awaitingBlockMessageCount: number}).awaitingBlockMessageCount;
  }

  function bufferedPayloadCount(): number {
    return (processor as unknown as {awaitingPayloadMessageCount: number}).awaitingPayloadMessageCount;
  }

  /** number of distinct block roots we currently hold messages for */
  function distinctBlockRoots(): number {
    return (processor as unknown as {awaitingMessagesByBlockRoot: {size: number}}).awaitingMessagesByBlockRoot.size;
  }

  function lastEnvelopeSearch(): {slot?: number; peer?: PeerIdStr} | undefined {
    return unknownEnvelopeBlockRootSpy.mock.calls.at(-1)?.[0] as {slot?: number; peer?: PeerIdStr} | undefined;
  }

  function lastEnvelopeSlotSearch(): {slot?: number; peer?: PeerIdStr} | undefined {
    return unknownEnvelopeBlockRootSlotSpy.mock.calls.at(-1)?.[0] as {slot?: number; peer?: PeerIdStr} | undefined;
  }

  describe("how many unknown blocks we hold messages for, per slot", () => {
    it("stops holding messages once too many different blocks are unknown in the same slot", () => {
      for (let i = 1; i <= MAX_BUFFERED_ROOTS_PER_SLOT + 1; i++) {
        processAggregate(i);
      }
      // we hold messages for at most 5 unknown blocks per slot; messages for the 6th block are dropped,
      // so a flood of fake blocks can't grow our memory without bound
      expect(bufferedBlockCount()).toBe(MAX_BUFFERED_ROOTS_PER_SLOT);
    });

    it("still holds another message for a block we are already waiting on", () => {
      for (let i = 1; i <= MAX_BUFFERED_ROOTS_PER_SLOT; i++) {
        processAggregate(i);
      }
      expect(bufferedBlockCount()).toBe(MAX_BUFFERED_ROOTS_PER_SLOT);
      // the limit counts distinct unknown blocks, not messages: a second message for a block we already
      // wait on is still held, even though we're at the block limit
      processAggregate(1);
      expect(bufferedBlockCount()).toBe(MAX_BUFFERED_ROOTS_PER_SLOT + 1);
    });

    it("keeps looking up a real block even after it stops holding messages for it", () => {
      for (let i = 1; i <= MAX_BUFFERED_ROOTS_PER_SLOT + 1; i++) {
        processAggregate(i);
      }
      // an attacker can fill the 5 hold slots with fake blocks first; the 6th (real) block is no longer
      // held, but we still look it up by root, so it can be fetched and the node recovers
      expect(unknownBlockRootSpy).toHaveBeenCalledTimes(MAX_BUFFERED_ROOTS_PER_SLOT + 1);
    });

    it("does not let a repeated block sneak past the hold limit (sending each block twice)", () => {
      // an over-limit block's first message is looked up but not held, which leaves it "tracked". The bug:
      // a second message for that same block would then be treated as already-held and slip into the buffer,
      // letting an attacker hold messages for far more than 5 blocks by sending each one twice.
      const blocks = 10;
      for (let i = 1; i <= blocks; i++) {
        processAggregate(i);
        processAggregate(i); // same block again
      }
      // still only 5 distinct blocks are held, no matter how many times each is repeated
      expect(distinctBlockRoots()).toBe(MAX_BUFFERED_ROOTS_PER_SLOT);
    });

    it("applies the per-slot hold limit only to slots we have not expired yet", () => {
      // we accept messages up to 32 slots old, but expire held messages after a few slots. Holding messages
      // for an already expired slot would give each of those old slots its own 5-block budget
      let rootByte = 1;
      for (let slot = clockSlot - 32; slot <= clockSlot; slot++) {
        for (let i = 0; i < MAX_BUFFERED_ROOTS_PER_SLOT; i++) {
          processAggregate(rootByte++, slot);
        }
      }
      expect(distinctBlockRoots()).toBe(MAX_UNKNOWN_ROOTS_SLOT_CACHE_SIZE * MAX_BUFFERED_ROOTS_PER_SLOT);
    });

    it("does not hold messages waiting on an unknown payload from an already expired slot", () => {
      processGloasAggregatePayloadPresent(1, clockSlot - MAX_UNKNOWN_ROOTS_SLOT_CACHE_SIZE);
      // the payload is still looked up, the message is just not held
      expect(unknownEnvelopeBlockRootSpy).toHaveBeenCalledTimes(1);
      expect(bufferedPayloadCount()).toBe(0);

      processGloasAggregatePayloadPresent(2, clockSlot - MAX_UNKNOWN_ROOTS_SLOT_CACHE_SIZE + 1);
      expect(bufferedPayloadCount()).toBe(1);
    });
  });

  describe("how many messages we hold for a single unknown block", () => {
    it("holds only a limited number of execution payload bids for one block", () => {
      for (let i = 0; i < MAX_BID_PER_ROOT + 3; i++) {
        processBid(i);
      }
      // there can be several competing bids for the same block, but we stop holding them after the limit
      expect(bufferedBlockCount()).toBe(MAX_BID_PER_ROOT);
    });

    it("holds a limited number of data column messages for one block", () => {
      for (let i = 0; i < MAX_DATA_COLUMN_PER_ROOT + 3; i++) {
        processDataColumn(i);
      }
      // a block has NUMBER_OF_COLUMNS genuine columns; we allow twice that so malformed front-runners
      // can't push genuine columns out (a missing column would block import), then stop
      expect(bufferedBlockCount()).toBe(MAX_DATA_COLUMN_PER_ROOT);
    });

    it("holds a limited number of execution payloads for one block", () => {
      for (let i = 0; i < MAX_EXECUTION_PAYLOAD_PER_ROOT + 2; i++) {
        processExecutionPayload();
      }
      // a block has exactly one genuine payload; we keep one extra slot so a malformed front-runner
      // doesn't push the genuine payload out, then drop further messages
      expect(bufferedBlockCount()).toBe(MAX_EXECUTION_PAYLOAD_PER_ROOT);
    });
  });

  describe("sync committee gossip that signs an unknown block", () => {
    it("holds a sync committee message and a contribution, and looks the block up once", () => {
      processSyncCommitteeMessage(1);
      processContributionAndProof(1);
      expect(bufferedBlockCount()).toBe(2);
      expect(distinctBlockRoots()).toBe(1);
      expect(unknownBlockRootSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("how many unknown blocks we look up by root, per slot", () => {
    it("stops looking up new blocks once too many are unknown in the same slot", () => {
      for (let i = 1; i <= MAX_SEARCHED_ROOTS_PER_SLOT + 1; i++) {
        processAggregate(i);
      }
      // the lookup limit is higher than the hold limit (so real blocks past the hold limit still recover),
      // but it's still bounded, so a flood can't make us start unlimited lookups
      expect(unknownBlockRootSpy).toHaveBeenCalledTimes(MAX_SEARCHED_ROOTS_PER_SLOT);
    });

    it("does not give an older slot a fresh lookup budget on the next slot", () => {
      const oldSlot = clockSlot - 5;
      for (let i = 1; i <= MAX_SEARCHED_ROOTS_PER_SLOT; i++) {
        processAggregate(i, oldSlot);
      }
      expect(unknownBlockRootSpy).toHaveBeenCalledTimes(MAX_SEARCHED_ROOTS_PER_SLOT);

      // gossip still accepts messages for the slot, so its budget must not start over
      (processor as unknown as {onClockSlot: (slot: number) => void}).onClockSlot(clockSlot + 1);
      for (let i = MAX_SEARCHED_ROOTS_PER_SLOT + 1; i <= 2 * MAX_SEARCHED_ROOTS_PER_SLOT; i++) {
        processAggregate(i, oldSlot);
      }
      expect(unknownBlockRootSpy).toHaveBeenCalledTimes(MAX_SEARCHED_ROOTS_PER_SLOT);
    });

    it("looks up a block only once, no matter how many messages point at it", () => {
      processAggregate(1);
      processAggregate(1); // another message for the same unknown block
      expect(unknownBlockRootSpy).toHaveBeenCalledTimes(1);
      // the repeated message triggers no extra lookup, but is still held
      expect(bufferedBlockCount()).toBe(2);
    });
  });

  describe("messages of a verified block during a flood of unknown roots in its slot", () => {
    const verifiedRootHex = (rootByte: number): string => `0x${rootByte.toString(16).padStart(2, "0").repeat(32)}`;

    it("still looks up the missing payload of an imported block that the PTC votes present", () => {
      for (let i = 1; i <= MAX_SEARCHED_ROOTS_PER_SLOT; i++) {
        processExecutionPayload(i);
      }
      expect(unknownBlockRootSpy).toHaveBeenCalledTimes(MAX_SEARCHED_ROOTS_PER_SLOT);

      // the real envelope was dropped while the flood held the slot's budgets, the PTC vote is the last trigger
      vi.mocked(chain.forkChoice.hasBlockHexUnsafe).mockImplementation((root) => root === verifiedRootHex(0xee));
      processPayloadAttestationMessage(0xee);
      expect(unknownEnvelopeBlockRootSlotSpy).toHaveBeenCalledTimes(1);
      expect(lastEnvelopeSlotSearch()).toMatchObject({slot: clockSlot});
    });

    it("still holds a vote waiting on the payload of an imported block, and expires it with its slot", () => {
      for (let i = 1; i <= MAX_BUFFERED_ROOTS_PER_SLOT; i++) {
        processExecutionPayload(i);
      }
      expect(bufferedBlockCount()).toBe(MAX_BUFFERED_ROOTS_PER_SLOT);

      vi.mocked(chain.forkChoice.hasBlockHexUnsafe).mockImplementation((root) => root === verifiedRootHex(0xdd));
      processGloasAggregatePayloadPresent(0xdd);
      expect(bufferedPayloadCount()).toBe(1);
      // a root peers can choose still hits the budget
      processGloasAggregatePayloadPresent(0xde);
      expect(bufferedPayloadCount()).toBe(1);

      (processor as unknown as {onClockSlot: (slot: number) => void}).onClockSlot(
        clockSlot + MAX_UNKNOWN_ROOTS_SLOT_CACHE_SIZE
      );
      expect(bufferedPayloadCount()).toBe(0);
    });
  });

  describe("which envelope lookups carry the payload slot", () => {
    it("carries the slot, and no peer, when the message slot is the payload's slot", () => {
      // optimistic search: the forwarding peer may not have the payload, so no peer is attached
      processPayloadAttestationMessage();
      expect(unknownEnvelopeBlockRootSpy).not.toHaveBeenCalled();
      expect(unknownEnvelopeBlockRootSlotSpy).toHaveBeenCalledTimes(1);
      expect(lastEnvelopeSlotSearch()).toMatchObject({slot: clockSlot, peer: undefined});

      unknownEnvelopeBlockRootSlotSpy.mockClear();
      processDataColumn(0, 0xcf);
      expect(unknownEnvelopeBlockRootSpy).not.toHaveBeenCalled();
      expect(unknownEnvelopeBlockRootSlotSpy).toHaveBeenCalledTimes(1);
      expect(lastEnvelopeSlotSearch()).toMatchObject({slot: clockSlot, peer: undefined});
    });

    it("carries no slot when the message slot is not necessarily the payload's slot", () => {
      processGloasAggregatePayloadPresent(0xdf);
      expect(unknownEnvelopeBlockRootSlotSpy).not.toHaveBeenCalled();
      expect(unknownEnvelopeBlockRootSpy).toHaveBeenCalledTimes(1);
      expect(lastEnvelopeSearch()).toEqual(expect.not.objectContaining({slot: expect.anything()}));
    });

    it("still emits the payload slot once when a slot-less lookup started the search", () => {
      // aggregate (no slot) first, PTC vote (payload slot) second, both for the same root
      processGloasAggregatePayloadPresent(0xef);
      expect(unknownEnvelopeBlockRootSpy).toHaveBeenCalledTimes(1);

      processPayloadAttestationMessage(0xef);
      expect(unknownEnvelopeBlockRootSlotSpy).toHaveBeenCalledTimes(1);
      expect(lastEnvelopeSlotSearch()).toMatchObject({slot: clockSlot});

      // the payload slot is emitted only once per root
      processPayloadAttestationMessage(0xef);
      expect(unknownEnvelopeBlockRootSlotSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("telemetry of blocks and envelopes", () => {
    let records: TelemetryRecord[];
    let session: TelemetrySession;
    let msgCount: number;

    beforeEach(() => {
      records = [];
      msgCount = 0;
      session = new TelemetrySession(
        {nodeId: "lodestar-1", serviceName: "lodestar-bn"},
        () => ({export: (record) => void records.push(record), close: async () => {}}),
        null,
        testLogger()
      );
      (chain as {clTelemetry: ClTelemetry}).clTelemetry = new ClTelemetry(
        createBeaconConfig(config, Buffer.alloc(32)),
        {
          deploymentRef: "test",
          clientCommit: "test",
          genesisTime: 0,
          slotDurationMs: 12_000,
          getCurrentSlot: () => clockSlot,
        },
        session
      );
      return async () => session.close();
    });

    function deliver(
      topicType: GossipType,
      fork: ForkName,
      data: Uint8Array,
      source = peerIdStr,
      to: NetworkProcessor = processor,
      telemetryReceived?: ClockReading
    ): void {
      (to as unknown as {events: NetworkEventBus}).events.emit(NetworkEvent.pendingGossipsubMessage, {
        topic: {type: topicType, boundary: {fork, epoch: GENESIS_EPOCH}},
        msg: {data, topic: `/eth2/00000000/${topicType}/ssz_snappy`},
        msgId: `0x${(++msgCount).toString(16).padStart(40, "0")}`,
        propagationSource: source,
        clientAgent: "",
        clientVersion: "",
        seenTimestampSec: 0,
        startProcessUnixSec: null,
        telemetryReceived,
      } as unknown as PendingGossipsubMessage);
    }

    function block(slot: number): Uint8Array {
      const signedBlock = ssz.gloas.SignedBeaconBlock.defaultValue();
      signedBlock.message.slot = slot;
      return ssz.gloas.SignedBeaconBlock.serialize(signedBlock);
    }

    function envelope(slot: number, rootByte = 0xdd): Uint8Array {
      const signedEnvelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
      signedEnvelope.message.payload.slotNumber = slot;
      signedEnvelope.message.beaconBlockRoot = Buffer.alloc(32, rootByte);
      return ssz.gloas.SignedExecutionPayloadEnvelope.serialize(signedEnvelope);
    }

    function processed(): RecordData[] {
      return records.filter((record) => record.event_name === ClEvent.objectProcessed).map((record) => record.data);
    }

    it("times the receipt of a block by the clocks of its delivery on the network thread", () => {
      const at = {unixMs: 1_800_000_000_123, hrtimeNs: process.hrtime.bigint()};
      deliver(GossipType.beacon_block, ForkName.gloas, block(clockSlot), peerIdStr, processor, at);
      const received = records.find((record) => record.event_name === ClEvent.objectReceived);
      expect(received?.data.received).toEqual(session.pointOf(at));
    });

    it("measures no block on a topic of a fork before gloas", () => {
      deliver(GossipType.beacon_block, ForkName.fulu, block(clockSlot));
      expect(records.filter((record) => record.event_name !== ClEvent.context)).toEqual([]);
      deliver(GossipType.beacon_block, ForkName.gloas, block(clockSlot));
      expect(records.filter((record) => record.event_name === ClEvent.objectReceived)).toHaveLength(1);
    });

    it("times the receipt of a vote by the clocks of its delivery on the network thread", () => {
      const votes = new VoteTelemetry(
        createBeaconConfig(config, Buffer.alloc(32)),
        "single_attestation",
        {slotsPerEpoch: 32, slotPositions: allVoteSlotPositions(32)},
        {deploymentRef: "test", clientCommit: "test", genesisTime: 0, slotDurationMs: 12_000, getCurrentSlot: () => 0},
        session
      );
      (chain as {attestationTelemetry: VoteTelemetry}).attestationTelemetry = votes;
      const vote = ssz.izar.SingleAttestation.defaultValue();
      vote.data.slot = clockSlot;
      vote.attesterIndex = 42;
      const at = {unixMs: 1_800_000_000_123, hrtimeNs: process.hrtime.bigint()};
      const hashTreeRoot = vi.spyOn(ssz.izar.SingleAttestation, "hashTreeRoot");
      try {
        deliver(
          GossipType.beacon_attestation,
          ForkName.izar,
          ssz.izar.SingleAttestation.serialize(vote),
          peerIdStr,
          processor,
          at
        );
        expect(hashTreeRoot).not.toHaveBeenCalled();
      } finally {
        hashTreeRoot.mockRestore();
      }
      const received = records.find((record) => record.event_name === ClEvent.objectReceived);
      expect(received?.context_id).toBe("cl-attestation-context-1");
      expect(received?.data.received).toEqual(session.pointOf(at));
      expect(received?.data.object).toMatchObject({
        slot: clockSlot,
        attester_index: "42",
        signed_vote_root: {missing: "not_exposed"},
      });
    });

    it("closes the attempt of a message every gate before the queue ends", () => {
      const unreadable = block(0);
      unreadable[100 + 4] = 1;
      deliver(GossipType.beacon_block, ForkName.gloas, unreadable);
      deliver(GossipType.beacon_block, ForkName.gloas, block(clockSlot - 33));
      deliver(GossipType.beacon_block, ForkName.gloas, block(clockSlot + 1));
      const fatal = "16Uiu2HAmFatalPeer" as PeerIdStr;
      (processor as unknown as {onFatalPeer: (peer: PeerIdStr) => void}).onFatalPeer(fatal);
      deliver(GossipType.beacon_block, ForkName.gloas, block(clockSlot), fatal);

      expect(processed().map(({outcome, reason}) => [outcome, reason])).toEqual([
        ["rejected", "invalid"],
        ["ignored", "other"],
        ["ignored", "other"],
        ["ignored", "other"],
      ]);
      const [unreadableData, pastData, futureData, fatalData] = processed();
      for (const data of [unreadableData, pastData, fatalData]) {
        expect(data).toMatchObject({
          submitted: {missing: "not_reached"},
          admission: {outcome: "not_reached"},
          validation_started: {missing: "not_reached"},
        });
      }
      // The gossip rule of a future block is an acceptance rule, checked before the queue on the slot of its bytes
      expect(futureData).toMatchObject({
        submitted: {missing: "not_applicable"},
        admission: {outcome: "not_applicable"},
        decode_started: {missing: "not_reached"},
      });
      const started = BigInt((futureData.validation_started as {mono_ns: string}).mono_ns);
      const finished = BigInt((futureData.validation_finished as {mono_ns: string}).mono_ns);
      expect(started <= finished).toBe(true);
      expect(finished <= BigInt((futureData.closed as {at: {mono_ns: string}}).at.mono_ns)).toBe(true);
    });

    it("closes an envelope of a future slot at its gate, with no validation of it", () => {
      deliver(GossipType.execution_payload, ForkName.gloas, envelope(clockSlot + 1));
      expect(processed()).toMatchObject([
        {outcome: "ignored", reason: "other", validation_started: {missing: "not_reached"}},
      ]);
    });

    it("closes an envelope held for its unknown block as deferred, and one the hold refuses as dropped", () => {
      for (let i = 0; i <= MAX_EXECUTION_PAYLOAD_PER_ROOT; i++) {
        deliver(GossipType.execution_payload, ForkName.gloas, envelope(clockSlot));
      }
      deliver(GossipType.execution_payload, ForkName.gloas, envelope(clockSlot - MAX_UNKNOWN_ROOTS_SLOT_CACHE_SIZE));

      expect(processed().map(({outcome, reason}) => [outcome, reason])).toEqual([
        ...Array.from({length: MAX_EXECUTION_PAYLOAD_PER_ROOT}, () => ["deferred", "other"]),
        ["dropped", "queue_full"],
        ["dropped", "other"],
      ]);
    });

    it("takes up a held envelope as a fresh attempt on its receipt once its block is imported", async () => {
      deliver(GossipType.execution_payload, ForkName.gloas, envelope(clockSlot));
      emitter.emit(routes.events.EventType.block, {
        block: `0x${"dd".repeat(32)}`,
        executionOptimistic: false,
        slot: clockSlot,
      });
      // The released attempt has no handler here to settle it
      await session.close();

      const [received] = records.filter((record) => record.event_name === ClEvent.objectReceived);
      const [deferred, released] = processed();
      expect(deferred).toMatchObject({outcome: "deferred", receipt: received.data.receipt});
      expect(released).toMatchObject({receipt: received.data.receipt, closed: {cause: "interrupted"}});
      expect(released.attempt).not.toEqual(deferred.attempt);
      expect(released.submitted).toHaveProperty("mono_ns");
    });

    describe("while blocks wait in their queue", () => {
      const BLOCK_QUEUE_LENGTH = 1024;
      let queued: NetworkProcessor;

      beforeEach(() => {
        // One block in work at a time keeps the others in the queue
        queued = new NetworkProcessor({...modules, events: new NetworkEventBus()}, {maxGossipTopicConcurrency: 0});
        return async () => queued.stop();
      });

      function fillQueue(): void {
        // The first is taken into work, the queue holds the rest
        for (let i = 0; i <= BLOCK_QUEUE_LENGTH; i++) {
          deliver(GossipType.beacon_block, ForkName.gloas, block(clockSlot), peerIdStr, queued);
        }
        expect(queued.dumpGossipQueue(GossipType.beacon_block)).toHaveLength(BLOCK_QUEUE_LENGTH);
      }

      it("records the refusal of a block the full queue drops as it is added", () => {
        fillQueue();
        expect(processed()).toHaveLength(0);
        deliver(GossipType.beacon_block, ForkName.gloas, block(clockSlot), peerIdStr, queued);

        const [refused] = processed();
        expect(processed()).toHaveLength(1);
        expect(refused).toMatchObject({
          outcome: "not_reached",
          reason: "none",
          admission: {outcome: "rejected", reason: "queue_full"},
          validation_started: {missing: "not_reached"},
          closed: {cause: "resolved"},
        });
        const admission = refused.admission as {at: {mono_ns: string}};
        expect(BigInt(admission.at.mono_ns) >= BigInt((refused.submitted as {mono_ns: string}).mono_ns)).toBe(true);
        // The queue dropped this very message, not one it held
        const {gossip_id} = refused.message as {gossip_id: string};
        expect(queued.dumpGossipQueue(GossipType.beacon_block).map((message) => message.msgId)).not.toContain(
          gossip_id
        );
      });

      it("closes the blocks dropAllJobs discards as dropped", () => {
        fillQueue();
        queued.dropAllJobs();

        expect(processed()).toHaveLength(BLOCK_QUEUE_LENGTH);
        for (const data of processed()) {
          expect(data).toMatchObject({outcome: "dropped", reason: "other", admission: {outcome: "accepted"}});
        }
      });

      it("closes the blocks the stop of the processor discards as cancelled", async () => {
        fillQueue();
        await queued.stop();

        expect(processed()).toHaveLength(BLOCK_QUEUE_LENGTH);
        for (const data of processed()) {
          expect(data).toMatchObject({
            outcome: "cancelled",
            reason: "cancelled",
            admission: {outcome: "accepted"},
            validation_started: {missing: "not_reached"},
          });
        }
        expect(records.filter((record) => record.event_name === ClEvent.objectProcessed).map(getErrorType)).toEqual(
          Array.from({length: BLOCK_QUEUE_LENGTH}, () => null)
        );
      });

      it("closes a block dropped on dequeue from a sender found fatal while it waited as dropped", async () => {
        const fatal = "16Uiu2HAmFatalPeer" as PeerIdStr;
        deliver(GossipType.beacon_block, ForkName.gloas, block(clockSlot), peerIdStr, queued);
        deliver(GossipType.beacon_block, ForkName.gloas, block(clockSlot), fatal, queued);
        // The block in work settles, the next arrival then takes the waiting one from the queue
        await new Promise((resolve) => setTimeout(resolve, 0));
        (queued as unknown as {onFatalPeer: (peer: PeerIdStr) => void}).onFatalPeer(fatal);
        deliver(GossipType.beacon_block, ForkName.gloas, block(clockSlot), peerIdStr, queued);

        expect(processed()).toMatchObject([
          {
            outcome: "dropped",
            reason: "other",
            admission: {outcome: "accepted"},
            decode_started: {missing: "not_reached"},
          },
        ]);
      });
    });
  });

  describe("messages whose slot does not fit in 32 bits", () => {
    let validationResultSpy: Mock<(data: unknown) => void>;

    beforeEach(() => {
      validationResultSpy = vi.fn();
      (processor as unknown as {events: NetworkEventBus}).events.on(
        NetworkEvent.gossipMessageValidationResult,
        (data) => validationResultSpy(data)
      );
    });

    it("rejects a block before any processing", () => {
      const data = ssz.phase0.SignedBeaconBlock.serialize(ssz.phase0.SignedBeaconBlock.defaultValue());
      // slot is at byte 100 (4-byte message offset + 96-byte signature), set one of its high 4 bytes
      data[100 + 4] = 1;
      emit(GossipType.beacon_block, ForkName.phase0, data);
      expect(validationResultSpy).toHaveBeenCalledWith(
        expect.objectContaining({propagationSource: peerIdStr, acceptance: TopicValidatorResult.Reject})
      );
      expect(reportPeerSpy).toHaveBeenCalledWith(peerIdStr, PeerAction.LowToleranceError, GossipErrorCode.INVALID_SLOT);
    });

    it("rejects an aggregate without looking up its unknown block", () => {
      const signedAggregateAndProof = ssz.phase0.SignedAggregateAndProof.defaultValue();
      signedAggregateAndProof.message.aggregate.data.slot = 2 ** 32;
      signedAggregateAndProof.message.aggregate.data.beaconBlockRoot = Buffer.alloc(32, 0xab);
      emit(
        GossipType.beacon_aggregate_and_proof,
        ForkName.phase0,
        ssz.phase0.SignedAggregateAndProof.serialize(signedAggregateAndProof)
      );
      expect(validationResultSpy).toHaveBeenCalledWith(
        expect.objectContaining({acceptance: TopicValidatorResult.Reject})
      );
      expect(unknownBlockRootSpy).not.toHaveBeenCalled();
      expect(bufferedBlockCount()).toBe(0);
    });
  });

  describe("expiring old unknown blocks", () => {
    type Entry = {blockPeerIds?: Set<string>; envelopePeerIds?: Set<string>};
    type Internals = {
      searchedRootsBySlot: MapDef<number, MapDef<string, Entry>>;
      bufferedRootsBySlot: MapDef<number, Set<string>>;
      awaitingMessagesByBlockRoot: MapDef<string, MapDef<GossipType, Set<PendingGossipsubMessage>>>;
      awaitingMessagesByPayloadBlockRoot: MapDef<string, MapDef<GossipType, Set<PendingGossipsubMessage>>>;
      awaitingBlockMessageCount: number;
      awaitingPayloadMessageCount: number;
      onClockSlot: (slot: number) => void;
    };

    it("expiring a block wait for one block does not drop a newer payload wait for the same block", () => {
      // a block may be waited on at one slot and, later (after the block arrives), its payload waited on from a
      // newer slot. Expiring the old slot must not also drop the newer payload wait just because they share the block
      const p = processor as unknown as Internals;
      const root = `0x${"ab".repeat(32)}`;
      const oldSlot = clockSlot - 4; // expires this tick (<= clockSlot - MAX_UNKNOWN_ROOTS_SLOT_CACHE_SIZE)
      const newSlot = clockSlot; //     must survive
      const message = (msgSlot: number): PendingGossipsubMessage =>
        ({
          topic: {type: GossipType.beacon_aggregate_and_proof},
          seenTimestampSec: 0,
          msgSlot,
        }) as unknown as PendingGossipsubMessage;

      // old slot: a message waiting for the block
      p.bufferedRootsBySlot.getOrDefault(oldSlot).add(root);
      p.awaitingMessagesByBlockRoot
        .getOrDefault(root)
        .getOrDefault(GossipType.beacon_aggregate_and_proof)
        .add(message(oldSlot));
      p.awaitingBlockMessageCount++;

      // newer slot: a message waiting for the payload of the SAME block
      p.bufferedRootsBySlot.getOrDefault(newSlot).add(root);
      p.awaitingMessagesByPayloadBlockRoot
        .getOrDefault(root)
        .getOrDefault(GossipType.beacon_aggregate_and_proof)
        .add(message(newSlot));
      p.awaitingPayloadMessageCount++;

      p.onClockSlot(clockSlot);

      // the old block wait is expired
      expect(p.awaitingMessagesByBlockRoot.has(root)).toBe(false);
      expect(p.awaitingBlockMessageCount).toBe(0);
      // the newer payload wait survives - it belongs to a slot that hasn't expired
      expect(p.awaitingMessagesByPayloadBlockRoot.has(root)).toBe(true);
      expect(p.awaitingPayloadMessageCount).toBe(1);
    });

    it("expires only the old messages of a payload wait held across two slots", () => {
      const p = processor as unknown as Internals;
      const root = `0x${"cd".repeat(32)}`;
      const oldSlot = clockSlot - 4;
      const newSlot = clockSlot;
      for (const msgSlot of [oldSlot, newSlot]) {
        p.bufferedRootsBySlot.getOrDefault(msgSlot).add(root);
        p.awaitingMessagesByPayloadBlockRoot
          .getOrDefault(root)
          .getOrDefault(GossipType.beacon_aggregate_and_proof)
          .add({
            topic: {type: GossipType.beacon_aggregate_and_proof},
            seenTimestampSec: 0,
            msgSlot,
          } as unknown as PendingGossipsubMessage);
        p.awaitingPayloadMessageCount++;
      }

      p.onClockSlot(clockSlot);

      expect(p.awaitingPayloadMessageCount).toBe(1);
      expect(p.awaitingMessagesByPayloadBlockRoot.get(root)?.get(GossipType.beacon_aggregate_and_proof)?.size).toBe(1);
    });

    it("expires a held message even when its block was never looked up", () => {
      // the per-slot lookup budget is larger than the hold budget, so lookups can run out while holds remain.
      // A message held without a lookup must still expire with its slot
      const p = processor as unknown as Internals;
      for (let i = 0; i < MAX_SEARCHED_ROOTS_PER_SLOT; i++) {
        p.searchedRootsBySlot.getOrDefault(clockSlot).getOrDefault(`0x${i}`).blockPeerIds = new Set();
      }

      processExecutionPayload(0xdd);
      expect(unknownBlockRootSpy).not.toHaveBeenCalled();
      expect(bufferedBlockCount()).toBe(1);

      p.onClockSlot(clockSlot + 3);
      expect(bufferedBlockCount()).toBe(0);
    });
  });

  describe("tryReserveBufferedRoot", () => {
    function reserve(slot: number, root: string): boolean {
      return (
        processor as unknown as {tryReserveBufferedRoot: (slot: number, root: string) => boolean}
      ).tryReserveBufferedRoot(slot, root);
    }

    it("reserves up to MAX_BUFFERED_ROOTS_PER_SLOT distinct roots per slot, then refuses new ones", () => {
      for (let i = 0; i < MAX_BUFFERED_ROOTS_PER_SLOT; i++) {
        expect(reserve(clockSlot, `0x0${i}`)).toBe(true);
      }
      // budget full -> a new root is refused
      expect(reserve(clockSlot, "0xnew")).toBe(false);
    });

    it("is idempotent: an already-reserved root stays allowed and never consumes a second slot", () => {
      for (let i = 0; i < MAX_BUFFERED_ROOTS_PER_SLOT; i++) {
        expect(reserve(clockSlot, `0x0${i}`)).toBe(true);
      }
      // re-reserving existing roots any number of times is still allowed and doesn't overflow the budget
      expect(reserve(clockSlot, "0x00")).toBe(true);
      expect(reserve(clockSlot, "0x00")).toBe(true);
      // ...and a genuinely new root is still refused (the repeats didn't free or take extra slots)
      expect(reserve(clockSlot, "0xnew")).toBe(false);
    });

    it("budgets each slot independently", () => {
      for (let i = 0; i < MAX_BUFFERED_ROOTS_PER_SLOT; i++) {
        expect(reserve(clockSlot, `0x0${i}`)).toBe(true);
      }
      expect(reserve(clockSlot, "0xover")).toBe(false);
      // a different slot has its own budget
      expect(reserve(clockSlot + 1, "0xover")).toBe(true);
    });
  });
});
