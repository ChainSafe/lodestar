import {mkdtemp, rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {config as chainConfig} from "@lodestar/config/default";
import {ForkChoiceSnapshot, PayloadStatus, encodeForkChoiceSnapshot} from "@lodestar/fork-choice";
import {testLogger} from "@lodestar/logger/test-utils";
import {ACTIVE_PRESET, SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateView, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {SignedBeaconBlock, ssz} from "@lodestar/types";
import {LogLevel, fromHex, toHex} from "@lodestar/utils";
import {
  ForkChoiceRestoreResult,
  RestoredForkChoice,
  loadPersistedForkChoice,
} from "../../../../src/chain/forkChoice/loadPersistedForkChoice.js";
import {ForkChoiceSnapshotMeta, ForkChoiceSnapshotStore} from "../../../../src/chain/forkChoice/snapshotStore.js";
import {MAX_EPOCH_TO_PROCESS} from "../../../../src/chain/regen/regen.js";
import {CPStateDatastore, datastoreKeyToCheckpoint} from "../../../../src/chain/stateCache/datastore/index.js";
import {MockedBeaconDb, getMockedBeaconDb} from "../../../mocks/mockedBeaconDb.js";
import {getTestDatastore} from "../../../utils/chain/stateCache/datastore.js";
import {generateProtoBlock} from "../../../utils/typeGenerator.js";

describe("loadPersistedForkChoice", () => {
  const logger = testLogger();
  const genesisValidatorsRoot = Buffer.alloc(32, 1);
  const config = createBeaconConfig(chainConfig, genesisValidatorsRoot);
  const root = (n: number): string => toHex(Buffer.alloc(32, n));
  const rootA = root(0xa);
  const rootB = root(0xb);
  const stateRootA = root(0xa1);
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
  let cpStateDatastore: CPStateDatastore;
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
    cpStateDatastore = getTestDatastore(new Map());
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
        {
          ...generateProtoBlock({slot: finalizedSlot, blockRoot: rootA, stateRoot: stateRootA, ...checkpoints}),
          parent: undefined,
        },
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
      cpStateDatastore,
      db,
      anchorState: anchor,
      currentSlot,
      logger,
      metrics: null,
    });

  /** Persist a checkpoint state, whose bytes are its epoch only */
  const persistState = (epoch: number, rootHex: string, stateRoot = root(epoch)) =>
    cpStateDatastore.write({epoch, root: fromHex(rootHex)}, fromHex(stateRoot), Uint8Array.of(epoch));

  const persistedEpochs = (restored: RestoredForkChoice | null): [number, string][] | undefined =>
    restored?.persistedStateKeys.map((key) => {
      const checkpoint = datastoreKeyToCheckpoint(key);
      return [checkpoint.epoch, toHex(checkpoint.root)];
    });

  /** An anchor that loads the states written by `persistState()`, with their epoch as state root */
  function anchorLoadingStates(opts: Parameters<typeof anchorState>[0] = {}): IBeaconStateView {
    return Object.assign(anchorState(opts), {
      loadOtherState: ([epoch]: Uint8Array) =>
        state({slot: computeStartSlotAtEpoch(epoch), stateRoot: root(epoch), epoch}),
    });
  }

  /** Extend the snapshot with a chain of blocks on top of B that every validator votes for */
  function extend(data: ForkChoiceSnapshot, blocks: {slot: number; blockRoot: string}[]): void {
    for (const {slot, blockRoot} of blocks) {
      const parent = data.nodes.length - 1;
      const parentRoot = data.nodes[parent].blockRoot;
      hotBlocks.set(blockRoot, block(slot, parentRoot, stateRootB));
      data.nodes.push({
        ...generateProtoBlock({slot, blockRoot, parentRoot, stateRoot: stateRootB, ...checkpoints}),
        parent,
      });
      data.currentSlot = slot + 1;
    }
    data.voteNextIndices.fill(data.nodes.length - 1);
    data.voteNextSlots.fill(data.currentSlot - 1);
  }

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
    expect(toHex(restored?.headState.hashTreeRoot() ?? new Uint8Array())).toBe(stateRootB);
    expect(restored?.checkpointStates).toEqual([]);
    expect(replayed).toEqual([finalizedSlot + 1]);
  });

  it("uses a snapshot only once, even if it is not rejected", async () => {
    await write();
    await write({generation: 2});
    expect(await load()).not.toBeNull();
    expect(await store.readAll()).toEqual({snapshots: [], errors: []});
  });

  it("does not use a snapshot that can not be removed", async () => {
    await write();
    store.clear = () => Promise.reject(Error("read-only file system"));
    expect(await load()).toBeNull();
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

  it("reads a Gloas block once for all its nodes", async () => {
    const data = snapshot();
    const gloasNode = {
      ...data.nodes[1],
      parentBlockHash: root(0xe),
      payloadStatus: PayloadStatus.PENDING,
    };
    data.nodes[1] = gloasNode;
    data.nodes.push({...gloasNode, payloadStatus: PayloadStatus.EMPTY, parent: 1});
    await write({}, data);
    expect(await load()).not.toBeNull();
    expect(db.block.has).toHaveBeenCalledTimes(1);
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
    await write();
    expect(await load(anchorState({epoch: 1, rootHex: root(0xd)}))).toBeNull();
    expect(rejections(warn)).toEqual([
      ForkChoiceRestoreResult.finalizedNotFromAnchor,
      ForkChoiceRestoreResult.finalizedNotFromAnchor,
    ]);
  });

  it.each(["justified", "unrealizedJustified"] as const)(
    "rejects a snapshot whose %s block was left out",
    async (name) => {
      const warn = vi.spyOn(logger, LogLevel.warn);
      const data = snapshot();
      data[name] = {...data[name], checkpoint: {epoch: 2, root: fromHex(root(0xc)), rootHex: root(0xc)}};
      await write({}, data);
      expect(await load()).toBeNull();
      expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.missingJustifiedNode]);
    }
  );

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

  it("returns the state of every checkpoint between the finalized state and the head", async () => {
    // A <- B <- C, at the first slot of epoch 2 <- D and E, each after skipping the first slot of its epoch
    const [rootC, rootD, rootE] = [root(0xc), root(0xd), root(0xe)];
    const slotC = computeStartSlotAtEpoch(2);
    const slotD = computeStartSlotAtEpoch(3) + 1;
    const slotE = computeStartSlotAtEpoch(4) + 1;
    const data = snapshot();
    extend(data, [
      {slot: slotC, blockRoot: rootC},
      {slot: slotD, blockRoot: rootD},
      {slot: slotE, blockRoot: rootE},
    ]);
    await write({}, data);
    // Rebuilding them from the finalized state takes precedence over a newer persisted one
    await persistState(4, rootD);

    const anchor = anchorState();
    const restored = await load(anchor, slotE + 2);
    if (restored === null) throw Error("not restored");

    expect(replayed).toEqual([finalizedSlot + 1, slotC, slotD, slotE]);
    expect(liveStates).toEqual(
      new Set([anchor, restored.headState, ...restored.checkpointStates.map(({state}) => state)])
    );
    expect(
      restored.checkpointStates.map(({checkpoint, state}) => [checkpoint.epoch, toHex(checkpoint.root), state.slot])
    ).toEqual([
      [2, rootC, slotC],
      [3, rootC, computeStartSlotAtEpoch(3)],
      [4, rootD, computeStartSlotAtEpoch(4)],
    ]);

    // A rejected snapshot leaves nothing behind for the start from the anchor
    hotBlocks.set(rootE, block(slotE, rootD, root(0xff)));
    liveStates = new Set([anchor]);
    await write({}, data);
    expect(await load(anchor, slotE + 2)).toBeNull();
    expect(liveStates).toEqual(new Set([anchor]));
  });

  it("replays from the newest persisted state of the head chain when finalized is too far to replay", async () => {
    const warn = vi.spyOn(logger, LogLevel.warn);
    // B <- C, MAX_EPOCH_TO_PROCESS + 3 epochs later, and a fork F of B
    const [rootC, rootF] = [root(0xc), root(0xf)];
    const headEpoch = MAX_EPOCH_TO_PROCESS + 4;
    const headSlot = computeStartSlotAtEpoch(headEpoch) + 1;
    const data = snapshot();
    data.nodes.push({
      ...generateProtoBlock({slot: headSlot, blockRoot: rootF, parentRoot: rootB, ...checkpoints}),
      parent: 1,
    });
    hotBlocks.set(rootF, block(headSlot, rootB, root(0xf1)));
    hotBlocks.set(rootC, block(headSlot, rootB, stateRootB));
    data.nodes.push({
      ...generateProtoBlock({
        slot: headSlot,
        blockRoot: rootC,
        parentRoot: rootB,
        stateRoot: stateRootB,
        ...checkpoints,
      }),
      parent: 1,
    });
    data.currentSlot = headSlot + 1;
    data.voteNextIndices.fill(3);
    data.voteNextSlots.fill(headSlot);
    await write({}, data);
    const epochs = [2, headEpoch - 2, headEpoch - 1];
    for (const epoch of epochs) await persistState(epoch, rootB);

    const anchor = anchorLoadingStates();
    const restored = await load(anchor, headSlot + 2);
    if (restored === null) throw Error("not restored");

    expect(restored.head.blockRoot).toBe(rootC);
    expect(restored.checkpointStates.map(({checkpoint}) => checkpoint.epoch)).toEqual([headEpoch - 1, headEpoch]);
    // The older ones are left on disk
    expect(persistedEpochs(restored)).toEqual(epochs.map((epoch) => [epoch, rootB]));
    expect(liveStates).toEqual(
      new Set([anchor, restored.headState, ...restored.checkpointStates.map(({state}) => state)])
    );

    // A state that does not match its recorded root is skipped
    const {loadOtherState} = anchor;
    anchor.loadOtherState = (bytes, ...args) =>
      loadOtherState(bytes[0] === headEpoch - 1 ? Uint8Array.of(0xff) : bytes, ...args);
    liveStates = new Set([anchor]);
    await write({}, data);
    const fromOlder = await load(anchor, headSlot + 2);
    expect(fromOlder?.checkpointStates.map(({checkpoint}) => checkpoint.epoch)).toEqual([
      headEpoch - 2,
      headEpoch - 1,
      headEpoch,
    ]);
    // Its file must not replace the rebuilt state
    expect(persistedEpochs(fromOlder)?.map(([epoch]) => epoch)).toEqual([2, headEpoch - 2]);
    expect(liveStates).toEqual(
      new Set([anchor, fromOlder?.headState, ...(fromOlder?.checkpointStates ?? []).map(({state}) => state)])
    );

    // A wrong state fails the head state root, and is released
    hotBlocks.set(rootC, block(headSlot, rootB, root(0xff)));
    liveStates = new Set([anchor]);
    await write({}, data);
    expect(await load(anchor, headSlot + 2)).toBeNull();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.replayFailed]);
    expect(liveStates).toEqual(new Set([anchor]));
  });

  it("rejects a snapshot whose head chain does not go through any persisted state in reach", async () => {
    const warn = vi.spyOn(logger, LogLevel.warn);
    const headEpoch = MAX_EPOCH_TO_PROCESS + 3;
    const headSlot = computeStartSlotAtEpoch(headEpoch);
    const data = snapshot(headSlot + 1);
    data.nodes[1] = {...data.nodes[1], slot: headSlot};
    data.voteNextSlots.fill(headSlot);
    await write({}, data);
    // B sits at the start of the epoch, so a state of its parent A at that epoch is not a pre-state of B
    await persistState(headEpoch, rootA);
    await persistState(2, rootA);
    expect(await load(anchorLoadingStates(), headSlot + 2)).toBeNull();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.tooFarToRegen]);
  });

  it("only takes over persisted states that an imported block confirms", async () => {
    const rootC = root(0xc);
    const data = snapshot();
    extend(data, [{slot: computeStartSlotAtEpoch(3), blockRoot: rootC}]);
    await write({}, data);
    await persistState(0, rootA); // before finalized
    await persistState(1, rootA, stateRootA); // post-state of A
    await persistState(1, rootA); // not the post-state of A
    await persistState(2, rootB); // C was applied on top of it
    await persistState(2, root(0xd)); // unknown block
    await persistState(3, rootC, stateRootB); // post-state of C
    await persistState(4, rootC); // no block on top of it

    const restored = await load(anchorState(), data.currentSlot + 1);
    expect(persistedEpochs(restored)).toEqual([
      [1, rootA],
      [2, rootB],
      [3, rootC],
    ]);
  });

  it("rejects a snapshot with a usable persisted state when its finalized block does not descend from the anchor", async () => {
    const warn = vi.spyOn(logger, LogLevel.warn);
    const headEpoch = MAX_EPOCH_TO_PROCESS + 2;
    const headSlot = computeStartSlotAtEpoch(headEpoch);
    const data = snapshot(headSlot + 2);
    data.nodes[1] = {...data.nodes[1], slot: headSlot, stateRoot: root(headEpoch)};
    data.voteNextSlots.fill(headSlot);
    await write({}, data);
    await persistState(headEpoch, rootB);

    // anchor Z (epoch 0) <- A
    const rootZ = root(0x1);
    hotBlocks.set(rootA, block(finalizedSlot, rootZ, root(0xa1)));
    const fromZ = anchorLoadingStates({epoch: 0, rootHex: rootZ, blockSlot: 0});
    expect((await load(fromZ, headSlot + 3))?.head.blockRoot).toBe(rootB);
    // A checkpoint synced anchor of another chain
    const fromOther = anchorLoadingStates({epoch: 0, rootHex: root(0xd), blockSlot: 0});
    await write({}, data);
    expect(await load(fromOther, headSlot + 3)).toBeNull();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.finalizedNotFromAnchor]);
  });

  it("falls back to the older generation when the head of the newest one cannot be replayed", async () => {
    const warn = vi.spyOn(logger, LogLevel.warn);
    await write({generation: 1}, snapshot(finalizedSlot + 2));
    const headSlot = computeStartSlotAtEpoch(MAX_EPOCH_TO_PROCESS + 2) + 1;
    const data = snapshot(headSlot + 1);
    data.nodes[1] = {...data.nodes[1], slot: headSlot};
    data.voteNextSlots.fill(headSlot);
    await write({generation: 2}, data);
    expect((await load(anchorState(), headSlot + 2))?.snapshot.currentSlot).toBe(finalizedSlot + 2);
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.tooFarToRegen]);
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
    await write({}, data);
    expect(await load(bad)).toBeNull();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.replayFailed]);
    expect(liveStates).toEqual(new Set([bad]));

    bad.stateTransition = () => {
      throw Error("invalid block");
    };
    await write({}, data);
    expect(await load(bad)).toBeNull();
    expect(liveStates).toEqual(new Set([bad]));
  });
});
