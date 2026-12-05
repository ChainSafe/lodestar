import {afterEach, describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api/beacon";
import {createChainForkConfig} from "@lodestar/config";
import {LogLevel} from "@lodestar/logger";
import {getNodeLogger} from "@lodestar/logger/node";
import {ssz} from "@lodestar/types";
import {EpochClock} from "../../utils/crucible/epochClock.js";
import {BeaconClient, BeaconNode, ExecutionNode, NodePair} from "../../utils/crucible/interfaces.js";
import {SimulationTracker} from "../../utils/crucible/simulationTracker.js";

type EventStreamCallback = (event: routes.events.BeaconEvent) => void;

function createMockNodePair(opts: {
  getBlockV2: () => Promise<unknown>;
  getPeerCount: () => Promise<unknown>;
  getBlockHeader: () => Promise<unknown>;
}): {
  node: NodePair;
  getStreamSignal: () => AbortSignal | undefined;
  emitEvent: (event: routes.events.BeaconEvent) => void;
} {
  let streamSignal: AbortSignal | undefined;
  let onEventCallback: EventStreamCallback | undefined;

  const api = {
    events: {
      eventstream: vi.fn(
        async ({
          signal,
          onEvent,
        }: {
          topics: routes.events.EventType[];
          signal: AbortSignal;
          onEvent: EventStreamCallback;
        }) => {
          streamSignal = signal;
          onEventCallback = onEvent;
        }
      ),
    },
    beacon: {
      getBlockV2: vi.fn(opts.getBlockV2),
      getBlockHeader: vi.fn(opts.getBlockHeader),
    },
    node: {
      getPeerCount: vi.fn(opts.getPeerCount),
    },
  } as unknown as BeaconNode<BeaconClient.Lodestar>["api"];

  const node: NodePair = {
    id: "node-1",
    beacon: {
      client: BeaconClient.Lodestar,
      id: "node-1-beacon-lodestar",
      restPublicUrl: "http://127.0.0.1:5001",
      restPrivateUrl: "http://127.0.0.1:5001",
      api,
      job: {
        id: "node-1-beacon-lodestar",
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
      },
    },
    execution: {} as ExecutionNode,
  };

  return {
    node,
    getStreamSignal: () => streamSignal,
    emitEvent: (event) => {
      onEventCallback?.(event);
    },
  };
}

describe("SimulationTracker", () => {
  const controllers: AbortController[] = [];

  afterEach(() => {
    for (const controller of controllers) {
      controller.abort();
    }
    controllers.length = 0;
  });

  function createTracker(): {tracker: SimulationTracker; controller: AbortController} {
    const controller = new AbortController();
    controllers.push(controller);
    const config = createChainForkConfig({SLOT_DURATION_MS: 4000, SECONDS_PER_SLOT: 4});
    const clock = new EpochClock({
      genesisTime: Math.floor(Date.now() / 1000) + 60,
      secondsPerSlot: 4,
      slotsPerEpoch: 8,
      signal: controller.signal,
    });
    const logger = getNodeLogger({level: LogLevel.error});
    const tracker = SimulationTracker.initWithDefaults({
      nodes: [],
      config,
      clock,
      signal: controller.signal,
      logger,
      logsDir: "/tmp/sim-tracker-unit-test",
    });

    return {tracker, controller};
  }

  it("aborts event streams on stop and ignores later block events", async () => {
    const {tracker} = createTracker();
    const getBlockV2 = vi.fn(async () => ({
      ok: true,
      value: () => ssz.phase0.SignedBeaconBlock.defaultValue(),
    }));
    const {node, getStreamSignal, emitEvent} = createMockNodePair({
      getBlockV2,
      getPeerCount: async () => ({ok: true, value: () => ({connected: 0})}),
      getBlockHeader: async () => ({
        ok: true,
        value: () => ({root: new Uint8Array(32), header: ssz.phase0.SignedBeaconBlockHeader.defaultValue()}),
      }),
    });

    await tracker.start();
    tracker.track(node);

    expect(getStreamSignal()?.aborted).toBe(false);

    await tracker.stop({dumpStores: false});

    expect(getStreamSignal()?.aborted).toBe(true);

    emitEvent({
      type: routes.events.EventType.block,
      message: {slot: 1, block: `0x${"00".repeat(32)}`, executionOptimistic: false},
    });

    await Promise.resolve();
    expect(getBlockV2).not.toHaveBeenCalled();
    expect(tracker.getErrorCount()).toBe(0);
  });

  it("drains in-flight block capture on stop without unhandled rejections when requests fail during shutdown", async () => {
    const {tracker, controller} = createTracker();
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    let rejectFinalizedHeader!: (error: Error) => void;
    let finalizeRequestStarted!: () => void;
    const finalizedRequestStartedPromise = new Promise<void>((resolve) => {
      finalizeRequestStarted = resolve;
    });

    const getBlockHeader = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          rejectFinalizedHeader = reject;
          finalizeRequestStarted();
        })
    );

    const {node, emitEvent} = createMockNodePair({
      getBlockV2: async () => ({
        ok: true,
        value: () => ssz.phase0.SignedBeaconBlock.defaultValue(),
      }),
      getPeerCount: async () => ({ok: true, value: () => ({connected: 0})}),
      getBlockHeader,
    });

    try {
      await tracker.start();
      tracker.track(node);

      emitEvent({
        type: routes.events.EventType.block,
        message: {slot: 3, block: `0x${"00".repeat(32)}`, executionOptimistic: false},
      });

      await finalizedRequestStartedPromise;

      controller.abort();
      const stopPromise = tracker.stop({dumpStores: false});

      // Simulate the beacon node closing its HTTP server while finalizedAssertion.capture() is in flight
      rejectFinalizedHeader(new Error("read ECONNRESET"));

      await stopPromise;
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(unhandledRejections).toEqual([]);
      expect(tracker.getErrorCount()).toBe(0);
      // Should not proceed to headAssertion after shutdown started
      expect(getBlockHeader).toHaveBeenCalledTimes(1);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  it("records a tracker error when capture fails while running", async () => {
    const {tracker} = createTracker();
    const {node, emitEvent} = createMockNodePair({
      getBlockV2: async () => {
        throw new Error("unexpected capture failure");
      },
      getPeerCount: async () => ({ok: true, value: () => ({connected: 0})}),
      getBlockHeader: async () => ({
        ok: true,
        value: () => ({root: new Uint8Array(32), header: ssz.phase0.SignedBeaconBlockHeader.defaultValue()}),
      }),
    });

    await tracker.start();
    tracker.track(node);

    emitEvent({
      type: routes.events.EventType.block,
      message: {slot: 1, block: `0x${"00".repeat(32)}`, executionOptimistic: false},
    });

    await vi.waitFor(() => {
      expect(tracker.getErrorCount()).toBe(1);
    });

    await tracker.stop({dumpStores: false});
  });
});
