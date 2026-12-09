import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {createBeaconConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {gossipQueues} from "@lodestar/native/gossip-queues";
import {ForkName} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {BlockInputSource} from "../../../../src/chain/blocks/blockInput/types.js";
import {ChainEvent} from "../../../../src/chain/emitter.js";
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
import {stringifyGossipTopic} from "../../../../src/network/gossip/topic.js";
import {AggregatorTracker} from "../../../../src/network/processor/aggregatorTracker.js";
import {NetworkProcessor} from "../../../../src/network/processor/index.js";
import {NativeGossipProcessor} from "../../../../src/network/processor/native.js";
import {offerGossip} from "../../../../src/network/processor/nativeIngress.js";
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

function fixture(native = false, nativeAttestationValidator: IBeaconChain["nativeAttestationValidator"] = null) {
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
    nativeAttestationValidator,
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
  const config = createBeaconConfig(defaultConfig, new Uint8Array(32));
  const modules = {
    chain,
    db: getMockedBeaconDb(),
    config,
    aggregatorTracker: new AggregatorTracker(),
    core: core as unknown as INetworkCore,
    events,
    logger,
    metrics: null,
    gossipHandlers: handlers,
  };
  const id = native ? gossipQueues.create(1024, 64) : undefined;
  const processor = id === undefined ? new NetworkProcessor(modules, {}) : new NativeGossipProcessor(id, modules, {});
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
    dispatch: (msg: IncomingMessage) => {
      if (id === undefined) events.emit(NetworkEvent.pendingGossipsubMessage, msg);
      else {
        msg.msg.topic = stringifyGossipTopic(config, msg.topic);
        if (offerGossip(id, clock, msg)) events.emit(NetworkEvent.gossipQueueReady, null);
      }
    },
  };
}

it("supports exactly the beacon node gossip topics in the native queue", () => {
  const id = gossipQueues.create(0, 1);
  try {
    expect(new Set(Object.keys(gossipQueues.stats(id).topics))).toEqual(new Set(Object.values(GossipType)));
  } finally {
    gossipQueues.close(id);
  }
});

describe("NetworkProcessor lifecycle", () => {
  const processors: (NetworkProcessor | NativeGossipProcessor)[] = [];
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
});

it("resumes native validation on capacity and preserves the libp2p verdict receipt", async () => {
  const f = fixture(true);
  try {
    f.blsThreadPoolCanAcceptWork.mockReturnValue(false);
    f.dispatch(message(17));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.single).not.toHaveBeenCalled();
    expect(f.processor.dumpGossipQueue(GossipType.voluntary_exit)).toHaveLength(1);
    f.blsThreadPoolCanAcceptWork.mockReturnValue(true);
    f.chain.emitter.emit(ChainEvent.validationCapacity);
    await vi.waitFor(() => expect(f.results).toEqual([{msgId: "17", propagationSource: source, acceptance: "accept"}]));
    expect(f.single).toHaveBeenCalledTimes(1);
  } finally {
    await f.processor.stop();
  }
});

it.each(["checks", "drain"] as const)("recovers from a failed native %s without spinning on wakes", async (method) => {
  vi.useFakeTimers();
  const f = fixture(true);
  const fail = (): never => {
    throw Error("OutOfMemory");
  };
  const call = vi.spyOn(gossipQueues, method).mockImplementationOnce(fail).mockImplementationOnce(fail);
  try {
    f.dispatch(message(21));
    await vi.advanceTimersByTimeAsync(0);
    expect(call).toHaveBeenCalledTimes(1);
    f.events.emit(NetworkEvent.gossipQueueReady, null);
    await vi.advanceTimersByTimeAsync(249);
    expect(call).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(251);
    expect(f.logger.error).toHaveBeenCalledTimes(1);
    expect(f.results).toEqual([{msgId: "21", propagationSource: source, acceptance: "accept"}]);
  } finally {
    call.mockRestore();
    await f.processor.stop();
    vi.useRealTimers();
  }
});

it("stops the native processor when its queue has closed", async () => {
  const checks = gossipQueues.checks;
  const call = vi.spyOn(gossipQueues, "checks").mockImplementationOnce((id, slot) => {
    gossipQueues.close(id);
    return checks(id, slot);
  });
  const f = fixture(true);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.clock.listenerCount(ClockEvent.slot)).toBe(0);
    expect(call).toHaveBeenCalledTimes(1);
  } finally {
    call.mockRestore();
    await f.processor.stop();
  }
});

it("retains attestations for an unknown block and validates the group on import", async () => {
  const f = fixture(true);
  try {
    const att = ssz.phase0.Attestation.defaultValue();
    att.data.slot = f.clock.currentSlot;
    att.data.beaconBlockRoot = root;
    const bytes = ssz.phase0.Attestation.serialize(att);
    const topic: GossipTopic = {
      type: GossipType.beacon_attestation,
      subnet: 0,
      boundary: {fork: ForkName.phase0, epoch: 0},
    };
    f.hasBlockHexUnsafe.mockReturnValue(false);
    f.dispatch(message(18, topic, bytes));
    f.dispatch(message(19, topic, bytes));
    await vi.waitFor(() => expect(f.hasBlockHexUnsafe).toHaveBeenCalledWith(rootHex));
    expect(f.batch).not.toHaveBeenCalled();
    f.hasBlockHexUnsafe.mockReturnValue(true);
    f.chain.emitter.emit(routes.events.EventType.block, {block: rootHex, executionOptimistic: false, slot: 64});
    await vi.waitFor(() => expect(f.results).toHaveLength(2));
    expect(f.batch).toHaveBeenCalledTimes(1);
    expect(f.results.map((result) => result.msgId).sort()).toEqual(["18", "19"]);
    for (const result of f.results) expect(result.acceptance, result.msgId).toBe("accept");
  } finally {
    await f.processor.stop();
  }
});

it.each([
  ["resubmits once the host supplied", "resolve"],
  ["resubmits once the host failed to supply", "reject"],
  ["does not resubmit after stop", "stop"],
] as const)("%s the shuffling a native batch missed", async (_, outcome) => {
  let onComplete = (): void => {};
  const configure = vi.spyOn(gossipQueues, "configureNativeValidation").mockImplementation((_id, _workers, cb) => {
    onComplete = cb;
  });
  const blockRoot = new Uint8Array(32).fill(7);
  const poll = vi
    .spyOn(gossipQueues, "pollCompleted")
    .mockReturnValue({batches: [], misses: [{poolSlot: 3, epoch: 2, blockRoot}]});
  const resubmit = vi.spyOn(gossipQueues, "resubmitNative").mockImplementation(() => {});
  let supply = (): void => {};
  const supplyShuffling = vi.fn(async () => {
    if (outcome === "reject") throw Error("regen");
    if (outcome === "stop") await new Promise<void>((resolve) => (supply = resolve));
  });
  const window = () => ({latestSlot: 64, earliestEpoch: 0});
  const validator = {mode: "on", supplyShuffling, window} as unknown as IBeaconChain["nativeAttestationValidator"];
  const f = fixture(true, validator);
  try {
    onComplete();
    expect(supplyShuffling).toHaveBeenCalledWith(2, blockRoot);
    if (outcome === "stop") {
      await f.processor.stop();
      supply();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(resubmit).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(resubmit).toHaveBeenCalledWith(expect.any(Number), 3));
    }
    expect(f.logger.error).not.toHaveBeenCalled();
  } finally {
    configure.mockRestore();
    poll.mockRestore();
    resubmit.mockRestore();
    await f.processor.stop();
  }
});

it("searches what native dependency checks report instead of checking in TypeScript", async () => {
  const configure = vi.spyOn(gossipQueues, "configureNativeValidation").mockImplementation(() => {});
  const searches = [
    {kind: GossipType.beacon_attestation, slot: 64, root, peerId: source, block: true, payload: true},
    {kind: GossipType.data_column_sidecar, slot: 64, root, peerId: source, block: false, payload: true},
    {kind: GossipType.beacon_attestation, slot: 0, root, peerId: source, block: true, payload: false},
  ];
  const checkNative = vi.spyOn(gossipQueues, "checkNative").mockReturnValueOnce(searches).mockReturnValue([]);
  const checks = vi.spyOn(gossipQueues, "checks");
  const window = () => ({latestSlot: 64, earliestEpoch: 0});
  const validator = {mode: "on", window} as unknown as IBeaconChain["nativeAttestationValidator"];
  const f = fixture(true, validator);
  const processor = f.processor as NativeGossipProcessor;
  const searchBlock = vi.spyOn(processor, "searchUnknownBlock");
  const searchEnvelope = vi.spyOn(processor, "searchUnknownEnvelope");
  try {
    await vi.waitFor(() => expect(checkNative).toHaveBeenCalled());
    const slotRoot = {slot: 64, root: rootHex};
    const network = BlockInputSource.network_processor;
    // The third names a slot too old to search.
    expect(searchBlock.mock.calls).toEqual([[slotRoot, network, source]]);
    expect(searchEnvelope.mock.calls).toEqual([
      [slotRoot, network, source],
      [slotRoot, network, undefined, true],
    ]);
    expect(checks).not.toHaveBeenCalled();
    expect(f.logger.error).not.toHaveBeenCalled();
  } finally {
    configure.mockRestore();
    checkNative.mockRestore();
    checks.mockRestore();
    await f.processor.stop();
  }
});

it("returns Reject for an unreadable block slot without calling the handler", async () => {
  const f = fixture(true);
  try {
    f.dispatch(message(20, {type: GossipType.beacon_block, boundary: {fork: ForkName.phase0, epoch: 0}}));
    await vi.waitFor(() => expect(f.results).toEqual([{msgId: "20", propagationSource: source, acceptance: "reject"}]));
    expect(f.single).not.toHaveBeenCalled();
    expect(f.core.reportPeer).toHaveBeenCalledTimes(1);
  } finally {
    await f.processor.stop();
  }
});
