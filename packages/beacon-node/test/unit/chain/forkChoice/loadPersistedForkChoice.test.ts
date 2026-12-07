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
  loadPersistedForkChoice,
} from "../../../../src/chain/forkChoice/loadPersistedForkChoice.js";
import {ForkChoiceSnapshotMeta, ForkChoiceSnapshotStore} from "../../../../src/chain/forkChoice/snapshotStore.js";
import {MAX_EPOCH_TO_PROCESS} from "../../../../src/chain/regen/regen.js";
import {MockedBeaconDb, getMockedBeaconDb} from "../../../mocks/mockedBeaconDb.js";
import {generateProtoBlock} from "../../../utils/typeGenerator.js";

describe("loadPersistedForkChoice", () => {
  const logger = testLogger();
  const genesisValidatorsRoot = Buffer.alloc(32, 1);
  const config = createBeaconConfig(chainConfig, genesisValidatorsRoot);
  const root = (n: number): string => toHex(Buffer.alloc(32, n));
  const rootA = root(0xa);
  const rootB = root(0xb);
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
  let hotBlocks: Set<string>;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), "lodestar-load-fork-choice-"));
    store = new ForkChoiceSnapshotStore(dataDir);
    db = getMockedBeaconDb();
    hotBlocks = new Set([rootB]);
    db.block.has = vi.fn(async (key: Uint8Array) => hotBlocks.has(toHex(key)));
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
      unrealizedFinalized: checkpointA,
      equivocatingIndices: [],
      nodes: [
        {...generateProtoBlock({slot: finalizedSlot, blockRoot: rootA, ...checkpoints}), parent: undefined},
        {
          ...generateProtoBlock({slot: finalizedSlot + 1, blockRoot: rootB, parentRoot: rootA, ...checkpoints}),
          parent: 0,
        },
      ],
      ptcVotes: [],
      voteNextIndices: Uint32Array.of(1, 1),
      voteNextSlots: Uint32Array.of(finalizedSlot + 1, finalizedSlot + 1),
    };
  }

  /** The anchor is a finalized checkpoint state, by default the snapshot's finalized one */
  function anchorState({epoch = 1, rootHex = rootA, blockSlot = finalizedSlot} = {}): IBeaconStateView {
    return {
      slot: computeStartSlotAtEpoch(epoch),
      genesisValidatorsRoot,
      latestBlockHeader: {slot: blockSlot},
      computeAnchorCheckpoint: () => ({checkpoint: {epoch, root: fromHex(rootHex)}}),
    } as unknown as IBeaconStateView;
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

  const load = (state = anchorState(), currentSlot = finalizedSlot + 4) =>
    loadPersistedForkChoice({
      config,
      nativeStateTransition: false,
      store,
      db,
      anchorState: state,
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
    const warn = vi.spyOn(logger, LogLevel.warn);
    await write();
    hotBlocks.clear();
    expect(await load()).toBeNull();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.missingBlock]);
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

  it("rejects a snapshot whose head is too far from the finalized state to regen", async () => {
    const warn = vi.spyOn(logger, LogLevel.warn);
    const farSlot = finalizedSlot + MAX_EPOCH_TO_PROCESS * SLOTS_PER_EPOCH + 1;
    const data = snapshot(farSlot + 1);
    data.nodes[1] = {...data.nodes[1], slot: farSlot};
    data.voteNextSlots.fill(farSlot);
    await write({}, data);
    expect(await load(anchorState(), farSlot + 2)).toBeNull();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.tooFarToRegen]);
  });

  it("rejects a seed state that the head chain does not go through at its epoch start", async () => {
    const warn = vi.spyOn(logger, LogLevel.warn);
    // A is an ancestor of the head B, but B sits at the seed epoch start, so regen would only look for a checkpoint
    // state of A up to the previous epoch
    const headSlot = computeStartSlotAtEpoch(2);
    const data = snapshot(headSlot + 1);
    data.nodes[1] = {...data.nodes[1], slot: headSlot};
    data.voteNextSlots.fill(headSlot);
    await write({seedState: {epoch: 2, root: rootA, stateRoot: rootA}}, data);
    expect(await load(anchorState(), headSlot + 2)).toBeNull();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.headNotFromSeedState]);
  });

  it("falls back to the older generation when the seed state of the newest one is missing", async () => {
    const warn = vi.spyOn(logger, LogLevel.warn);
    await write({generation: 1}, snapshot(finalizedSlot + 2));
    await write({generation: 2, seedState: {epoch: 1, root: rootA, stateRoot: rootA}}, snapshot(finalizedSlot + 3));
    expect((await load())?.snapshot.currentSlot).toBe(finalizedSlot + 2);
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.noSeedState]);
  });

  it("replays archived blocks from an older anchor to the snapshot's finalized state", async () => {
    // anchor Z (epoch 0) <- Y (archived) <- A (finalized, still in the hot DB)
    const rootZ = root(0x1);
    const rootY = root(0x2);
    const block = (slot: number, parentRoot: string, stateRoot: number): SignedBeaconBlock => {
      const signed = ssz.phase0.SignedBeaconBlock.defaultValue();
      signed.message.slot = slot;
      signed.message.parentRoot = fromHex(parentRoot);
      signed.message.stateRoot = Buffer.alloc(32, stateRoot);
      return signed;
    };
    const blockA = block(finalizedSlot, rootY, 0xa1);
    const blockY = block(2, rootZ, 0xa2);
    db.block.get = vi.fn(async (key: Uint8Array) => (toHex(key) === rootA ? blockA : null));
    db.blockArchive.getByRoot = vi.fn(async (key: Uint8Array) => (toHex(key) === rootY ? blockY : null));
    const replayed: number[] = [];
    const stateWith = (slot: number, stateRoot: Uint8Array | null): IBeaconStateView =>
      ({
        ...anchorState({epoch: 0, rootHex: rootZ, blockSlot: 0}),
        slot,
        hashTreeRoot: () => stateRoot,
        stateTransition: ({block: next}: {block: SignedBeaconBlock}) => {
          replayed.push(next.message.slot);
          return stateWith(next.message.slot, next.message.stateRoot);
        },
      }) as unknown as IBeaconStateView;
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

    const restored = await load(stateWith(0, null));

    expect(replayed).toEqual([2, finalizedSlot]);
    expect(restored?.seedState?.slot).toBe(finalizedSlot);

    // A replayed state that does not match the block's state root rejects the snapshot
    const warn = vi.spyOn(logger, LogLevel.warn);
    blockA.message.stateRoot = Buffer.alloc(32, 0xff);
    replayed.length = 0;
    const bad = stateWith(0, null);
    const transition = bad.stateTransition.bind(bad);
    bad.stateTransition = (input, opts, modules) => {
      const next = transition(input, opts, modules);
      return {...next, hashTreeRoot: () => Buffer.alloc(32, 0)} as IBeaconStateView;
    };
    expect(await load(bad)).toBeNull();
    expect(rejections(warn)).toEqual([ForkChoiceRestoreResult.replayFailed]);
  });
});
