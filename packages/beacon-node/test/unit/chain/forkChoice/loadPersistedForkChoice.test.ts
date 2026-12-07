import {mkdtemp, rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {config} from "@lodestar/config/default";
import {ForkChoiceSnapshot, encodeForkChoiceSnapshot} from "@lodestar/fork-choice";
import {testLogger} from "@lodestar/logger/test-utils";
import {ACTIVE_PRESET, SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateView} from "@lodestar/state-transition";
import {LogLevel, fromHex, toHex} from "@lodestar/utils";
import {loadPersistedForkChoice} from "../../../../src/chain/forkChoice/loadPersistedForkChoice.js";
import {ForkChoiceSnapshotMeta, ForkChoiceSnapshotStore} from "../../../../src/chain/forkChoice/snapshotStore.js";
import {MockedBeaconDb, getMockedBeaconDb} from "../../../mocks/mockedBeaconDb.js";
import {generateProtoBlock} from "../../../utils/typeGenerator.js";

describe("loadPersistedForkChoice", () => {
  const logger = testLogger();
  const genesisValidatorsRoot = Buffer.alloc(32, 1);
  const rootA = toHex(Buffer.alloc(32, 0xa));
  const rootB = toHex(Buffer.alloc(32, 0xb));
  const checkpointA = {epoch: 1, root: fromHex(rootA), rootHex: rootA};

  let dataDir: string;
  let store: ForkChoiceSnapshotStore;
  let db: MockedBeaconDb;
  let hotBlocks: Set<string>;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), "lodestar-load-fork-choice-"));
    store = new ForkChoiceSnapshotStore(dataDir);
    db = getMockedBeaconDb();
    hotBlocks = new Set([rootB]);
    db.block.has = vi.fn(async (root: Uint8Array) => hotBlocks.has(toHex(root)));
  });

  afterEach(async () => {
    await rm(dataDir, {recursive: true, force: true});
  });

  /** A finalized at slot 8 <- B at slot 9 */
  function snapshot(): ForkChoiceSnapshot {
    const balances = new Uint16Array([32, 32]);
    return {
      currentSlot: 10,
      justified: {checkpoint: checkpointA, balances},
      unrealizedJustified: {checkpoint: checkpointA, balances},
      finalized: checkpointA,
      unrealizedFinalized: checkpointA,
      equivocatingIndices: [],
      nodes: [
        {...generateProtoBlock({slot: 8, blockRoot: rootA}), parent: undefined},
        {...generateProtoBlock({slot: 9, blockRoot: rootB, parentRoot: rootA}), parent: 0},
      ],
      ptcVotes: [],
      voteNextIndices: Uint32Array.of(1, 1),
      voteNextSlots: Uint32Array.of(9, 9),
    };
  }

  function anchorState({epoch = 1, root = rootA}: {epoch?: number; root?: string} = {}): IBeaconStateView {
    return {
      slot: 8,
      genesisValidatorsRoot,
      computeAnchorCheckpoint: () => ({checkpoint: {epoch, root: fromHex(root)}}),
    } as unknown as IBeaconStateView;
  }

  async function write(overrides: Partial<ForkChoiceSnapshotMeta> = {}): Promise<void> {
    await store.write(
      {
        generation: 1,
        createdAtSlot: 10,
        genesisValidatorsRoot: toHex(genesisValidatorsRoot),
        preset: ACTIVE_PRESET,
        seedState: null,
        ...overrides,
      },
      encodeForkChoiceSnapshot(snapshot())
    );
  }

  const load = (state = anchorState(), currentSlot = 12) =>
    loadPersistedForkChoice({config, store, db, anchorState: state, currentSlot, logger, metrics: null});

  it("restores a snapshot whose finalized block is the anchor and whose blocks are in the hot DB", async () => {
    await write();
    const restored = await load();
    expect(restored?.snapshot.nodes.map((n) => n.blockRoot)).toEqual([rootA, rootB]);
    expect(restored?.seedState).toBeNull();
  });

  it("returns null without a snapshot", async () => {
    expect(await load()).toBeNull();
  });

  it("rejects a snapshot referencing a block missing from the hot DB", async () => {
    await write();
    hotBlocks.clear();
    expect(await load()).toBeNull();
  });

  it("rejects a snapshot of another network", async () => {
    await write({genesisValidatorsRoot: toHex(Buffer.alloc(32, 2))});
    expect(await load()).toBeNull();
  });

  it("rejects a snapshot from the future", async () => {
    await write();
    expect(await load(anchorState(), 9)).toBeNull();
  });

  it("rejects a snapshot finalized before the anchor", async () => {
    await write();
    expect(await load(anchorState({epoch: 2, root: rootB}))).toBeNull();
  });

  it("rejects a snapshot finalized after the anchor without a seed state", async () => {
    await write();
    expect(await load(anchorState({epoch: 0, root: toHex(Buffer.alloc(32, 0xc))}))).toBeNull();
  });

  it("rejects a snapshot whose head is too far from the anchor to regen", async () => {
    await write();
    expect(await load(anchorState(), 12)).not.toBeNull();
    const far = snapshot();
    far.nodes[1] = {...far.nodes[1], slot: 8 + 5 * SLOTS_PER_EPOCH + 1};
    await store.write(
      {
        generation: 2,
        createdAtSlot: 10,
        genesisValidatorsRoot: toHex(genesisValidatorsRoot),
        preset: ACTIVE_PRESET,
        seedState: null,
      },
      encodeForkChoiceSnapshot(far)
    );
    expect((await load(anchorState(), 1000))?.generation).toBe(1);
  });

  it("rejects a seed state that is not an ancestor of the head", async () => {
    const rootC = toHex(Buffer.alloc(32, 0xc));
    hotBlocks.add(rootC);
    const forked = snapshot();
    // C forks off A, while every vote is for B
    forked.nodes.push({...generateProtoBlock({slot: 9, blockRoot: rootC, parentRoot: rootA}), parent: 0});
    await store.write(
      {
        generation: 1,
        createdAtSlot: 10,
        genesisValidatorsRoot: toHex(genesisValidatorsRoot),
        preset: ACTIVE_PRESET,
        seedState: {epoch: 1, root: rootC, stateRoot: rootC},
      },
      encodeForkChoiceSnapshot(forked)
    );
    const warn = vi.spyOn(logger, LogLevel.warn);
    expect(await load(anchorState({epoch: 0, root: toHex(Buffer.alloc(32, 0xd))}))).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      "Ignoring persisted fork choice",
      expect.objectContaining({result: "head_not_from_seed_state"}),
      undefined
    );
  });

  it("falls back to the older generation when the newest one is not usable", async () => {
    await write({generation: 1});
    await write({generation: 2, seedState: {epoch: 1, root: rootB, stateRoot: rootB}});
    const restored = await load();
    expect(restored?.generation).toBe(1);
  });
});
