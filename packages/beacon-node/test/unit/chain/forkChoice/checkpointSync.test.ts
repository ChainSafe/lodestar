import {describe, expect, it} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {EpochDifference, ExecutionStatus, ProtoBlock, UpdateHeadOpt} from "@lodestar/fork-choice";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName, SLOTS_PER_EPOCH, SLOTS_PER_HISTORICAL_ROOT} from "@lodestar/params";
import {
  BeaconStateView,
  DataAvailabilityStatus,
  IBeaconStateView,
  createBeaconStateView,
} from "@lodestar/state-transition";
import {RootHex, Slot, phase0, ssz} from "@lodestar/types";
import {fromHex, toRootHex} from "@lodestar/utils";
import {ChainEventEmitter} from "../../../../src/chain/emitter.js";
import {initializeForkChoice} from "../../../../src/chain/forkChoice/index.js";
import {createCachedBeaconStateTest} from "../../../utils/cachedBeaconState.js";
import {generateState} from "../../../utils/state.js";

describe.each([
  {name: "proto-array", nativeForkChoice: false},
  {name: "native", nativeForkChoice: true},
])("checkpoint-sync $name fork choice", ({nativeForkChoice}) => {
  const config = getConfig(ForkName.phase0);

  function createState(
    slot: number,
    justifiedCheckpoint = ssz.phase0.Checkpoint.defaultValue(),
    finalizedCheckpoint?: phase0.Checkpoint
  ): BeaconStateView {
    const state = generateState(
      {
        slot,
        latestBlockHeader: {...ssz.phase0.BeaconBlockHeader.defaultValue(), slot},
        currentJustifiedCheckpoint: justifiedCheckpoint,
        ...(finalizedCheckpoint && {previousJustifiedCheckpoint: justifiedCheckpoint, finalizedCheckpoint}),
      },
      config
    );
    state.genesisTime = 0;
    return new BeaconStateView(createCachedBeaconStateTest(state, config));
  }

  function initialize(anchorEpoch = 2, anchorState: IBeaconStateView = createState(anchorEpoch * SLOTS_PER_EPOCH)) {
    const checkpoint = anchorState.computeAnchorCheckpoint().checkpoint;
    const forkChoice = initializeForkChoice(
      config,
      new ChainEventEmitter(),
      anchorState.slot,
      anchorState,
      true,
      {nativeForkChoice},
      (_checkpoint, state) => state.getEffectiveBalanceIncrementsZeroInactive(),
      () => null,
      null
    );
    return {forkChoice, checkpoint};
  }

  function createChild(slot: number, checkpoint: phase0.Checkpoint, votingSource: phase0.Checkpoint) {
    const state = createState(slot, votingSource);
    state.cachedState.blockRoots.set(checkpoint.epoch * SLOTS_PER_EPOCH, checkpoint.root);
    const block = {
      ...ssz.phase0.BeaconBlock.defaultValue(),
      slot,
      parentRoot: checkpoint.root,
      stateRoot: state.hashTreeRoot(),
    };
    return {block, state};
  }

  it.each([0, 2])("initializes justified and finalized to the epoch %i anchor", (anchorEpoch) => {
    const {forkChoice, checkpoint} = initialize(anchorEpoch);
    const expected = {...checkpoint, rootHex: toRootHex(checkpoint.root)};
    expect(forkChoice.getJustifiedCheckpoint()).toEqual(expected);
    expect(forkChoice.getFinalizedCheckpoint()).toEqual(expected);
    expect(forkChoice.getUnrealizedJustifiedCheckpoint()).toEqual(expected);
  });

  it("keeps descendants justified at the anchor eligible after a sync gap", () => {
    const {forkChoice, checkpoint} = initialize();
    const currentSlot = 5 * SLOTS_PER_EPOCH;
    const {block, state} = createChild(currentSlot, checkpoint, checkpoint);
    forkChoice.updateTime(currentSlot);
    forkChoice.onBlock(block, state, 0, 0, currentSlot, ExecutionStatus.PreMerge, DataAvailabilityStatus.PreData);

    expect(forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead}).head.blockRoot).toBe(
      toRootHex(ssz.phase0.BeaconBlock.hashTreeRoot(block))
    );
    expect(forkChoice.getFinalizedCheckpoint().rootHex).toBe(toRootHex(checkpoint.root));
  });

  it.each([1, SLOTS_PER_EPOCH])("does not copy trusted anchor checkpoints into a child %i slots later", (offset) => {
    const {forkChoice, checkpoint} = initialize();
    const currentSlot = 4 * SLOTS_PER_EPOCH;
    const votingSource = {epoch: 1, root: new Uint8Array(32).fill(1)};
    const {block, state} = createChild(2 * SLOTS_PER_EPOCH + offset, checkpoint, votingSource);
    const expected = state.computeUnrealizedCheckpoints();
    forkChoice.updateTime(currentSlot);
    const imported = forkChoice.onBlock(
      block,
      state,
      0,
      0,
      currentSlot,
      ExecutionStatus.PreMerge,
      DataAvailabilityStatus.PreData
    );

    expect(imported.unrealizedJustifiedEpoch).toBe(expected.justifiedCheckpoint.epoch);
    expect(imported.unrealizedJustifiedRoot).toBe(toRootHex(expected.justifiedCheckpoint.root));
    expect(imported.unrealizedFinalizedEpoch).toBe(expected.finalizedCheckpoint.epoch);
    expect(forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead}).head.blockRoot).toBe(
      toRootHex(checkpoint.root)
    );
  });

  it("resolves the previous dependent root of a child in the anchor epoch", () => {
    const anchorState = createState(2 * SLOTS_PER_EPOCH);
    const dependentRoot = new Uint8Array(32).fill(0xaa);
    anchorState.cachedState.blockRoots.set(SLOTS_PER_EPOCH - 1, dependentRoot);
    const {forkChoice, checkpoint} = initialize(2, anchorState);
    const currentSlot = 2 * SLOTS_PER_EPOCH + 6;
    const {block, state} = createChild(currentSlot, checkpoint, checkpoint);
    forkChoice.updateTime(currentSlot);
    const imported = forkChoice.onBlock(
      block,
      state,
      0,
      0,
      currentSlot,
      ExecutionStatus.PreMerge,
      DataAvailabilityStatus.PreData
    );

    expect(forkChoice.getDependentRoot(imported, EpochDifference.previous)).toBe(toRootHex(dependentRoot));
  });

  it("resolves dependent roots below the finalized block across finality advances", () => {
    // Epoch boundary slots 96 and 128 are skipped, so blocks 95 and 127 become checkpoint roots of epochs 3 and 4
    const anchorSlot = 2 * SLOTS_PER_EPOCH;
    const anchorState = createState(anchorSlot);
    const rootAt31 = new Uint8Array(32).fill(0xaa);
    const rootAt63 = new Uint8Array(32).fill(0xbb);
    anchorState.cachedState.blockRoots.set(31, rootAt31);
    anchorState.cachedState.blockRoots.set(63, rootAt63);
    anchorState.cachedState.latestBlockHeader.parentRoot = rootAt63;
    const {forkChoice, checkpoint} = initialize(2, anchorState);

    const blocks = new Map<Slot, ProtoBlock>();
    const anchorBlock = forkChoice.getBlockDefaultStatus(checkpoint.root);
    if (anchorBlock === null) throw Error("No anchor block");
    blocks.set(anchorSlot, anchorBlock);
    const rootOf = (slot: Slot): RootHex => (blocks.get(slot) as ProtoBlock).blockRoot;
    const checkpointOf = (epoch: number, slot: Slot): phase0.Checkpoint => ({epoch, root: fromHex(rootOf(slot))});

    let parentRoot = checkpoint.root;
    const importBlock = (slot: Slot, justified: phase0.Checkpoint, finalized: phase0.Checkpoint): void => {
      const state = createState(slot, justified, finalized);
      let latestSlot = anchorSlot;
      for (let s = anchorSlot; s < slot; s++) {
        if (blocks.has(s)) latestSlot = s;
        state.cachedState.blockRoots.set(s, fromHex(rootOf(latestSlot)));
      }
      const block = {...ssz.phase0.BeaconBlock.defaultValue(), slot, parentRoot, stateRoot: state.hashTreeRoot()};
      forkChoice.updateTime(slot);
      const imported = forkChoice.onBlock(
        block,
        state,
        0,
        0,
        slot,
        ExecutionStatus.PreMerge,
        DataAvailabilityStatus.PreData
      );
      parentRoot = fromHex(imported.blockRoot);
      blocks.set(slot, imported);
    };
    const expectDependentRoots = (
      cases: {slot: Slot; epochDifference: EpochDifference; expected: RootHex}[],
      finalizedSlot: Slot
    ): void => {
      for (const pruned of [false, true]) {
        if (pruned) forkChoice.prune(rootOf(finalizedSlot));
        for (const {slot, epochDifference, expected} of cases) {
          expect(
            forkChoice.getDependentRoot(blocks.get(slot) as ProtoBlock, epochDifference),
            `slot ${slot} epochDifference ${epochDifference} pruned ${pruned}`
          ).toBe(expected);
        }
      }
    };

    const anchorCheckpoint = checkpointOf(2, anchorSlot);
    for (const slot of [95, 100, 127, 130]) {
      importBlock(slot, anchorCheckpoint, anchorCheckpoint);
    }
    importBlock(160, checkpointOf(4, 127), checkpointOf(3, 95));
    expect(forkChoice.getFinalizedCheckpoint().rootHex).toBe(rootOf(95));
    expectDependentRoots(
      [
        {slot: 95, epochDifference: EpochDifference.previous, expected: toRootHex(rootAt31)},
        {slot: 95, epochDifference: EpochDifference.current, expected: toRootHex(rootAt63)},
        {slot: 100, epochDifference: EpochDifference.previous, expected: toRootHex(rootAt63)},
        {slot: 100, epochDifference: EpochDifference.current, expected: rootOf(95)},
        {slot: 130, epochDifference: EpochDifference.previous, expected: rootOf(95)},
        {slot: 130, epochDifference: EpochDifference.current, expected: rootOf(127)},
      ],
      95
    );

    importBlock(192, checkpointOf(5, 160), checkpointOf(4, 127));
    expect(forkChoice.getFinalizedCheckpoint().rootHex).toBe(rootOf(127));
    expectDependentRoots(
      [
        {slot: 127, epochDifference: EpochDifference.previous, expected: toRootHex(rootAt63)},
        {slot: 127, epochDifference: EpochDifference.current, expected: rootOf(95)},
        {slot: 130, epochDifference: EpochDifference.previous, expected: rootOf(95)},
        {slot: 130, epochDifference: EpochDifference.current, expected: rootOf(127)},
        {slot: 160, epochDifference: EpochDifference.previous, expected: rootOf(127)},
        {slot: 192, epochDifference: EpochDifference.previous, expected: rootOf(130)},
      ],
      127
    );
  });

  describe("anchor block not at the first slot of its epoch", () => {
    // Anchor block at slot 70 (epoch 2), anchor state at slot 96: slot 64 is skipped, finalized checkpoint is epoch 3
    const anchorBlockSlot = 2 * SLOTS_PER_EPOCH + 6;
    const anchorStateSlot = 3 * SLOTS_PER_EPOCH;
    const rootAt31 = new Uint8Array(32).fill(0xaa);
    const rootAt63 = new Uint8Array(32).fill(0xbb);

    function initializeOffsetAnchor() {
      const anchorState = createState(anchorStateSlot);
      anchorState.cachedState.blockRoots.set(31, rootAt31);
      anchorState.cachedState.blockRoots.set(63, rootAt63);
      anchorState.cachedState.latestBlockHeader.slot = anchorBlockSlot;
      anchorState.cachedState.latestBlockHeader.stateRoot = new Uint8Array(32).fill(1);
      const {forkChoice, checkpoint} = initialize(undefined, anchorState);
      const anchorBlock = forkChoice.getBlockDefaultStatus(checkpoint.root);
      if (anchorBlock === null) throw Error("No anchor block");
      return {forkChoice, checkpoint, anchorBlock};
    }

    function importChildOfAnchor(
      forkChoice: ReturnType<typeof initialize>["forkChoice"],
      anchorRoot: Uint8Array,
      slot: Slot,
      justified: phase0.Checkpoint,
      finalized: phase0.Checkpoint
    ): ProtoBlock {
      const state = createState(slot, justified, finalized);
      for (let s = anchorBlockSlot; s < slot; s++) {
        state.cachedState.blockRoots.set(s, anchorRoot);
      }
      const block = {
        ...ssz.phase0.BeaconBlock.defaultValue(),
        slot,
        parentRoot: anchorRoot,
        stateRoot: state.hashTreeRoot(),
      };
      forkChoice.updateTime(slot);
      return forkChoice.onBlock(block, state, 0, 0, slot, ExecutionStatus.PreMerge, DataAvailabilityStatus.PreData);
    }

    it("resolves both dependent roots of the anchor block from the anchor state", () => {
      const {forkChoice, checkpoint, anchorBlock} = initializeOffsetAnchor();
      expect(checkpoint.epoch).toBe(3);
      expect(anchorBlock.slot).toBe(anchorBlockSlot);
      expect(forkChoice.getDependentRoot(anchorBlock, EpochDifference.previous)).toBe(toRootHex(rootAt31));
      expect(forkChoice.getDependentRoot(anchorBlock, EpochDifference.current)).toBe(toRootHex(rootAt63));
    });

    it("resolves the previous dependent root of a child in the epoch after the anchor block", () => {
      const {forkChoice, checkpoint} = initializeOffsetAnchor();
      const child = importChildOfAnchor(forkChoice, checkpoint.root, anchorStateSlot + 4, checkpoint, checkpoint);
      // beforeSlot is 64, the start of the anchor block's epoch, so the answer is the block at slot 63
      expect(forkChoice.getDependentRoot(child, EpochDifference.previous)).toBe(toRootHex(rootAt63));
      expect(forkChoice.getDependentRoot(child, EpochDifference.current)).toBe(toRootHex(checkpoint.root));
    });

    it("keeps the record when finality advances to a later epoch with the same root", () => {
      const {forkChoice, checkpoint, anchorBlock} = initializeOffsetAnchor();
      // Slots 71..160 are empty, so the anchor block is also the checkpoint root of epochs 4 and 5
      const child = importChildOfAnchor(
        forkChoice,
        checkpoint.root,
        6 * SLOTS_PER_EPOCH,
        {epoch: 5, root: checkpoint.root},
        {epoch: 4, root: checkpoint.root}
      );
      expect(forkChoice.getFinalizedCheckpoint().epoch).toBe(4);
      expect(forkChoice.getFinalizedCheckpoint().rootHex).toBe(toRootHex(checkpoint.root));
      for (const pruned of [false, true]) {
        if (pruned) forkChoice.prune(toRootHex(checkpoint.root));
        expect(forkChoice.getDependentRoot(anchorBlock, EpochDifference.previous), `previous pruned ${pruned}`).toBe(
          toRootHex(rootAt31)
        );
        expect(forkChoice.getDependentRoot(anchorBlock, EpochDifference.current), `current pruned ${pruned}`).toBe(
          toRootHex(rootAt63)
        );
        expect(forkChoice.getDependentRoot(child, EpochDifference.previous), `child pruned ${pruned}`).toBe(
          toRootHex(checkpoint.root)
        );
      }
    });
  });

  it("initializes when the anchor state no longer holds the dependent roots", () => {
    const anchorSlot = 2 * SLOTS_PER_EPOCH;
    const anchorState = createState(anchorSlot + SLOTS_PER_HISTORICAL_ROOT);
    anchorState.cachedState.latestBlockHeader.slot = anchorSlot;
    anchorState.cachedState.latestBlockHeader.stateRoot = new Uint8Array(32).fill(1);
    const {forkChoice, checkpoint} = initialize(undefined, anchorState);

    expect(forkChoice.getFinalizedCheckpoint().rootHex).toBe(toRootHex(checkpoint.root));
    expect(forkChoice.getFinalizedBlock().slot).toBe(anchorSlot);
  });

  it("initializes from a native state view whose anchor block is in epoch 0", () => {
    // The first slot of epoch 1 is skipped, so the anchor block is at slot 31
    const state = generateState(
      {
        slot: SLOTS_PER_EPOCH,
        latestBlockHeader: {
          ...ssz.phase0.BeaconBlockHeader.defaultValue(),
          slot: SLOTS_PER_EPOCH - 1,
          stateRoot: new Uint8Array(32).fill(1),
        },
      },
      config,
      true
    );
    state.genesisTime = 0;
    pubkeyCache.ensureCapacity(state.validators.length);
    const anchorState = createBeaconStateView({
      nativeStateTransition: true,
      config: createBeaconConfig(config, state.genesisValidatorsRoot),
      stateBytes: state.serialize(),
    });
    const {forkChoice, checkpoint} = initialize(undefined, anchorState);

    expect(forkChoice.getFinalizedCheckpoint().rootHex).toBe(toRootHex(checkpoint.root));
    expect(forkChoice.getFinalizedBlock().slot).toBe(SLOTS_PER_EPOCH - 1);
  });
});
