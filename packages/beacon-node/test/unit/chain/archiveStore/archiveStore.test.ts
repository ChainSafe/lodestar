import {describe, expect, it, vi} from "vitest";
import {config} from "@lodestar/config/default";
import {CheckpointWithHex} from "@lodestar/fork-choice";
import {testLogger} from "@lodestar/logger/test-utils";
import {fromHex, toRootHex} from "@lodestar/utils";
import {ArchiveMode, ArchiveStore} from "../../../../src/chain/archiveStore/index.js";
import {ChainEvent, ChainEventEmitter} from "../../../../src/chain/emitter.js";
import {nextEventLoop} from "../../../../src/util/eventLoop.js";
import {generateProtoBlock} from "../../../utils/typeGenerator.js";

describe("chain / archive / ArchiveStore", () => {
  it("does not throw through the finalized event when queueing fails synchronously", async () => {
    const controller = new AbortController();
    const logger = {
      error: vi.fn(),
    };
    const emitter = new ChainEventEmitter();
    const archiveStore = new ArchiveStore(
      {
        chain: {
          bufferPool: {},
          emitter,
          regen: {},
        },
        db: {},
        logger,
        metrics: null,
      } as never,
      {
        archiveMode: ArchiveMode.Frequency,
        archiveStateEpochFrequency: 1,
        anchorState: {finalizedCheckpoint: {epoch: 0, root: new Uint8Array(32)}},
        dbName: "test",
        dataColumnDir: "data_columns",
      },
      controller.signal
    );
    const finalized: CheckpointWithHex = {epoch: 1, root: new Uint8Array(32), rootHex: "0x00"};

    (archiveStore as unknown as {jobQueue: {push(finalized: CheckpointWithHex): Promise<void>}}).jobQueue = {
      push: vi.fn(() => {
        throw new Error("queueing failed");
      }),
    };

    expect(() => {
      emitter.emit(ChainEvent.forkChoiceFinalized, finalized);
    }).not.toThrow();
    await nextEventLoop();

    expect(logger.error).toHaveBeenCalledWith(
      "Error queuing finalized checkpoint",
      {epoch: finalized.epoch, rootHex: finalized.rootHex},
      expect.any(Error)
    );
  });

  it("archives blocks once while fork choice retains them", async () => {
    const controller = new AbortController();
    const emitter = new ChainEventEmitter();
    const blocks = Array.from({length: 5}, (_, slot) =>
      generateProtoBlock({slot, blockRoot: toRootHex(new Uint8Array(32).fill(slot + 1))})
    );
    const getBinary = vi.fn().mockResolvedValue(null);
    const prune = vi.fn().mockReturnValue([]);
    new ArchiveStore(
      {
        chain: {
          bufferPool: {},
          emitter,
          regen: {getCheckpointStateOrBytes: vi.fn().mockResolvedValue(null)},
          config,
          opts: {},
          clock: {currentSlot: 0, currentEpoch: 0},
          forkChoice: {
            prune,
            getHead: () => blocks[4],
            getAllAncestorAndNonAncestorBlocksDefaultStatus: (root: string) => ({
              ancestors: blocks.slice(0, blocks.findIndex((block) => block.blockRoot === root) + 1).reverse(),
              nonAncestors: [],
            }),
          },
        },
        db: {
          block: {getBinary},
          stateArchive: {lastKey: vi.fn().mockResolvedValue(null), keys: vi.fn().mockResolvedValue([])},
        },
        logger: testLogger(),
        metrics: null,
      } as never,
      {
        archiveMode: ArchiveMode.Frequency,
        archiveStateEpochFrequency: 1024,
        anchorState: {finalizedCheckpoint: {epoch: 0, root: new Uint8Array(32)}},
        dbName: "test",
        dataColumnDir: "data_columns",
      },
      controller.signal
    );

    const readSlots: number[][] = [];
    for (const [epoch, block] of [blocks[2], blocks[4]].entries()) {
      getBinary.mockClear();
      emitter.emit(ChainEvent.forkChoiceFinalized, {
        epoch: epoch + 1,
        root: fromHex(block.blockRoot),
        rootHex: block.blockRoot,
      });
      await vi.waitFor(() => expect(prune).toHaveBeenLastCalledWith(block.blockRoot));
      readSlots.push(getBinary.mock.calls.map(([root]) => root[0] - 1));
    }
    controller.abort();

    expect(readSlots).toEqual([
      [2, 1, 0],
      [4, 3, 2],
    ]);
  });

  it("init preserves earliestAvailableSlot despite older retained blocks", async () => {
    const controller = new AbortController();
    const emitter = new ChainEventEmitter();
    const chain = {bufferPool: {}, emitter, regen: {}, earliestAvailableSlot: 313312};
    const firstKey = vi.fn().mockResolvedValue(246560);
    const archiveStore = new ArchiveStore(
      {
        chain,
        db: {blockArchive: {firstKey}},
        logger: {info: vi.fn(), debug: vi.fn(), verbose: vi.fn()},
        metrics: null,
      } as never,
      {
        archiveMode: ArchiveMode.Frequency,
        archiveStateEpochFrequency: 1,
        anchorState: {finalizedCheckpoint: {epoch: 0, root: new Uint8Array(32)}},
        dbName: "test",
        dataColumnDir: "data_columns",
        pruneHistory: false,
        serveHistoricalState: false,
      } as never,
      controller.signal
    );

    await archiveStore.init();

    expect(firstKey).not.toHaveBeenCalled();
    expect(chain.earliestAvailableSlot).toBe(313312);
  });

  it("init keeps earliestAvailableSlot at the anchor when the archive is empty", async () => {
    const controller = new AbortController();
    const emitter = new ChainEventEmitter();
    const chain = {bufferPool: {}, emitter, regen: {}, earliestAvailableSlot: 313312};
    const archiveStore = new ArchiveStore(
      {
        chain,
        db: {blockArchive: {firstKey: vi.fn().mockResolvedValue(null)}},
        logger: {info: vi.fn(), debug: vi.fn(), verbose: vi.fn()},
        metrics: null,
      } as never,
      {
        archiveMode: ArchiveMode.Frequency,
        archiveStateEpochFrequency: 1,
        anchorState: {finalizedCheckpoint: {epoch: 0, root: new Uint8Array(32)}},
        dbName: "test",
        dataColumnDir: "data_columns",
        pruneHistory: false,
        serveHistoricalState: false,
      } as never,
      controller.signal
    );

    await archiveStore.init();

    expect(chain.earliestAvailableSlot).toBe(313312);
  });
});
