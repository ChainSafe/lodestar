import {generateKeyPair} from "@libp2p/crypto/keys";
import {TopicValidatorResult} from "@libp2p/gossipsub";
import {peerIdFromPublicKey} from "@libp2p/peer-id";
import {describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {createBeaconConfig} from "@lodestar/config";
import {ProtoBlock} from "@lodestar/fork-choice";
import type {DependencyCheck} from "@lodestar/native/network";
import {ForkName} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {defer, toRootHex} from "@lodestar/utils";
import {BlockInputPreData} from "../../../../src/chain/blocks/blockInput/blockInput.js";
import {BlockInputSource} from "../../../../src/chain/blocks/blockInput/types.js";
import {ChainEvent} from "../../../../src/chain/emitter.js";
import {AttestationError, AttestationErrorCode, GossipAction} from "../../../../src/chain/errors/index.js";
import {SeenBlockProposers} from "../../../../src/chain/seenCache/seenBlockProposers.js";
import {ZERO_HASH, ZERO_HASH_HEX} from "../../../../src/constants/index.js";
import {Metrics} from "../../../../src/metrics/index.js";
import {INetworkCore} from "../../../../src/network/core/index.js";
import {NativeGossipExecutor} from "../../../../src/network/core/native/executor.js";
import {NetworkEvent, NetworkEventBus} from "../../../../src/network/events.js";
import {
  BatchGossipHandlerFn,
  GossipHandlerFn,
  GossipHandlers,
  GossipType,
} from "../../../../src/network/gossip/interface.js";
import {INetwork} from "../../../../src/network/interface.js";
import {AggregatorTracker} from "../../../../src/network/processor/aggregatorTracker.js";
import {PendingGossipsubMessage} from "../../../../src/network/processor/types.js";
import {defaultSyncOptions} from "../../../../src/sync/options.js";
import {BlockInputSync} from "../../../../src/sync/unknownBlock.js";
import {ClockEvent} from "../../../../src/util/clock.js";
import {ClockStopped} from "../../../mocks/clock.js";
import {getMockedLogger} from "../../../mocks/loggerMock.js";
import {getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";
import {getMockedBeaconDb} from "../../../mocks/mockedBeaconDb.js";
import {getRandPeerIdStr} from "../../../utils/peer.js";
import {createMetricsTest} from "../../metrics/utils.js";

/** An executor over a mocked chain; `stubbed` replaces the gossip handlers with stubs. */
function fixture(metrics: Metrics | null = null, stubbed = true) {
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
    inclusion_list: single,
  };
  const config = createBeaconConfig({}, new Uint8Array(32));
  const base = getMockedBeaconChain({config});
  const chain = {
    ...base,
    clock: new ClockStopped(64),
    forkChoice: {...base.forkChoice, hasBlockHexUnsafe: vi.fn(() => false), hasPayloadHexUnsafe: vi.fn(() => false)},
    seenBlock: () => false,
    seenBlockProposers: new SeenBlockProposers(),
    blsThreadPoolCanAcceptWork: vi.fn(() => true),
    regenCanAcceptWork: () => true,
  };
  const gossip = {
    attach: vi.fn(),
    notifyBlock: vi.fn(),
    dropQueued: vi.fn(),
    takesSegments: vi.fn((_slot: number) => false),
    blockInstalled: vi.fn(async (_root: Uint8Array, _slot: number) => true),
    blockRemoved: vi.fn(),
  };
  const events = new NetworkEventBus();
  const result = vi.fn();
  events.on(NetworkEvent.gossipMessageValidationResult, result);
  const wake = vi.fn();
  const logger = getMockedLogger();
  const executor = new NativeGossipExecutor(
    {
      chain,
      events,
      db: getMockedBeaconDb(),
      config,
      aggregatorTracker: new AggregatorTracker(),
      core: {reportPeer: vi.fn()} as unknown as INetworkCore,
      logger,
      metrics,
      gossipHandlers: stubbed ? handlers : undefined,
    },
    {},
    gossip
  );
  const unsubscribe = executor.subscribeCapacity(wake);
  return {unsubscribe, executor, chain, gossip, result, wake, single, batch, config, logger};
}

/** The owner's disposition of a job's verdicts, which these tests never withhold. */

function message(id: string, attestation = false): PendingGossipsubMessage {
  const boundary = {fork: ForkName.electra, epoch: 0};
  return {
    reportPeer: vi.fn(),
    topic: attestation
      ? {type: GossipType.beacon_attestation, boundary, subnet: 0}
      : {type: GossipType.voluntary_exit, boundary},
    msg: {type: "unsigned", topic: "test", data: new Uint8Array(0)},
    msgId: id,
    propagationSource: "peer",
    clientAgent: "test",
    clientVersion: "test",
    seenTimestampSec: 0,
    startProcessUnixSec: null,
  };
}

describe("native gossip host execution", () => {
  it("returns running validation results through stop without using result events for completion", async () => {
    const f = fixture();
    const held = defer<void>();
    f.single.mockImplementation(() => held.promise);
    try {
      const execution = f.executor.execute([message("held")], false);
      const settled = vi.fn();
      void execution.then(settled);
      expect(f.single).toHaveBeenCalledOnce();
      f.executor.stop();
      f.executor.stop();
      expect(f.result).not.toHaveBeenCalled();
      expect(settled).not.toHaveBeenCalled();
      expect(f.gossip.dropQueued).toHaveBeenCalledOnce();
      expect(f.chain.clock.listenerCount(ClockEvent.slot)).toBe(0);
      held.resolve();
      await expect(execution).resolves.toEqual([TopicValidatorResult.Accept]);
      expect(f.result).not.toHaveBeenCalled();
      expect(settled).toHaveBeenCalledOnce();
      await expect(f.executor.execute([message("stopped")], false)).resolves.toEqual([TopicValidatorResult.Ignore]);
      expect(f.single).toHaveBeenCalledOnce();
    } finally {
      held.resolve();
      f.executor.stop();
    }
  });

  it("preserves mixed batch results and uses the batch handler for an unindexed single attestation", async () => {
    const f = fixture();
    try {
      f.batch.mockResolvedValueOnce([
        null,
        new AttestationError(GossipAction.REJECT, {code: AttestationErrorCode.INVALID_SIGNATURE}),
      ]);
      expect(await f.executor.execute([message("accept", true), message("reject", true)], true)).toEqual([
        TopicValidatorResult.Accept,
        TopicValidatorResult.Reject,
      ]);
      await expect(f.executor.execute([message("unindexed", true)], false)).resolves.toEqual([
        TopicValidatorResult.Accept,
      ]);
      expect(f.batch).toHaveBeenCalledTimes(2);
      expect(f.single).not.toHaveBeenCalled();
    } finally {
      f.executor.stop();
    }
  });

  it("records submission while validation is running and returns the verdict before completion metrics", async () => {
    const metrics = createMetricsTest();
    const submitted = vi.spyOn(metrics.networkProcessor.jobsSubmitted, "observe");
    const observed = vi.spyOn(metrics.gossipValidationQueue.jobTime, "observe").mockImplementation(() => {
      throw new Error("completion metric failed");
    });
    const f = fixture(metrics);
    const held = defer<void>();
    f.single.mockImplementation(() => held.promise);
    try {
      const messages = [message("held")];
      const execution = f.executor.execute(messages, false);
      expect(submitted).toHaveBeenCalledWith(1);
      expect(observed).not.toHaveBeenCalled();
      held.resolve();
      const results = await execution;
      expect(results).toEqual([TopicValidatorResult.Accept]);
      expect(() => f.executor.observe(messages, results)).toThrow("completion metric failed");
      expect(results).toEqual([TopicValidatorResult.Accept]);
    } finally {
      held.resolve();
      f.executor.stop();
      submitted.mockRestore();
      observed.mockRestore();
    }
  });

  it("records completed work only for accepted messages in a mixed batch", async () => {
    const metrics = createMetricsTest();
    const observed = vi.spyOn(metrics.gossipValidationQueue.jobTime, "observe");
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    const f = fixture(metrics);
    try {
      f.batch.mockResolvedValueOnce([
        null,
        new AttestationError(GossipAction.REJECT, {code: AttestationErrorCode.INVALID_SIGNATURE}),
        new AttestationError(GossipAction.IGNORE, {code: AttestationErrorCode.INVALID_SIGNATURE}),
      ]);
      const messages = [message("accept", true), message("reject", true), message("ignore", true)];
      const results = await f.executor.execute(messages, true);
      expect(results).toEqual([TopicValidatorResult.Accept, TopicValidatorResult.Reject, TopicValidatorResult.Ignore]);
      expect(observed).not.toHaveBeenCalled();
      now.mockReturnValue(1300);
      f.executor.observe(messages, results);
      expect(observed).toHaveBeenCalledOnce();
      for (const [labels, duration] of observed.mock.calls) {
        expect(labels).toEqual({topic: GossipType.beacon_attestation});
        expect(duration).toBeCloseTo(0.1);
      }
      f.executor.observe([message("never started")], [TopicValidatorResult.Accept]);
      expect(observed).toHaveBeenCalledOnce();
    } finally {
      f.executor.stop();
      now.mockRestore();
      observed.mockRestore();
    }
  });

  it("queries authoritative chain state and forwards imports", async () => {
    const f = fixture();
    const key = await generateKeyPair("secp256k1");
    const root = new Uint8Array(32).fill(7);
    const check = {
      handle: {generation: 1n, index: 0},
      root,
      slot: 64n,
      peerId: peerIdFromPublicKey(key.publicKey).toString(),
      topic: "test",
      kind: GossipType.beacon_attestation as const,
      payloadPresent: false,
      parentBlockHash: null,
    };
    const search = vi.fn();
    const envelopeSearch = vi.fn();
    f.chain.emitter.on(ChainEvent.unknownBlockRoot, search);
    f.chain.emitter.on(ChainEvent.unknownEnvelopeBlockRoot, envelopeSearch);
    try {
      expect(f.executor.check([check])).toEqual([false]);
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({rootHex: toRootHex(root), source: BlockInputSource.network_processor})
      );
      f.executor.searchUnknownEnvelope({slot: 64, root: toRootHex(root)}, BlockInputSource.gossip, check.peerId);
      expect(envelopeSearch).toHaveBeenCalledExactlyOnceWith({
        rootHex: toRootHex(root),
        source: BlockInputSource.gossip,
        peer: check.peerId,
      });
      f.chain.forkChoice.hasBlockHexUnsafe.mockReturnValue(true);
      expect(f.executor.check([check])).toEqual([true]);
      f.chain.emitter.emit(routes.events.EventType.block, {
        block: toRootHex(root),
        slot: 64,
        executionOptimistic: false,
      });
      expect(f.gossip.notifyBlock).toHaveBeenCalledWith(Buffer.from(root));
    } finally {
      f.executor.stop();
    }
  });
  it("tells SEACAST of each imported block it takes segments for, until the block leaves the window or the chain", () => {
    const f = fixture();
    const imported = (byte: number, slot: number): Uint8Array => {
      const root = new Uint8Array(32).fill(byte);
      f.chain.emitter.emit(routes.events.EventType.block, {block: toRootHex(root), slot, executionOptimistic: false});
      return root;
    };
    try {
      imported(1, 64);
      expect(f.gossip.blockInstalled).not.toHaveBeenCalled();

      f.gossip.takesSegments.mockReturnValue(true);
      const stale = imported(2, 62);
      const first = imported(3, 63);
      const second = imported(4, 64);
      imported(4, 64);
      expect(f.gossip.blockInstalled.mock.calls).toEqual([
        [Buffer.from(first), 63],
        [Buffer.from(second), 64],
      ]);
      expect(f.gossip.blockInstalled).not.toHaveBeenCalledWith(Buffer.from(stale), 62);
      expect(f.gossip.blockRemoved).not.toHaveBeenCalled();

      // A reorg leaves the block of slot 64 off the canonical chain.
      const canonical = vi.spyOn(f.chain.forkChoice, "getCanonicalBlockAtSlot");
      canonical.mockImplementation((slot) => (slot === 63 ? ({blockRoot: toRootHex(first)} as ProtoBlock) : null));
      f.chain.emitter.emit(routes.events.EventType.chainReorg, {
        slot: 64,
        depth: 1,
        oldHeadBlock: toRootHex(second),
        newHeadBlock: toRootHex(first),
        oldHeadState: ZERO_HASH_HEX,
        newHeadState: ZERO_HASH_HEX,
        epoch: 2,
        executionOptimistic: false,
      });
      expect(f.gossip.blockRemoved).toHaveBeenCalledExactlyOnceWith(Buffer.from(second));

      // The window of slot 63 has passed by the next import.
      Object.assign(f.chain, {clock: new ClockStopped(65)});
      const third = imported(5, 65);
      expect(f.gossip.blockRemoved).toHaveBeenLastCalledWith(Buffer.from(first));
      expect(f.gossip.blockRemoved).toHaveBeenCalledTimes(2);
      expect(f.gossip.blockInstalled).toHaveBeenLastCalledWith(Buffer.from(third), 65);
    } finally {
      f.executor.stop();
    }
  });
  it("tells SEACAST again of a block the network did not take, with the next block while it is live", async () => {
    const f = fixture();
    const imported = (byte: number, slot: number): Uint8Array => {
      const root = new Uint8Array(32).fill(byte);
      f.chain.emitter.emit(routes.events.EventType.block, {block: toRootHex(root), slot, executionOptimistic: false});
      return root;
    };
    try {
      f.gossip.takesSegments.mockReturnValue(true);
      f.gossip.blockInstalled.mockResolvedValueOnce(false);
      const missed = imported(6, 64);
      await vi.waitFor(() => expect(f.gossip.blockInstalled).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      // Not held as told: nothing is removed for it, and the next block's event tells it again, once.
      imported(6, 64);
      const next = imported(7, 64);
      expect(f.gossip.blockInstalled.mock.calls).toEqual([
        [Buffer.from(missed), 64],
        [Buffer.from(missed), 64],
        [Buffer.from(next), 64],
      ]);
      imported(8, 64);
      expect(f.gossip.blockInstalled).toHaveBeenCalledTimes(4);

      // One that failed and left the live window is told no more.
      f.gossip.blockInstalled.mockResolvedValueOnce(false);
      imported(9, 64);
      await vi.waitFor(() => expect(f.gossip.blockInstalled).toHaveBeenCalledTimes(5));
      await Promise.resolve();
      Object.assign(f.chain, {clock: new ClockStopped(66)});
      imported(10, 66);
      expect(f.gossip.blockInstalled).toHaveBeenCalledTimes(6);
      expect(f.gossip.blockInstalled).toHaveBeenLastCalledWith(Buffer.from(new Uint8Array(32).fill(10)), 66);
    } finally {
      f.executor.stop();
    }
  });
  it("coalesces root lookups within a batch while forwarding every source hint", async () => {
    const f = fixture();
    const search = vi.fn();
    f.chain.emitter.on(ChainEvent.unknownBlockRoot, search);
    const peers = Array.from({length: 10}, (_, index) => `peer-${index}`);
    const checks = peers.map((peerId, index) => ({
      handle: {index, generation: 1n},
      root: new Uint8Array(32),
      slot: 64n,
      peerId,
      topic: "test",
      kind: GossipType.beacon_attestation as const,
      payloadPresent: false,
      parentBlockHash: null,
    }));
    try {
      expect(f.executor.check([...checks, ...checks])).toEqual(Array(20).fill(false));
      expect(f.chain.forkChoice.hasBlockHexUnsafe).toHaveBeenCalledOnce();
      expect(search.mock.calls.map(([event]) => event.peer)).toEqual(peers);
      f.chain.forkChoice.hasBlockHexUnsafe.mockReturnValue(true);
      expect(f.executor.check(checks)).toEqual(Array(10).fill(true));
      expect(f.chain.forkChoice.hasBlockHexUnsafe).toHaveBeenCalledTimes(2);
      expect(search).toHaveBeenCalledTimes(10);
    } finally {
      f.executor.stop();
    }
  });

  it("validates a block with its handler alone, which searches an unknown parent once or rejects the block", async () => {
    const f = fixture(null, false);
    const signedBlock = ssz.phase0.SignedBeaconBlock.defaultValue();
    signedBlock.message.slot = 2;
    signedBlock.message.parentRoot.fill(9);
    const blockRootHex = toRootHex(ssz.phase0.BeaconBlock.hashTreeRoot(signedBlock.message));
    const block: PendingGossipsubMessage = {
      ...message("block"),
      topic: {type: GossipType.beacon_block, boundary: {fork: ForkName.phase0, epoch: 0}},
      msg: {type: "unsigned", topic: "test", data: ssz.phase0.SignedBeaconBlock.serialize(signedBlock)},
    };
    const blockInput = BlockInputPreData.createFromBlock({
      block: signedBlock,
      blockRootHex,
      forkName: ForkName.phase0,
      daOutOfRange: false,
      source: BlockInputSource.gossip,
      seenTimestampSec: 0,
      peerIdStr: "peer",
    });
    vi.mocked(f.chain.seenBlockInputCache.getByBlock).mockReturnValue(blockInput);
    f.chain.forkChoice.getFinalizedCheckpoint.mockReturnValue({epoch: 0, root: ZERO_HASH, rootHex: ZERO_HASH_HEX});
    f.chain.forkChoice.getBlockHexDefaultStatus.mockReturnValue(null);
    f.chain.pubkeyCache = {size: 1} as typeof f.chain.pubkeyCache;
    const recovery = vi.fn();
    const search = vi.fn();
    f.chain.emitter.on(ChainEvent.blockUnknownParent, recovery);
    f.chain.emitter.on(ChainEvent.unknownBlockRoot, search);
    try {
      f.chain.bls.verifySignatureSets.mockResolvedValue(false);
      await expect(f.executor.execute([block], false)).resolves.toEqual([TopicValidatorResult.Reject]);
      expect(recovery).not.toHaveBeenCalled();
      expect(f.chain.seenBlockInputCache.getByBlock).not.toHaveBeenCalled();

      f.chain.bls.verifySignatureSets.mockResolvedValue(true);
      await expect(f.executor.execute([block], false)).resolves.toEqual([TopicValidatorResult.Ignore]);
      expect(f.chain.bls.verifySignatureSets).toHaveBeenCalledTimes(2);
      expect(recovery).toHaveBeenCalledOnce();
      expect(recovery).toHaveBeenCalledWith(expect.objectContaining({blockInput, peer: "peer"}));
      expect(search).not.toHaveBeenCalled();
      await expect(f.executor.execute([block], false)).resolves.toEqual([TopicValidatorResult.Ignore]);
      expect(recovery).toHaveBeenCalledOnce();

      // A known parent at the block's slot fails validation.
      signedBlock.message.slot = 3;
      block.msg.data = ssz.phase0.SignedBeaconBlock.serialize(signedBlock);
      f.chain.forkChoice.getBlockHexDefaultStatus.mockImplementation((root) =>
        root === blockInput.parentRootHex ? ({slot: 3} as ProtoBlock) : null
      );
      await expect(f.executor.execute([block], false)).resolves.toEqual([TopicValidatorResult.Reject]);
      expect(recovery).toHaveBeenCalledOnce();
    } finally {
      f.executor.stop();
    }
  });

  it("rejects a non-attestation job containing more than one message", async () => {
    const f = fixture();
    try {
      await expect(f.executor.execute([message("first"), message("second")], false)).rejects.toThrow(
        "native gossip validator job"
      );
      expect(f.single).not.toHaveBeenCalled();
    } finally {
      f.executor.stop();
    }
  });
});

describe("native gossip recovery through BlockInputSync", () => {
  function recoveryFixture(maxPendingBlocks = defaultSyncOptions.maxPendingBlocks) {
    const metrics = createMetricsTest();
    const f = fixture(metrics);
    const requests = vi.spyOn(metrics.blockInputSync.requests, "inc");
    const response = defer<Awaited<ReturnType<INetwork["sendBeaconBlocksByRoot"]>>>();
    const network = {
      events: new NetworkEventBus(),
      getConnectedPeers: vi.fn((): string[] => []),
      getConnectedPeerSyncMeta: (peerId: string) => ({
        peerId,
        client: "test",
        custodyColumns: [],
        earliestAvailableSlot: 0,
      }),
      custodyConfig: {sampledColumns: []},
      sendBeaconBlocksByRoot: vi.fn<INetwork["sendBeaconBlocksByRoot"]>(() => response.promise),
      reportPeer: vi.fn(),
    };
    const sync = new BlockInputSync(f.config, network as unknown as INetwork, f.chain, f.logger, metrics, {
      ...defaultSyncOptions,
      maxPendingBlocks,
    });
    sync.subscribeToNetwork();
    const connect = (peer: string): void => {
      network.events.emit(NetworkEvent.peerConnected, {
        peer,
        status: ssz.phase0.Status.defaultValue(),
        custodyColumns: [],
        clientAgent: "test",
      });
    };
    const close = (): void => {
      f.executor.stop();
      sync.close();
      response.resolve([]);
      requests.mockRestore();
    };
    return {...f, network, requests, connect, close};
  }

  it("limits one peer before sync admission and preserves an honest recovery", async () => {
    const f = recoveryFixture();
    const peer = await getRandPeerIdStr();
    const roots = Array.from({length: 102}, (_, index) => new Uint8Array(32).fill(index));
    try {
      f.executor.check(
        roots.slice(0, -1).map((root) => ({
          root,
          slot: 64n,
          peerId: peer,
          topic: "test",
          kind: GossipType.beacon_attestation as const,
          payloadPresent: false,
          parentBlockHash: null,
        }))
      );
      const peerless = {slot: 64, root: toRootHex(roots[101])};
      f.executor.searchUnknownBlock(peerless, BlockInputSource.gossip);
      f.executor.searchUnknownBlock(peerless, BlockInputSource.gossip);
      expect(f.requests).toHaveBeenCalledTimes(5);
      expect(f.network.sendBeaconBlocksByRoot).not.toHaveBeenCalled();

      f.network.getConnectedPeers.mockReturnValue([peer]);
      f.connect(peer);
      expect(f.network.sendBeaconBlocksByRoot.mock.calls).toEqual([
        [peer, [roots[0]]],
        [peer, [roots[1]]],
      ]);
      f.executor.searchUnknownBlock(peerless, BlockInputSource.gossip);
      expect(f.network.sendBeaconBlocksByRoot).toHaveBeenCalledTimes(2);
      expect(f.requests).toHaveBeenCalledTimes(5);
    } finally {
      f.close();
    }
  });

  it("preserves later peer hints without duplicating downloads and stops forwarding recovery on shutdown", async () => {
    const f = recoveryFixture();
    const [fallback, preferred] = await Promise.all([getRandPeerIdStr(), getRandPeerIdStr()]);
    const root = new Uint8Array(32).fill(7);
    const slotRoot = {slot: 64, root: toRootHex(root)};
    try {
      for (let index = 0; index < 8; index++) {
        f.executor.searchUnknownBlock(slotRoot, BlockInputSource.gossip, `disconnected-${index}`);
      }
      f.executor.searchUnknownBlock(slotRoot, BlockInputSource.gossip, preferred);
      f.executor.searchUnknownBlock(slotRoot, BlockInputSource.gossip, preferred);
      f.executor.searchUnknownBlock(slotRoot, BlockInputSource.gossip);
      expect(f.requests).toHaveBeenCalledOnce();

      f.connect(fallback);
      f.connect(preferred);
      f.network.getConnectedPeers.mockReturnValue([fallback, preferred]);
      f.connect(preferred);
      expect(f.network.sendBeaconBlocksByRoot).toHaveBeenCalledExactlyOnceWith(preferred, [root]);
      f.executor.searchUnknownBlock(slotRoot, BlockInputSource.gossip, preferred);
      f.executor.searchUnknownBlock(slotRoot, BlockInputSource.gossip);
      expect(f.requests).toHaveBeenCalledOnce();
      expect(f.network.sendBeaconBlocksByRoot).toHaveBeenCalledOnce();

      const envelope = vi.fn();
      f.chain.emitter.on(ChainEvent.unknownEnvelopeBlockRoot, envelope);
      f.executor.stop();
      const next = {slot: 65, root: toRootHex(new Uint8Array(32).fill(8))};
      f.executor.searchUnknownBlock(next, BlockInputSource.gossip, preferred);
      f.executor.searchUnknownEnvelope(next, BlockInputSource.gossip, preferred);
      f.executor.check([
        {
          root: new Uint8Array(32).fill(9),
          slot: 65n,
          peerId: preferred,
          topic: "test",
          kind: GossipType.beacon_attestation as const,
          payloadPresent: false,
          parentBlockHash: null,
        },
      ]);
      expect(envelope).not.toHaveBeenCalled();
      expect(f.requests).toHaveBeenCalledOnce();
      expect(f.network.sendBeaconBlocksByRoot).toHaveBeenCalledOnce();
    } finally {
      f.close();
    }
  });
});

it.each(["bls", "regen"] as const)("rechecks both validation blockers when %s recovers first", (first) => {
  const f = fixture();
  let bls = false;
  let regen = false;
  f.chain.blsThreadPoolCanAcceptWork.mockImplementation(() => bls);
  f.chain.regenCanAcceptWork = () => regen;
  expect(f.executor.ready()).toBe(false);
  if (first === "bls") bls = true;
  else regen = true;
  f.chain.emitter.emit(ChainEvent.validationCapacity);
  expect(f.wake).toHaveBeenCalledOnce();
  expect(f.executor.ready()).toBe(false);
  bls = true;
  regen = true;
  f.chain.emitter.emit(ChainEvent.validationCapacity);
  expect(f.wake).toHaveBeenCalledTimes(2);
  expect(f.executor.ready()).toBe(true);
  f.unsubscribe();
  f.chain.emitter.emit(ChainEvent.validationCapacity);
  expect(f.wake).toHaveBeenCalledTimes(2);
  f.executor.stop();
});

it("uses each delivery's reporter for individual and batched validation failures", async () => {
  const f = fixture();
  try {
    const first = {...message("first"), reportPeer: vi.fn()};
    const second = {...message("second", true), reportPeer: vi.fn()};
    const rejected = new AttestationError(GossipAction.REJECT, {code: AttestationErrorCode.INVALID_SIGNATURE});
    f.single.mockRejectedValueOnce(rejected);
    expect(await f.executor.execute([first], false)).toEqual([TopicValidatorResult.Reject]);
    expect(f.single.mock.calls[0][0].reportPeer).toBe(first.reportPeer);
    expect(first.reportPeer).toHaveBeenCalledTimes(1);
    expect(second.reportPeer).not.toHaveBeenCalled();
    f.batch.mockResolvedValueOnce([null, rejected]);
    expect(await f.executor.execute([message("accepted", true), second], true)).toEqual([
      TopicValidatorResult.Accept,
      TopicValidatorResult.Reject,
    ]);
    expect(first.reportPeer).toHaveBeenCalledTimes(1);
    expect(second.reportPeer).toHaveBeenCalledTimes(1);
  } finally {
    f.executor.stop();
  }
});

describe("native Gloas gossip dependencies", () => {
  function check(kind: DependencyCheck["kind"], payloadPresent = false): DependencyCheck {
    return {
      kind,
      payloadPresent,
      root: new Uint8Array(32).fill(7),
      slot: 64n,
      peerId: "peer",
      topic: "test",
      parentBlockHash: null,
    };
  }

  it.each([GossipType.beacon_attestation, GossipType.beacon_aggregate_and_proof] as const)(
    "waits for a payload voted available by %s and wakes on its import",
    (kind) => {
      const f = fixture();
      const search = vi.fn();
      const hasPayload = f.chain.forkChoice.hasPayloadHexUnsafe.mockReturnValue(false);
      f.chain.forkChoice.hasBlockHexUnsafe.mockReturnValue(true);
      f.chain.emitter.on(ChainEvent.unknownEnvelopeBlockRoot, search);
      try {
        expect(f.executor.check([check(kind, false), check(kind, true)])).toEqual([true, false]);
        expect(search).toHaveBeenCalledOnce();
        expect(search.mock.calls[0][0].peer).toBe("peer");
        hasPayload.mockReturnValue(true);
        f.chain.emitter.emit(routes.events.EventType.executionPayload, {
          blockRoot: toRootHex(check(kind).root),
          slot: 64,
          executionOptimistic: false,
          builderIndex: 0,
          blockHash: ZERO_HASH_HEX,
        });
        expect(f.gossip.notifyBlock).toHaveBeenCalledWith(Buffer.from(check(kind).root));
        expect(f.executor.check([check(kind, true)])).toEqual([true]);
        f.executor.stop();
        expect(f.chain.emitter.listenerCount(routes.events.EventType.executionPayload)).toBe(0);
      } finally {
        f.executor.stop();
      }
    }
  );

  it.each([GossipType.data_column_sidecar, GossipType.payload_attestation_message] as const)(
    "recovers payloads for %s without awaiting them or blaming its sender",
    (kind) => {
      const f = fixture();
      const search = vi.fn();
      f.chain.forkChoice.hasPayloadHexUnsafe.mockReturnValue(false);
      f.chain.emitter.on(ChainEvent.unknownEnvelopeBlockRootSlot, search);
      try {
        expect(f.executor.check([check(kind, true)])).toEqual([false]);
        expect(search).toHaveBeenCalledWith(expect.objectContaining({peer: undefined, slot: 64}));
        f.chain.forkChoice.hasBlockHexUnsafe.mockReturnValue(true);
        expect(f.executor.check([check(kind, true)])).toEqual([true]);
        expect(search).toHaveBeenCalledOnce();
      } finally {
        f.executor.stop();
      }
    }
  );

  it("waits for envelope blocks and bid parents while blocks bypass dependency queues", () => {
    const f = fixture();
    try {
      expect(
        f.executor.check([check("execution_payload"), check("execution_payload_bid"), check("beacon_block")])
      ).toEqual([false, false, true]);
      f.chain.forkChoice.hasBlockHexUnsafe.mockReturnValue(true);
      expect(f.executor.check([check("execution_payload")])).toEqual([true]);
    } finally {
      f.executor.stop();
    }
  });

  it("recovers a bid's full parent without requiring current-head compatibility", () => {
    const f = fixture();
    const search = vi.fn();
    const parentBlockHash = new Uint8Array(32).fill(9);
    vi.spyOn(f.chain.forkChoice, "getBlockHexAndBlockHash").mockReturnValue(null);
    vi.spyOn(f.chain.forkChoice, "getBlockHexDefaultStatus").mockReturnValue({
      executionPayloadBlockHash: ZERO_HASH_HEX,
    } as ProtoBlock);
    f.chain.forkChoice.hasBlockHexUnsafe.mockReturnValue(true);
    f.chain.emitter.on(ChainEvent.unknownEnvelopeBlockRoot, search);
    try {
      expect(
        f.executor.check([
          {...check("execution_payload_bid"), parentBlockHash},
          {...check("beacon_block"), parentBlockHash},
        ])
      ).toEqual([false, true]);
      expect(search).toHaveBeenCalledOnce();
    } finally {
      f.executor.stop();
    }
  });

  it("forwards a payload slot after an earlier slotless search from the same source", () => {
    const f = fixture();
    const slotless = vi.fn();
    const slotted = vi.fn();
    f.chain.emitter.on(ChainEvent.unknownEnvelopeBlockRoot, slotless);
    f.chain.emitter.on(ChainEvent.unknownEnvelopeBlockRootSlot, slotted);
    const item = {slot: 64, root: toRootHex(check(GossipType.execution_payload).root)};
    try {
      f.executor.searchUnknownEnvelope(item, BlockInputSource.network_processor);
      f.executor.searchUnknownEnvelope(item, BlockInputSource.network_processor, undefined, true);
      f.executor.searchUnknownEnvelope(item, BlockInputSource.network_processor, undefined, true);
      expect(slotless).toHaveBeenCalledOnce();
      expect(slotted).toHaveBeenCalledExactlyOnceWith({
        rootHex: item.root,
        slot: 64,
        peer: undefined,
        source: BlockInputSource.network_processor,
      });
    } finally {
      f.executor.stop();
    }
  });

  it("bounds combined block and payload recovery and ignores stale or distant slots", () => {
    const f = fixture();
    const blocks = vi.fn();
    const payloads = vi.fn();
    f.chain.emitter.on(ChainEvent.unknownBlockRoot, blocks);
    f.chain.emitter.on(ChainEvent.unknownEnvelopeBlockRoot, payloads);
    try {
      for (let i = 0; i < 100; i++) {
        const root = {slot: 64, root: toRootHex(new Uint8Array(32).fill(i))};
        f.executor.searchUnknownBlock(root, BlockInputSource.gossip, "peer");
        f.executor.searchUnknownEnvelope(root, BlockInputSource.gossip, "peer");
      }
      expect(blocks.mock.calls.length + payloads.mock.calls.length).toBe(4);
      for (const slot of [61, 66, Number.MAX_SAFE_INTEGER + 1])
        f.executor.searchUnknownEnvelope({slot, root: ZERO_HASH_HEX}, BlockInputSource.gossip, "honest");
      expect(payloads).toHaveBeenCalledTimes(2);
      f.executor.searchUnknownEnvelope({slot: 64, root: ZERO_HASH_HEX}, BlockInputSource.gossip, "honest");
      expect(payloads).toHaveBeenCalledTimes(3);
    } finally {
      f.executor.stop();
    }
  });
});
