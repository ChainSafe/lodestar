import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {CATCH_UP_PERSIST_FORK_CHOICE_EVERY_EPOCHS} from "../../../../src/chain/archiveStore/constants.js";
import {ArchiveMode, ArchiveStore} from "../../../../src/chain/archiveStore/index.js";
import {
  OrphanedBlocks,
  archiveBlocks,
  deleteOrphanedBlocks,
} from "../../../../src/chain/archiveStore/utils/archiveBlocks.js";
import {ChainEvent, ChainEventEmitter} from "../../../../src/chain/emitter.js";

vi.mock("../../../../src/chain/archiveStore/utils/archiveBlocks.js");
vi.mock("../../../../src/chain/archiveStore/strategies/frequencyStateArchiveStrategy.js");

describe("chain / archive / persist fork choice", () => {
  const noOrphans: OrphanedBlocks = {blocks: [], payloads: []};
  const orphan = {slot: 1, blockRoot: "0x01"};
  const controller = new AbortController();
  const emitter = new ChainEventEmitter();
  let finalizedEpoch: number;
  let epochsBehind: number;
  const persistForkChoice = vi.fn(async () => null);

  beforeEach(async () => {
    finalizedEpoch = 0;
    epochsBehind = 0;
    vi.mocked(archiveBlocks).mockResolvedValue(noOrphans);
    const getHeadSlot = (): number => (finalizedEpoch + 2) * SLOTS_PER_EPOCH;
    const archiveStore = new ArchiveStore(
      {
        chain: {
          emitter,
          regen: {},
          opts: {},
          clock: {
            get currentSlot() {
              return getHeadSlot() + epochsBehind * SLOTS_PER_EPOCH;
            },
          },
          forkChoice: {
            getHead: () => ({slot: getHeadSlot()}),
            getFinalizedBlock: () => ({}),
            prune: () => [],
          },
          drainUnfinalizedWrites: async () => true,
          persistForkChoice,
        },
        db: {},
        logger: {verbose: vi.fn(), error: vi.fn()},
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
    await archiveStore.init();
  });

  afterEach(() => {
    emitter.removeAllListeners();
    vi.clearAllMocks();
  });

  /** Returns whether fork choice was persisted before deleting the orphans */
  async function finalizeNextEpoch(orphans = noOrphans): Promise<boolean> {
    vi.mocked(archiveBlocks).mockResolvedValue(orphans);
    vi.mocked(deleteOrphanedBlocks).mockClear();
    persistForkChoice.mockClear();
    finalizedEpoch++;
    emitter.emit(ChainEvent.forkChoiceFinalized, {epoch: finalizedEpoch, root: new Uint8Array(32), rootHex: "0x00"});
    await vi.waitFor(() => expect(deleteOrphanedBlocks).toHaveBeenCalledOnce());
    const [deletedAt] = vi.mocked(deleteOrphanedBlocks).mock.invocationCallOrder;
    return persistForkChoice.mock.invocationCallOrder.some((persistedAt) => persistedAt < deletedAt);
  }

  it("persists on every finalized checkpoint while synced", async () => {
    for (let i = 0; i < 3; i++) {
      expect(await finalizeNextEpoch(), `not persisted at epoch ${finalizedEpoch}`).toBe(true);
    }
  });

  it("persists at intervals while catching up and resumes once synced", async () => {
    epochsBehind = 2;
    const persistedEpochs: number[] = [];
    for (let i = 0; i <= 2 * CATCH_UP_PERSIST_FORK_CHOICE_EVERY_EPOCHS; i++) {
      if (await finalizeNextEpoch()) persistedEpochs.push(finalizedEpoch);
    }
    expect(persistedEpochs).toEqual([0, 1, 2].map((i) => 1 + i * CATCH_UP_PERSIST_FORK_CHOICE_EVERY_EPOCHS));

    epochsBehind = 0;
    expect(await finalizeNextEpoch()).toBe(true);
  });

  it("persists while catching up before orphans are deleted", async () => {
    epochsBehind = 2;
    await finalizeNextEpoch();
    expect(await finalizeNextEpoch()).toBe(false);
    expect(await finalizeNextEpoch({blocks: [orphan], payloads: []})).toBe(true);
    expect(await finalizeNextEpoch({blocks: [], payloads: [orphan]})).toBe(true);
  });
});
