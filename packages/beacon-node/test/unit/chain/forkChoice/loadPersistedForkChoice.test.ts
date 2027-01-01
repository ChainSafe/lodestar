import {mkdtemp, rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {config as chainConfig} from "@lodestar/config/default";
import {
  ForkChoice,
  ForkChoiceSnapshot,
  ForkChoiceStore,
  PayloadStatus,
  encodeForkChoiceSnapshot,
} from "@lodestar/fork-choice";
import {testLogger} from "@lodestar/logger/test-utils";
import {ACTIVE_PRESET, SLOTS_PER_EPOCH} from "@lodestar/params";
import {BeaconStateView, IBeaconStateView, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {SignedBeaconBlock, ssz} from "@lodestar/types";
import {LogLevel, fromHex, toHex} from "@lodestar/utils";
import {
  ForkChoiceRestoreResult,
  loadPersistedForkChoice,
} from "../../../../src/chain/forkChoice/loadPersistedForkChoice.js";
import {ForkChoicePersister, PersistForkChoiceReason} from "../../../../src/chain/forkChoice/persistForkChoice.js";
import {
  ForkChoiceSnapshotMeta,
  ForkChoiceSnapshotStore,
  hashSeedStateBytes,
} from "../../../../src/chain/forkChoice/snapshotStore.js";
import {MAX_EPOCH_TO_PROCESS} from "../../../../src/chain/regen/regen.js";
import {FIFOBlockStateCache} from "../../../../src/chain/stateCache/fifoBlockStateCache.js";
import {PersistentCheckpointStateCache} from "../../../../src/chain/stateCache/persistentCheckpointsCache.js";
import {MockedBeaconDb, getMockedBeaconDb} from "../../../mocks/mockedBeaconDb.js";
import {getTestDatastore} from "../../../utils/chain/stateCache/datastore.js";
import {generateCachedState} from "../../../utils/state.js";
import {generateProtoBlock} from "../../../utils/typeGenerator.js";

describe("loadPersistedForkChoice", () => {
  const logger = testLogger();
  const genesisValidatorsRoot = Buffer.alloc(32, 1);
  const config = createBeaconConfig(chainConfig, genesisValidatorsRoot);
  const root = (n: number): string => toHex(Buffer.alloc(32, n));
  const rootA = root(0xa);
  const rootB = root(0xb);
  const stateRootB = root(0xb1);
  const finalizedSlot = computeStartSlotAtEpoch(1);
  const checkpointA = {epoch: 1, root: fromHex(rootA), rootHex: rootA};
  const checkpoints = {
    justifiedEpoch: 1,
    justifiedRoot: rootA,
    finalizedEpoch: 1,
    finalizedRoot: rootA,
    unrealizedJustifiedEpoch: 1,
    unrealizedJustifiedRoot: rootA,
    unrealizedFinalizedEpoch: 1,
    unrealizedFinalizedRoot: rootA,
  };

  let dataDir: string;
  let store: ForkChoiceSnapshotStore;
  let db: MockedBeaconDb;
  /** Hot DB blocks by root */
  let hotBlocks: Map<string, SignedBeaconBlock>;
  let replayed: number[];
  /** States created and not released yet */
  let liveStates: Set<IBeaconStateView>;

  function block(slot: number, parentRoot: string, stateRoot: string): SignedBeaconBlock {
    const signed = ssz.phase0.SignedBeaconBlock.defaultValue();
    signed.message.slot = slot;
    signed.message.parentRoot = fromHex(parentRoot);
    signed.message.stateRoot = fromHex(stateRoot);
    return signed;
  }

  /** A state whose transitions only track slots and take the block's state root as their own */
  function state({
    slot,
    stateRoot,
    epoch = 1,
    rootHex = rootA,
    blockSlot = finalizedSlot,
  }: {
    slot: number;
    stateRoot: string;
    epoch?: number;
    rootHex?: string;
    blockSlot?: number;
  }): IBeaconStateView {
    const view = {
      slot,
      genesisValidatorsRoot,
      latestBlockHeader: {slot: blockSlot},
      computeAnchorCheckpoint: () => ({checkpoint: {epoch, root: fromHex(rootHex)}}),
      hashTreeRoot: () => fromHex(stateRoot),
      stateTransition: ({block: next}: {block: SignedBeaconBlock}) => {
        replayed.push(next.message.slot);
        return state({slot: next.message.slot, stateRoot: toHex(next.message.stateRoot), epoch, rootHex, blockSlot});
      },
      processSlots: (toSlot: number) => state({slot: toSlot, stateRoot, epoch, rootHex, blockSlot}),
      release: () => liveStates.delete(view),
    } as unknown as IBeaconStateView;
    liveStates.add(view);
    return view;
  }

  /** The anchor is a finalized checkpoint state, by default the snapshot's finalized one */
  const anchorState = (opts: {epoch?: number; rootHex?: string; blockSlot?: number} = {}): IBeaconStateView =>
    state({slot: computeStartSlotAtEpoch(opts.epoch ?? 1), stateRoot: root(0xa1), ...opts});

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), "lodestar-load-fork-choice-"));
    store = new ForkChoiceSnapshotStore(dataDir);
    db = getMockedBeaconDb();
    hotBlocks = new Map([[rootB, block(finalizedSlot + 1, rootA, stateRootB)]]);
    replayed = [];
    liveStates = new Set();
    db.block.has = vi.fn(async (key: Uint8Array) => hotBlocks.has(toHex(key)));
    db.block.get = vi.fn(async (key: Uint8Array) => hotBlocks.get(toHex(key)) ?? null);
    db.blockArchive.getSlotByRoot = vi.fn(async () => null);
    db.blockArchive.getByRoot = vi.fn(async () => null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dataDir, {recursive: true, force: true});
  });

  /** A finalized at the first slot of epoch 1 <- B, which every validator votes for */
  function snapshot(currentSlot = finalizedSlot + 2): ForkChoiceSnapshot {
    const balances = new Uint16Array([32, 32]);
    return {
      currentSlot,
      justified: {checkpoint: checkpointA, balances},
      unrealizedJustified: {checkpoint: checkpointA, balances},
      finalized: checkpointA,
      finalizedBlockDependentRoots: null,
      unrealizedFinalized: checkpointA,
      equivocatingIndices: [],
      nodes: [
        {...generateProtoBlock({slot: finalizedSlot, blockRoot: rootA, ...checkpoints}), parent: undefined},
        {
          ...generateProtoBlock({
            slot: finalizedSlot + 1,
            blockRoot: rootB,
            parentRoot: rootA,
            stateRoot: stateRootB,
            ...checkpoints,
          }),
          parent: 0,
        },
      ],
      ptcVotes: [],
      voteNextIndices: Uint32Array.of(1, 1),
      voteNextSlots: Uint32Array.of(finalizedSlot + 1, finalizedSlot + 1),
    };
  }

  async function write(
    overrides: Partial<ForkChoiceSnapshotMeta> = {},
    data: ForkChoiceSnapshot = snapshot()
  ): Promise<void> {
    await store.write(
      {
        generation: 1,
        createdAtSlot: data.currentSlot,
        genesisValidatorsRoot: toHex(genesisValidatorsRoot),
        preset: ACTIVE_PRESET,
        seedState: null,
        ...overrides,
      },
      encodeForkChoiceSnapshot(data)
    );
  }

  const load = (anchor = anchorState(), currentSlot = finalizedSlot + 4) =>
    loadPersistedForkChoice({
      config,
      forkChoiceOpts: {},
      store,
      db,
      anchorState: anchor,
      currentSlot,
      logger,
      metrics: null,
    });

  /** Reasons logged for rejected snapshots */
  function rejections(warn: {mock: {calls: unknown[][]}}): unknown[] {
    return warn.mock.calls
      .filter(([message]) => message === "Ignoring persisted fork choice")
      .map(([, ctx]) => (ctx as {result: string}).result);
  }

  it("replays the head state from the anchor when the anchor is the snapshot's finalized state", async () => {
    await write();
    const restored = await load();
    expect(restored?.head).toEqual({blockRoot: rootB, stateRoot: stateRootB});
    expect(restored?.slot).toBe(finalizedSlot + 4);
    expect(toHex(restored?.headState.hashTreeRoot() ?? new Uint8Array())).toBe(stateRootB);
    expect(restored?.checkpointStates).toEqual([]);
    expect(replayed).toEqual([finalizedSlot + 1]);
  });

  it("returns null without a snapshot", async () => {
    expect(await load()).toBeNull();
  });

  it("rejects a snapshot referencing a block missing from the hot DB", async () => {
    const warn = vi.spyOn(logger, LogLevel.warn);
    await write();
    hotBlocks.clear();
    expect(await load()).toBeNull();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.missingBlock]);
  });

  it("restores nodes whose blocks were migrated to the archive before the snapshot was replaced", async () => {
    // A crash between archiving newly finalized blocks and persisting the pruned fork choice
    const blockB = hotBlocks.get(rootB);
    hotBlocks.clear();
    db.blockArchive.getSlotByRoot = vi.fn(async (key: Uint8Array) => (toHex(key) === rootB ? finalizedSlot + 1 : null));
    db.blockArchive.getByRoot = vi.fn(async (key: Uint8Array) => (toHex(key) === rootB ? (blockB ?? null) : null));
    await write();
    expect((await load())?.head.blockRoot).toBe(rootB);
  });

  it("rejects a snapshot whose replayed head state does not match the head", async () => {
    const warn = vi.spyOn(logger, LogLevel.warn);
    await write();
    hotBlocks.set(rootB, block(finalizedSlot + 1, rootA, root(0xff)));
    expect(await load()).toBeNull();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.replayFailed]);
  });

  it("does not require the data of a late payload variant left by pruning", async () => {
    const data = snapshot();
    data.nodes.push({
      ...generateProtoBlock({
        slot: finalizedSlot + 2,
        blockRoot: root(0xc),
        parentRoot: rootA,
        parentBlockHash: root(0xe),
        payloadStatus: PayloadStatus.FULL,
        ...checkpoints,
      }),
      parent: undefined,
    });
    await write({}, data);
    expect((await load())?.snapshot.nodes).toHaveLength(3);
  });

  it("rejects a snapshot of another network", async () => {
    const warn = vi.spyOn(logger, LogLevel.warn);
    await write({genesisValidatorsRoot: toHex(Buffer.alloc(32, 2))});
    expect(await load()).toBeNull();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.otherNetwork]);
  });

  it("rejects a snapshot from the future", async () => {
    const warn = vi.spyOn(logger, LogLevel.warn);
    await write();
    expect(await load(anchorState(), finalizedSlot + 1)).toBeNull();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.futureSlot]);
  });

  it("rejects a snapshot finalized before the anchor or at another root of its epoch", async () => {
    const warn = vi.spyOn(logger, LogLevel.warn);
    await write();
    expect(await load(anchorState({epoch: 2, rootHex: rootB}))).toBeNull();
    expect(await load(anchorState({epoch: 1, rootHex: root(0xd)}))).toBeNull();
    expect(rejections(warn)).toEqual([
      ForkChoiceRestoreResult.finalizedNotFromAnchor,
      ForkChoiceRestoreResult.finalizedNotFromAnchor,
    ]);
  });

  it("rejects a snapshot whose head is too far from the finalized state to replay", async () => {
    const warn = vi.spyOn(logger, LogLevel.warn);
    const farSlot = finalizedSlot + MAX_EPOCH_TO_PROCESS * SLOTS_PER_EPOCH + 1;
    const data = snapshot(farSlot + 1);
    data.nodes[1] = {...data.nodes[1], slot: farSlot};
    data.voteNextSlots.fill(farSlot);
    await write({}, data);
    expect(await load(anchorState(), farSlot + 2)).toBeNull();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.tooFarToRegen]);
  });

  it("keeps the last replayable snapshot when the only cached seed falls outside the replay limit", async () => {
    const seedSlot = computeStartSlotAtEpoch(2);
    const cache = new PersistentCheckpointStateCache(
      {config, logger, datastore: getTestDatastore(new Map()), blockStateCache: new FIFOBlockStateCache({}, {})},
      {}
    );
    cache.add({epoch: 2, root: fromHex(rootA)}, new BeaconStateView(generateCachedState({slot: seedSlot})));
    const persister = new ForkChoicePersister({
      store,
      checkpointStateCache: cache,
      genesisValidatorsRoot,
      bufferPool: null,
      logger,
      metrics: null,
    });
    const persist = async (headSlot: number, blockRoot: string) => {
      const data = snapshot(headSlot);
      data.nodes[1] = {...data.nodes[1], slot: headSlot, blockRoot};
      data.voteNextSlots.fill(headSlot);
      hotBlocks.set(blockRoot, block(headSlot, rootA, stateRootB));
      const fcStore = ForkChoiceStore.fromSnapshot(
        data,
        () => data.justified.balances,
        () => null
      );
      const fc = ForkChoice.fromSnapshot(config, fcStore, data, null);
      return persister.persist(fc, PersistForkChoiceReason.shutdown, async () => true);
    };

    const lastSlot = seedSlot + MAX_EPOCH_TO_PROCESS * SLOTS_PER_EPOCH;
    expect(await persist(lastSlot, rootB)).toEqual(checkpointA);
    expect(await persist(lastSlot + 1, root(0xc))).toBeNull();
    expect((await store.readAll()).snapshots.map((s) => s.meta.createdAtSlot)).toEqual([lastSlot]);

    const anchor = anchorState();
    anchor.loadOtherState = () => state({slot: seedSlot, stateRoot: root(0xa2), epoch: 2});
    expect((await load(anchor, lastSlot + 2))?.head.blockRoot).toBe(rootB);
  });

  it("returns the state of every checkpoint between the finalized state and the head", async () => {
    // A <- B <- C, at the first slot of epoch 2 <- D, after skipping the first slots of epochs 3 and 4
    const rootC = root(0xc);
    const rootD = root(0xd);
    const slotC = computeStartSlotAtEpoch(2);
    const slotD = computeStartSlotAtEpoch(4) + 1;
    const data = snapshot(slotD + 1);
    for (const [i, [slot, blockRoot, parentRoot]] of (
      [
        [slotC, rootC, rootB],
        [slotD, rootD, rootC],
      ] as const
    ).entries()) {
      hotBlocks.set(blockRoot, block(slot, parentRoot, stateRootB));
      data.nodes.push({
        ...generateProtoBlock({slot, blockRoot, parentRoot, stateRoot: stateRootB, ...checkpoints}),
        parent: i + 1,
      });
    }
    data.voteNextIndices.fill(3);
    data.voteNextSlots.fill(slotD);
    // Rebuilding them takes precedence over a seed state, which leaves out the older ones
    await write({seedState: {epoch: 4, root: rootC, bytesHash: rootC}}, data);

    const anchor = anchorState();
    const restored = await load(anchor, slotD + 2);
    if (restored === null) throw Error("not restored");

    expect(replayed).toEqual([finalizedSlot + 1, slotC, slotD]);
    expect(liveStates).toEqual(
      new Set([anchor, restored.headState, ...restored.checkpointStates.map(({state}) => state)])
    );
    expect(
      restored.checkpointStates.map(({checkpoint, state}) => ({
        epoch: checkpoint.epoch,
        root: toHex(checkpoint.root),
        slot: state.slot,
      }))
    ).toEqual([2, 3, 4].map((epoch) => ({epoch, root: rootC, slot: computeStartSlotAtEpoch(epoch)})));

    // A rejected snapshot leaves nothing behind for the start from the anchor
    hotBlocks.set(rootD, block(slotD, rootC, root(0xff)));
    liveStates = new Set([anchor]);
    expect(await load(anchor, slotD + 2)).toBeNull();
    expect(liveStates).toEqual(new Set([anchor]));
  });

  it("replays from the seed state when finalized is too far to replay", async () => {
    const seedEpoch = MAX_EPOCH_TO_PROCESS + 2;
    const seedSlot = computeStartSlotAtEpoch(seedEpoch);
    const rootC = root(0xc);
    const stateRootC = root(0xc1);
    hotBlocks.set(rootC, block(seedSlot + 1, rootB, stateRootC));
    const data = snapshot(seedSlot + 2);
    data.nodes.push({
      ...generateProtoBlock({
        slot: seedSlot + 1,
        blockRoot: rootC,
        parentRoot: rootB,
        stateRoot: stateRootC,
        ...checkpoints,
      }),
      parent: 1,
    });
    data.voteNextIndices.fill(2);
    data.voteNextSlots.fill(seedSlot + 1);
    const seedBytes = new Uint8Array([1, 2, 3]);
    const seed = {epoch: seedEpoch, root: rootB, bytesHash: hashSeedStateBytes(seedBytes)};
    await store.writeSeedState(seed, seedBytes);
    await write({seedState: seed}, data);
    const anchor = anchorState();
    const seedStateRoot = root(0xb2);
    anchor.loadOtherState = () => state({slot: seedSlot, stateRoot: seedStateRoot, epoch: seedEpoch, rootHex: rootB});

    const restored = await load(anchor, seedSlot + 3);

    expect(toHex(restored?.headState.hashTreeRoot() ?? new Uint8Array())).toBe(stateRootC);
    expect(restored?.checkpointStates.map(({state}) => toHex(state.hashTreeRoot()))).toEqual([seedStateRoot]);
    expect(replayed).toEqual([seedSlot + 1]);

    // A seed file that does not match its hash is rejected before it is loaded
    const warn = vi.spyOn(logger, LogLevel.warn);
    const loadOtherState = vi.fn(anchor.loadOtherState);
    anchor.loadOtherState = loadOtherState;
    await store.writeSeedState(seed, new Uint8Array([9]));
    expect(await load(anchor, seedSlot + 3)).toBeNull();
    expect(loadOtherState).not.toHaveBeenCalled();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.seedStateMismatch]);
  });

  it("rejects a seed state that the head chain does not go through when finalized is too far to replay", async () => {
    const warn = vi.spyOn(logger, LogLevel.warn);
    // A is an ancestor of the head B, but B sits at the seed epoch start, so a checkpoint state of A at that epoch
    // cannot be the pre-state of B
    const seedEpoch = MAX_EPOCH_TO_PROCESS + 2;
    const headSlot = computeStartSlotAtEpoch(seedEpoch);
    const data = snapshot(headSlot + 1);
    data.nodes[1] = {...data.nodes[1], slot: headSlot};
    data.voteNextSlots.fill(headSlot);
    await write({seedState: {epoch: seedEpoch, root: rootA, bytesHash: rootA}}, data);
    expect(await load(anchorState(), headSlot + 2)).toBeNull();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.headNotFromSeedState]);
  });

  it("replays from the finalized state when the head chain does not go through the seed state", async () => {
    // The seed is on C, a fork that lost the votes, but the head B is close enough to finalized to replay
    const rootC = root(0xc);
    hotBlocks.set(rootC, block(finalizedSlot + 1, rootA, root(0xc1)));
    const data = snapshot();
    data.nodes.push({
      ...generateProtoBlock({slot: finalizedSlot + 1, blockRoot: rootC, parentRoot: rootA, ...checkpoints}),
      parent: 0,
    });
    await write({seedState: {epoch: 2, root: rootC, bytesHash: rootC}}, data);
    const restored = await load();
    expect(restored?.head.blockRoot).toBe(rootB);
    expect(restored?.checkpointStates).toEqual([]);
  });

  it("rejects a snapshot with a usable seed state when its finalized block does not descend from the anchor", async () => {
    const warn = vi.spyOn(logger, LogLevel.warn);
    const seedEpoch = MAX_EPOCH_TO_PROCESS + 2;
    const seedSlot = computeStartSlotAtEpoch(seedEpoch);
    const data = snapshot(seedSlot + 2);
    data.nodes[1] = {...data.nodes[1], slot: seedSlot};
    data.voteNextSlots.fill(seedSlot);
    const seedBytes = new Uint8Array([1, 2, 3]);
    const seed = {epoch: seedEpoch, root: rootB, bytesHash: hashSeedStateBytes(seedBytes)};
    await store.writeSeedState(seed, seedBytes);
    await write({seedState: seed}, data);
    const loadWithSeed = (anchor: IBeaconStateView) => {
      anchor.loadOtherState = () => state({slot: seedSlot, stateRoot: stateRootB, epoch: seedEpoch, rootHex: rootB});
      return load(anchor, seedSlot + 3);
    };

    // anchor Z (epoch 0) <- A
    const rootZ = root(0x1);
    hotBlocks.set(rootA, block(finalizedSlot, rootZ, root(0xa1)));
    expect((await loadWithSeed(anchorState({epoch: 0, rootHex: rootZ, blockSlot: 0})))?.head.blockRoot).toBe(rootB);
    // A checkpoint synced anchor of another chain
    expect(await loadWithSeed(anchorState({epoch: 0, rootHex: root(0xd), blockSlot: 0}))).toBeNull();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.finalizedNotFromAnchor]);
  });

  it("falls back to the older generation when the seed state of the newest one is missing", async () => {
    const warn = vi.spyOn(logger, LogLevel.warn);
    await write({generation: 1}, snapshot(finalizedSlot + 2));
    const seedEpoch = MAX_EPOCH_TO_PROCESS + 2;
    const headSlot = computeStartSlotAtEpoch(seedEpoch) + 1;
    const data = snapshot(headSlot + 1);
    data.nodes[1] = {...data.nodes[1], slot: headSlot};
    data.voteNextSlots.fill(headSlot);
    await write({generation: 2, seedState: {epoch: seedEpoch, root: rootA, bytesHash: rootA}}, data);
    expect((await load(anchorState(), headSlot + 2))?.snapshot.currentSlot).toBe(finalizedSlot + 2);
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.noSeedState]);
  });

  it("replays archived blocks from an older anchor to the snapshot's finalized state", async () => {
    // anchor Z (epoch 0) <- Y (archived) <- A (finalized, still in the hot DB) <- B
    const rootZ = root(0x1);
    const rootY = root(0x2);
    hotBlocks.set(rootA, block(finalizedSlot, rootY, root(0xa1)));
    const blockY = block(2, rootZ, root(0xa2));
    db.blockArchive.getByRoot = vi.fn(async (key: Uint8Array) => (toHex(key) === rootY ? blockY : null));
    // Y is still a node, as when the snapshot is taken between archiving and pruning, but only in the archive
    const data = snapshot();
    data.nodes.unshift({
      ...generateProtoBlock({slot: 2, blockRoot: rootY, parentRoot: rootZ, ...checkpoints}),
      parent: undefined,
    });
    data.nodes[1] = {...data.nodes[1], parentRoot: rootY, parent: 0};
    data.nodes[2] = {...data.nodes[2], parent: 1};
    data.voteNextIndices.fill(2);
    await write({}, data);
    const anchor = (): IBeaconStateView => anchorState({epoch: 0, rootHex: rootZ, blockSlot: 0});

    const good = anchor();
    const restored = await load(good);
    if (restored === null) throw Error("not restored");

    expect(replayed).toEqual([2, finalizedSlot, finalizedSlot + 1]);
    expect(liveStates).toEqual(
      new Set([good, restored.headState, ...restored.checkpointStates.map(({state}) => state)])
    );
    expect(restored.checkpointStates.map(({state}) => state.slot)).toEqual([finalizedSlot]);
    expect(toHex(restored.headState.hashTreeRoot())).toBe(stateRootB);

    // A replayed archived block whose post-state root differs from the block's rejects the snapshot
    const warn = vi.spyOn(logger, LogLevel.warn);
    liveStates.clear();
    const bad = anchor();
    const transition = bad.stateTransition.bind(bad);
    bad.stateTransition = (input, opts, modules) =>
      Object.assign(transition(input, opts, modules), {hashTreeRoot: () => Buffer.alloc(32, 0)});
    expect(await load(bad)).toBeNull();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.replayFailed]);
    expect(liveStates).toEqual(new Set([bad]));
  });
});
