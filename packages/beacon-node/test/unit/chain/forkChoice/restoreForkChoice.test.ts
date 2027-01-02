import {generateKeyPair} from "@libp2p/crypto/keys";
import {MockInstance, afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {BeaconConfig, createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {ExecutionStatus, ForkChoiceSnapshot, ProtoBlock} from "@lodestar/fork-choice";
import {testLogger} from "@lodestar/logger/test-utils";
import {SecretKey} from "@lodestar/native/blst";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {
  DataAvailabilityStatus,
  ExecutionPayloadStatus,
  IBeaconStateView,
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
  createBeaconStateView,
  getBlockProposerSignatureSet,
  getRandaoRevealSignatureSet,
} from "@lodestar/state-transition";
import {phase0, ssz} from "@lodestar/types";
import {fromHex, toHex, toRootHex} from "@lodestar/utils";
import {BlockInputPreData, BlockInputSource} from "../../../../src/chain/blocks/blockInput/index.js";
import {RestoredForkChoice, loadPersistedForkChoice} from "../../../../src/chain/forkChoice/loadPersistedForkChoice.js";
import {ForkChoiceSnapshotStore} from "../../../../src/chain/forkChoice/snapshotStore.js";
import {BeaconChain} from "../../../../src/chain/index.js";
import {defaultChainOptions} from "../../../../src/chain/options.js";
import {RegenCaller} from "../../../../src/chain/regen/interface.js";
import {MAX_EPOCH_TO_PROCESS} from "../../../../src/chain/regen/regen.js";
import {FileCPStateDatastore} from "../../../../src/chain/stateCache/datastore/file.js";
import {
  DatastoreKey,
  datastoreKeyToCheckpoint,
  datastoreKeyToStateRoot,
} from "../../../../src/chain/stateCache/datastore/index.js";
import {DEFAULT_MAX_CP_STATE_EPOCHS_IN_MEMORY} from "../../../../src/chain/stateCache/persistentCheckpointsCache.js";
import {BeaconDb} from "../../../../src/db/index.js";
import {ExecutionEngineDisabled} from "../../../../src/execution/index.js";
import {ClockEvent} from "../../../../src/util/clock.js";
import {getStateSlotFromBytes} from "../../../../src/util/multifork.js";
import {ClockStopped} from "../../../mocks/clock.js";
import {startIsolatedTmpBeaconDb} from "../../../utils/db.js";
import {generateState} from "../../../utils/state.js";

describe("chain restored from a persisted fork choice", () => {
  const chainConfig = getConfig(ForkName.phase0);
  let db: BeaconDb;
  let dataDir: string;
  let closeDb: () => Promise<void>;

  beforeEach(async () => {
    ({db, dataDir, close: closeDb} = await startIsolatedTmpBeaconDb(chainConfig, "lodestar-restore-fork-choice-"));
  });

  afterEach(async () => {
    await closeDb();
  });

  async function createChain(
    config: BeaconConfig,
    anchorState: IBeaconStateView,
    clock: ClockStopped,
    restoredForkChoice: RestoredForkChoice | null = null
  ): Promise<BeaconChain> {
    return new BeaconChain(
      {
        ...defaultChainOptions,
        blsVerifyAllMainThread: true,
        disableArchiveOnCheckpoint: true,
        disableLightClientServer: true,
        disableOnBlockError: true,
        disablePrepareNextSlot: true,
      },
      {
        privateKey: await generateKeyPair("secp256k1"),
        config,
        pubkeyCache,
        db,
        dataDir,
        dbName: ".",
        logger: testLogger(),
        processShutdownCallback: () => {},
        clock,
        metrics: null,
        validatorMonitor: null,
        anchorState,
        isAnchorStateFinalized: true,
        earliestAvailableSlot: 0,
        executionEngine: new ExecutionEngineDisabled(),
        restoredForkChoice,
      }
    );
  }

  const checkpointSlot = 2 * SLOTS_PER_EPOCH;
  const checkpointEpoch = 2;

  /**
   * Import a block at each slot, shut down, and restore the chain from disk. `beforeStart` runs between validating the
   * persisted fork choice and creating the chain from it, `duringInit` once `chain.init()` runs.
   */
  async function restartAfter(
    slots: number[],
    {
      editSnapshot,
      beforeStart,
      duringInit,
    }: {
      editSnapshot?: (snapshot: ForkChoiceSnapshot) => void;
      beforeStart?: (clock: ClockStopped, restored: RestoredForkChoice | null) => void;
      duringInit?: (clock: ClockStopped) => void;
    } = {}
  ): Promise<{chain: BeaconChain; roots: Map<number, string>; clock: ClockStopped}> {
    const genesisState = generateState({slot: 0}, chainConfig, true);
    genesisState.genesisTime = 0;
    const config = createBeaconConfig(chainConfig, genesisState.genesisValidatorsRoot);
    const anchorState = createBeaconStateView({
      nativeStateTransition: true,
      config,
      stateBytes: genesisState.serialize(),
    });
    const clock = new ClockStopped(0);
    // Late enough in each slot to persist checkpoint states right away
    clock.setMsIntoSlot(config.SLOT_DURATION_MS);
    const headSlot = slots.at(-1) ?? 0;

    const cpStateDatastore = new FileCPStateDatastore(dataDir);
    const roots = new Map([[0, toRootHex(anchorState.computeAnchorCheckpoint().checkpoint.root)]]);
    const chain = await createChain(config, anchorState, clock);
    try {
      for (const slot of slots) {
        const headState = chain.getHeadState();
        for (let epoch = computeEpochAtSlot(headState.slot) + 1; computeStartSlotAtEpoch(epoch) <= slot; epoch++) {
          // As done ahead of each epoch by the next slot preparation
          await chain.regen.getBlockSlotState(
            chain.forkChoice.getHead(),
            computeStartSlotAtEpoch(epoch),
            {dontTransferCache: true},
            RegenCaller.precomputeEpoch
          );
        }
        const blockInput = buildBlockInput(config, headState, slot);
        roots.set(slot, blockInput.blockRootHex);
        clock.setSlot(slot);
        clock.emit(ClockEvent.slot, slot);
        await chain.processBlock(blockInput);
      }
      const lastPersistedEpoch = computeEpochAtSlot(headSlot) - DEFAULT_MAX_CP_STATE_EPOCHS_IN_MEMORY;
      if (lastPersistedEpoch >= 0) {
        await vi.waitFor(async () => {
          const epochs = (await cpStateDatastore.readKeys()).map((key) => datastoreKeyToCheckpoint(key).epoch);
          expect(epochs).toContain(lastPersistedEpoch);
        });
      }
      await chain.persistToDisk();
    } finally {
      await chain.close();
    }

    const restored = await loadPersistedForkChoice({
      config,
      forkChoiceOpts: {},
      store: new ForkChoiceSnapshotStore(dataDir),
      cpStateDatastore,
      db,
      anchorState,
      currentSlot: headSlot,
      logger: testLogger(),
      metrics: null,
    });
    expect(restored?.head.blockRoot).toBe(roots.get(headSlot));
    if (restored) editSnapshot?.(restored.snapshot);

    beforeStart?.(clock, restored);
    const restarted = await createChain(config, anchorState, clock, restored);
    const initialized = restarted.init();
    duringInit?.(clock);
    await initialized;
    return {chain: restarted, roots, clock};
  }

  /** Pre-state of a block that forks off the restored chain after the block at `parentSlot` */
  async function getForkPreState(
    chain: BeaconChain,
    roots: Map<number, string>,
    parentSlot: number
  ): Promise<IBeaconStateView> {
    const block = ssz.phase0.BeaconBlock.defaultValue();
    block.slot = parentSlot + 1;
    block.parentRoot = fromHex(roots.get(parentSlot) ?? "");
    return chain.regen.getPreState(block, {dontTransferCache: true}, RegenCaller.processBlocksInEpoch);
  }

  for (const reorgedParentSlot of [checkpointSlot + 1, checkpointSlot + SLOTS_PER_EPOCH + 1]) {
    it(`keeps the states to replay from once finality prunes their ancestors, head slot ${reorgedParentSlot + 1}`, async () => {
      const {chain, roots} = await restartAfter([
        SLOTS_PER_EPOCH - 1,
        checkpointSlot,
        reorgedParentSlot,
        reorgedParentSlot + 1,
      ]);
      try {
        const rootHex = roots.get(checkpointSlot) ?? "";
        chain.forkChoice.prune(rootHex);

        const preState = await getForkPreState(chain, roots, reorgedParentSlot);
        expect(preState.latestBlockHeader.slot).toBe(reorgedParentSlot);

        const checkpoint = {epoch: checkpointEpoch, root: fromHex(rootHex), rootHex};
        const checkpointState = (await chain.getStateOrBytesByCheckpoint(checkpoint))?.state;
        expect(checkpointState).toMatchObject({slot: checkpointSlot});
      } finally {
        await chain.close();
      }
    });
  }

  it("only persists a restored fork choice again once new votes advanced finality", async () => {
    const headSlot = 2;
    const pulledUpEpoch = 1;
    const {chain, clock} = await restartAfter([1, headSlot], {
      editSnapshot: (snapshot) => {
        // Finalized by votes the last run already had, the next epoch realizes it without any new one
        snapshot.unrealizedFinalized = {...snapshot.unrealizedFinalized, epoch: pulledUpEpoch};
      },
    });
    const store = new ForkChoiceSnapshotStore(dataDir);
    const readSnapshots = async (): Promise<unknown[]> => (await store.readAll()).snapshots;
    const finalized = chain.forkChoice.getFinalizedCheckpoint();
    const getFinalized = vi.spyOn(chain.forkChoice, "getFinalizedCheckpoint");
    const setHeadStatus = (executionStatus: ExecutionStatus): ProtoBlock =>
      Object.assign(chain.forkChoice.getHead(), {executionStatus}) as ProtoBlock;
    try {
      clock.setSlot(headSlot + 1);
      clock.emit(ClockEvent.slot, headSlot + 1);
      await chain.processBlock(buildBlockInput(chain.config, chain.getHeadState(), headSlot + 1));
      expect(chain.forkChoice.getHead().slot).toBe(headSlot + 1);
      setHeadStatus(ExecutionStatus.Valid);
      await chain.persistToDisk();
      expect(await readSnapshots(), "persisted a new head without finality").toEqual([]);

      getFinalized.mockReturnValue({...finalized, epoch: pulledUpEpoch});
      await chain.persistToDisk();
      expect(await readSnapshots(), "persisted after finality without new votes").toEqual([]);

      getFinalized.mockReturnValue({...finalized, epoch: pulledUpEpoch + 1});
      setHeadStatus(ExecutionStatus.Syncing);
      await chain.persistToDisk();
      expect(await readSnapshots(), "persisted an unvalidated head").toEqual([]);

      setHeadStatus(ExecutionStatus.Valid);
      await chain.persistToDisk();
      expect(await readSnapshots()).toHaveLength(1);
    } finally {
      getFinalized.mockRestore();
      await chain.close();
    }
  });

  describe("when the next epoch moves the head to another branch", () => {
    const headSlot = 2;
    const forkRoot = toRootHex(Buffer.alloc(32, 0xf));
    /** Add a fork of the block at slot 1 and justify it, which the next epoch realizes */
    const justifyFork = (snapshot: ForkChoiceSnapshot): void => {
      const headIndex = snapshot.nodes.length - 1;
      snapshot.nodes.push({...snapshot.nodes[headIndex], blockRoot: forkRoot, stateRoot: forkRoot});
      snapshot.unrealizedJustified = {
        ...snapshot.unrealizedJustified,
        checkpoint: {epoch: 1, root: fromHex(forkRoot), rootHex: forkRoot},
      };
    };
    const startNextEpoch = (clock: ClockStopped): void => {
      clock.setSlot(SLOTS_PER_EPOCH);
      clock.emit(ClockEvent.slot, SLOTS_PER_EPOCH);
    };

    it("starts from the anchor state if that happens during the restore", async () => {
      const {chain} = await restartAfter([1, headSlot], {editSnapshot: justifyFork, beforeStart: startNextEpoch});
      try {
        expect(chain.forkChoice.getHead().slot).toBe(0);
        expect(chain.getHeadState().slot).toBe(0);
      } finally {
        await chain.close();
      }
    });

    it("catches up with the slots that pass during the initialization in the same epoch", async () => {
      const {chain} = await restartAfter([1, headSlot], {
        duringInit: (clock) => {
          clock.setSlot(headSlot + 1);
          clock.emit(ClockEvent.slot, headSlot + 1);
        },
      });
      try {
        await chain.processBlock(buildBlockInput(chain.config, chain.getHeadState(), headSlot + 1));
        expect(chain.forkChoice.getHead().slot).toBe(headSlot + 1);
      } finally {
        await chain.close();
      }
    });

    it("keeps the head and its state until the chain is initialized", async () => {
      const {chain, roots, clock} = await restartAfter([1, headSlot], {
        editSnapshot: justifyFork,
        duringInit: startNextEpoch,
      });
      try {
        expect(chain.forkChoice.getHead().blockRoot).toBe(roots.get(headSlot));
        expect(chain.getHeadState().slot).toBe(headSlot);

        clock.setSlot(SLOTS_PER_EPOCH + 1);
        clock.emit(ClockEvent.slot, SLOTS_PER_EPOCH + 1);
        expect(chain.forkChoice.getHead().blockRoot).toBe(forkRoot);
      } finally {
        await chain.close();
      }
    });
  });

  describe("when the restored head is no longer the head", () => {
    /** Add a child of the newest block, which takes over as head */
    const addHead = ({nodes}: ForkChoiceSnapshot): void => {
      const parent = nodes.length - 1;
      const {slot, blockRoot} = nodes[parent];
      nodes.push({
        ...nodes[parent],
        slot: slot + 1,
        parent,
        parentRoot: blockRoot,
        blockRoot: toRootHex(Buffer.alloc(32, 0xf)),
      });
    };

    it("releases the restored states", async () => {
      const releases: MockInstance[] = [];
      const {chain} = await restartAfter([1, SLOTS_PER_EPOCH + 1], {
        editSnapshot: addHead,
        beforeStart: (_, restored) => {
          const states = restored ? [restored.headState, ...restored.checkpointStates.map(({state}) => state)] : [];
          releases.push(...states.map((state) => vi.spyOn(state, "release")));
        },
      });
      try {
        expect(releases).toHaveLength(2);
        for (const [i, release] of releases.entries()) {
          expect(release, `state ${i} not released once`).toHaveBeenCalledOnce();
        }
        expect(chain.forkChoice.getHead().slot).toBe(0);
      } finally {
        await chain.close();
      }
    });

    it("keeps the anchor state if it was the restored head state", async () => {
      let releaseHeadState: MockInstance | undefined;
      const {chain} = await restartAfter([], {
        editSnapshot: addHead,
        beforeStart: (_, restored) => {
          if (restored) releaseHeadState = vi.spyOn(restored.headState, "release");
        },
      });
      try {
        expect(releaseHeadState).toBeDefined();
        expect(releaseHeadState).not.toHaveBeenCalled();
        expect(chain.forkChoice.getHead().slot).toBe(0);
      } finally {
        await chain.close();
      }
    });
  });

  it("keeps the checkpoint states between finality and a head too far from it to replay", async () => {
    const headEpoch = MAX_EPOCH_TO_PROCESS + 5;
    const slots = Array.from({length: headEpoch}, (_, i) => computeStartSlotAtEpoch(i + 1));
    const {chain, roots} = await restartAfter([...slots, computeStartSlotAtEpoch(headEpoch) + 1]);
    try {
      for (const [i, slot] of slots.entries()) {
        const rootHex = roots.get(slot) ?? "";
        const state = (await chain.getStateOrBytesByCheckpoint({epoch: i + 1, root: fromHex(rootHex), rootHex}))?.state;
        expect(state, `no state of epoch ${i + 1}`).toBeDefined();
      }

      const persistedRoot = fromHex(roots.get(slots[0]) ?? "");
      const stateBytes = await chain.getPersistedCheckpointState({epoch: 1, root: persistedRoot});
      expect(stateBytes && getStateSlotFromBytes(stateBytes)).toBe(slots[0]);
      expect(await chain.getPersistedCheckpointState({epoch: 2, root: persistedRoot})).toBeNull();

      // More than MAX_EPOCH_TO_PROCESS epochs before the head and after the finalized state
      const forkParentSlot = slots[MAX_EPOCH_TO_PROCESS];
      const preState = await getForkPreState(chain, roots, forkParentSlot);
      expect(preState.latestBlockHeader.slot).toBe(forkParentSlot);
    } finally {
      await chain.close();
    }
  });

  it("does not serve a corrupt checkpoint state of the last run", async () => {
    const headEpoch = MAX_EPOCH_TO_PROCESS + 5;
    const slots = Array.from({length: headEpoch}, (_, i) => computeStartSlotAtEpoch(i + 1));
    const {chain} = await restartAfter([...slots, computeStartSlotAtEpoch(headEpoch) + 1]);
    try {
      const datastore = new FileCPStateDatastore(dataDir);
      const keys = (await datastore.readKeys()).sort(
        (a, b) => datastoreKeyToCheckpoint(b).epoch - datastoreKeyToCheckpoint(a).epoch
      );
      const corrupt = async (key: DatastoreKey): Promise<Uint8Array> => {
        const stateBytes = await datastore.read(key);
        const stateRoot = datastoreKeyToStateRoot(key);
        if (stateBytes === null || stateRoot === null) throw Error("No persisted state");
        const corruptBytes = Uint8Array.from(stateBytes);
        corruptBytes[0] ^= 1;
        await datastore.remove(key);
        await datastore.write(datastoreKeyToCheckpoint(key), stateRoot, corruptBytes);
        return stateBytes;
      };

      // The newest one is the base of the replay, already verified and in memory
      const newestBytes = await corrupt(keys[0]);
      await corrupt(keys[1]);
      const latestBytes = await chain.getPersistedCheckpointState();
      expect(latestBytes && toHex(latestBytes) === toHex(newestBytes)).toBe(true);
      expect(await chain.getPersistedCheckpointState(datastoreKeyToCheckpoint(keys[1]))).toBeNull();
    } finally {
      await chain.close();
    }
  });
});

function buildBlockInput(config: BeaconConfig, parentState: IBeaconStateView, slot: number): BlockInputPreData {
  const block = buildSignedBlock(config, parentState, slot);
  return BlockInputPreData.createFromBlock({
    block,
    blockRootHex: toRootHex(ssz.phase0.BeaconBlock.hashTreeRoot(block.message)),
    forkName: ForkName.phase0,
    source: BlockInputSource.gossip,
    seenTimestampSec: 0,
    daOutOfRange: false,
  });
}

function buildSignedBlock(config: BeaconConfig, parentState: IBeaconStateView, slot: number): phase0.SignedBeaconBlock {
  const preState = parentState.processSlots(slot, {dontTransferCache: true});
  const block = ssz.phase0.SignedBeaconBlock.defaultValue();
  block.message.slot = slot;
  block.message.proposerIndex = preState.getBeaconProposer(slot);
  block.message.parentRoot = ssz.phase0.BeaconBlockHeader.hashTreeRoot(preState.latestBlockHeader);
  const proposerKey = SecretKey.fromBytes(Buffer.alloc(32, block.message.proposerIndex + 1));
  block.message.body.randaoReveal = proposerKey
    .sign(getRandaoRevealSignatureSet(config, block.message).signingRoot)
    .toBytes();
  block.message.stateRoot = preState
    .stateTransition(
      {block},
      {
        executionPayloadStatus: ExecutionPayloadStatus.valid,
        dataAvailabilityStatus: DataAvailabilityStatus.PreData,
        verifyStateRoot: false,
        verifyProposer: false,
        dontTransferCache: true,
      },
      {}
    )
    .hashTreeRoot();
  block.signature = proposerKey.sign(getBlockProposerSignatureSet(config, block).signingRoot).toBytes();
  return block;
}
