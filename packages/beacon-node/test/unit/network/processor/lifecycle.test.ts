import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {createBeaconConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {ForkName} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {defer, toRootHex} from "@lodestar/utils";
import {IBeaconChain} from "../../../../src/chain/interface.js";
import {INetworkCore} from "../../../../src/network/core/index.js";
import {NetworkEvent, NetworkEventBus, NetworkEventData} from "../../../../src/network/events.js";
import {
  BatchGossipHandlerFn,
  GossipHandlerFn,
  GossipHandlers,
  GossipTopic,
  GossipType,
} from "../../../../src/network/gossip/interface.js";
import {PeerAction} from "../../../../src/network/peers/index.js";
import {AggregatorTracker} from "../../../../src/network/processor/aggregatorTracker.js";
import {NetworkProcessor} from "../../../../src/network/processor/index.js";
import {ClockEvent} from "../../../../src/util/clock.js";
import {PeerIdStr} from "../../../../src/util/peerId.js";
import {ClockStopped} from "../../../mocks/clock.js";
import {getMockedLogger} from "../../../mocks/loggerMock.js";
import {getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";
import {getMockedBeaconDb} from "../../../mocks/mockedBeaconDb.js";

const root = new Uint8Array(32).fill(1);
const rootHex = toRootHex(root);
const source = "16Uiu2HAmGossipLifecyclePeer" as PeerIdStr;
type Result = NetworkEventData[NetworkEvent.gossipMessageValidationResult];
type IncomingMessage = NetworkEventData[NetworkEvent.pendingGossipsubMessage];

function message(
  id: number,
  topic: GossipTopic = {type: GossipType.voluntary_exit, boundary: {fork: ForkName.phase0, epoch: 0}},
  data: Uint8Array = new Uint8Array()
): IncomingMessage {
  return {
    topic,
    msg: {type: "unsigned", topic: topic.type, data},
    msgId: String(id),
    propagationSource: source,
    clientAgent: "test",
    clientVersion: "test",
    seenTimestampSec: 0,
    startProcessUnixSec: null,
  };
}

function attestation(id: number, payload = false, slot = 64): IncomingMessage {
  const att = ssz.electra.SingleAttestation.defaultValue();
  att.data.slot = slot;
  att.data.beaconBlockRoot = root;
  att.data.index = payload ? 1 : 0;
  return message(
    id,
    {type: GossipType.beacon_attestation, subnet: 0, boundary: {fork: ForkName.gloas, epoch: 0}},
    ssz.electra.SingleAttestation.serialize(att)
  );
}

function fixture() {
  const clock = new ClockStopped(64);
  const events = new NetworkEventBus();
  const logger = getMockedLogger();
  const baseChain = getMockedBeaconChain();
  const blsThreadPoolCanAcceptWork = vi.fn(() => true);
  const hasBlockHexUnsafe = vi.fn(() => true);
  const hasPayloadHexUnsafe = vi.fn(() => true);
  const chain: IBeaconChain = {
    ...baseChain,
    clock,
    blsThreadPoolCanAcceptWork,
    regenCanAcceptWork: () => true,
    seenBlock: () => false,
    seenPayloadEnvelope: () => false,
    forkChoice: {...baseChain.forkChoice, hasBlockHexUnsafe, hasPayloadHexUnsafe},
  };
  const single = vi.fn<GossipHandlerFn>(async () => {});
  const batch = vi.fn<BatchGossipHandlerFn>(async (items) => items.map(() => null));
  const handlers: GossipHandlers = {
    beacon_block: single,
    data_column_sidecar: single,
    beacon_aggregate_and_proof: single,
    beacon_attestation: batch,
    voluntary_exit: single,
    proposer_slashing: single,
    attester_slashing: single,
    sync_committee_contribution_and_proof: single,
    sync_committee: single,
    light_client_finality_update: single,
    light_client_optimistic_update: single,
    bls_to_execution_change: single,
    execution_payload: single,
    payload_attestation_message: single,
    execution_payload_bid: single,
    proposer_preferences: single,
  };
  const results: Result[] = [];
  events.on(NetworkEvent.gossipMessageValidationResult, (result) => results.push(result));
  const core = {reportPeer: vi.fn()};
  const processor = new NetworkProcessor(
    {
      chain,
      db: getMockedBeaconDb(),
      config: createBeaconConfig(defaultConfig, new Uint8Array(32)),
      aggregatorTracker: new AggregatorTracker(),
      core: core as unknown as INetworkCore,
      events,
      logger,
      metrics: null,
      gossipHandlers: handlers,
    },
    {}
  );
  return {
    processor,
    clock,
    events,
    chain,
    logger,
    single,
    batch,
    results,
    core,
    blsThreadPoolCanAcceptWork,
    hasBlockHexUnsafe,
    hasPayloadHexUnsafe,
    dispatch: (msg: IncomingMessage) => events.emit(NetworkEvent.pendingGossipsubMessage, msg),
  };
}

describe("NetworkProcessor lifecycle", () => {
  const processors: NetworkProcessor[] = [];
  function setup() {
    const f = fixture();
    processors.push(f.processor);
    return f;
  }

  beforeEach(() => vi.useFakeTimers({now: 0}));
  afterEach(async () => {
    for (const processor of processors) await processor.stop();
    processors.length = 0;
    await vi.runAllTimersAsync();
    vi.useRealTimers();
  });

  it("stop removes the clock listener once and takes no later ingress", async () => {
    const f = setup();
    expect(f.clock.listenerCount(ClockEvent.slot)).toBe(1);
    await f.processor.stop();
    await f.processor.stop();
    expect(f.clock.listenerCount(ClockEvent.slot)).toBe(0);
    f.dispatch(message(1));
    await vi.runAllTimersAsync();
    expect(f.processor.dumpGossipQueue(GossipType.voluntary_exit)).toEqual([]);
    expect(f.single).not.toHaveBeenCalled();
    expect(f.results).toEqual([]);
  });

  it("attaches the delivery's reporter after worker transfer and retains it through deferred work", async () => {
    const f = setup();
    const held = defer<void>();
    f.single.mockImplementation(async ({reportPeer}) => {
      await held.promise;
      reportPeer(PeerAction.LowToleranceError, "BadGossipBlock");
    });
    const incoming = message(1);
    const transferred = structuredClone(incoming);
    f.dispatch(transferred);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.single).toHaveBeenCalledOnce();
    expect(structuredClone(transferred)).toEqual(incoming);
    transferred.propagationSource = "replacement";
    held.resolve();
    await vi.runAllTimersAsync();
    expect(f.core.reportPeer).toHaveBeenCalledExactlyOnceWith(source, PeerAction.LowToleranceError, "BadGossipBlock");
    expect(f.results[0].propagationSource).toBe(source);
  });

  it.each(["stop", "dropAllJobs"] as const)(
    "%s clears awaiting and queued work without resurrection",
    async (action) => {
      const f = setup();
      f.blsThreadPoolCanAcceptWork.mockReturnValue(false);
      f.hasBlockHexUnsafe.mockReturnValue(false);
      f.dispatch(message(1));
      f.dispatch(attestation(2));
      f.hasBlockHexUnsafe.mockReturnValue(true);
      f.hasPayloadHexUnsafe.mockReturnValue(false);
      f.dispatch(attestation(3, true));
      expect(f.processor.dumpGossipQueue(GossipType.voluntary_exit)).toHaveLength(1);
      await f.processor[action]();
      await f.processor[action]();
      f.blsThreadPoolCanAcceptWork.mockReturnValue(true);
      f.chain.emitter.emit(routes.events.EventType.block, {block: rootHex, executionOptimistic: false, slot: 64});
      f.chain.emitter.emit(routes.events.EventType.executionPayload, {
        blockRoot: rootHex,
        slot: 64,
        builderIndex: 0,
        blockHash: rootHex,
        executionOptimistic: false,
      });
      await vi.runAllTimersAsync();
      expect(f.processor.dumpGossipQueue(GossipType.voluntary_exit)).toHaveLength(0);
      expect(f.processor.dumpGossipQueue(GossipType.beacon_attestation)).toHaveLength(0);
      expect(f.single).not.toHaveBeenCalled();
      expect(f.batch).not.toHaveBeenCalled();
    }
  );

  it.each(["stop", "dropAllJobs"] as const)("%s drops a reprocessing batch across its yield", async (action) => {
    const f = setup();
    f.hasBlockHexUnsafe.mockReturnValue(false);
    f.blsThreadPoolCanAcceptWork.mockReturnValue(false);
    for (let id = 0; id <= 1024; id++) f.dispatch(attestation(id));
    f.chain.emitter.emit(routes.events.EventType.block, {block: rootHex, executionOptimistic: false, slot: 64});
    // The first 1024 moved to the queue before the batch yields
    expect(f.processor.dumpGossipQueue(GossipType.beacon_attestation)).toHaveLength(1024);
    await f.processor[action]();
    await vi.advanceTimersByTimeAsync(51);
    expect(f.processor.dumpGossipQueue(GossipType.beacon_attestation)).toHaveLength(0);
    if (action === "dropAllJobs") {
      f.hasBlockHexUnsafe.mockReturnValue(true);
      f.dispatch(attestation(1025));
      expect(f.processor.dumpGossipQueue(GossipType.beacon_attestation)).toHaveLength(1);
    }
  });

  it("validates a few attestations after the minimum wait without another message", async () => {
    const f = setup();
    for (let id = 1; id <= 3; id++) f.dispatch(attestation(id));
    await vi.advanceTimersByTimeAsync(50);
    expect(f.batch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.batch.mock.calls.map(([items]) => items.length)).toEqual([3]);
    // nothing is left to wait for
    expect(vi.getTimerCount()).toBe(0);

    f.dispatch(attestation(4));
    await vi.advanceTimersByTimeAsync(51);
    expect(f.batch.mock.calls.map(([items]) => items.length)).toEqual([3, 1]);
  });

  it("does not split an attestation batch while messages keep coming in", async () => {
    const f = setup();
    f.dispatch(attestation(1));
    await vi.advanceTimersByTimeAsync(30);
    f.dispatch(attestation(2));
    await vi.advanceTimersByTimeAsync(30);
    expect(f.batch).not.toHaveBeenCalled();
    f.dispatch(attestation(3));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.batch.mock.calls.map(([items]) => items.length)).toEqual([3]);
  });

  it("checks once per minimum wait while bls is busy", async () => {
    const f = setup();
    f.blsThreadPoolCanAcceptWork.mockReturnValue(false);
    f.dispatch(attestation(1));
    f.blsThreadPoolCanAcceptWork.mockClear();
    await vi.advanceTimersByTimeAsync(510);
    expect(f.blsThreadPoolCanAcceptWork).toHaveBeenCalledTimes(10);
    expect(f.batch).not.toHaveBeenCalled();
    f.blsThreadPoolCanAcceptWork.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(51);
    expect(f.batch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["stop", "dropAllJobs"] as const)("%s clears the attestation queue timer", async (action) => {
    const f = setup();
    f.dispatch(attestation(1));
    expect(vi.getTimerCount()).toBe(1);
    await f.processor[action]();
    expect(vi.getTimerCount()).toBe(0);
  });
});
