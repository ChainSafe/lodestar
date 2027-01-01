import {describe, expect, it} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {
  EpochDifference,
  ExecutionStatus,
  ProtoBlock,
  UpdateHeadOpt,
  getFinalizedExecutionBlockHash,
  getSafeExecutionBlockHash,
} from "@lodestar/fork-choice";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName, SLOTS_PER_EPOCH, SLOTS_PER_HISTORICAL_ROOT} from "@lodestar/params";
import {
  BeaconStateFulu,
  BeaconStateGloas,
  BeaconStateView,
  DataAvailabilityStatus,
  IBeaconStateView,
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
  createBeaconStateView,
} from "@lodestar/state-transition";
import {RootHex, Slot, fulu, isGloasBeaconBlock, phase0, ssz} from "@lodestar/types";
import {fromHex, toRootHex} from "@lodestar/utils";
import {ChainEventEmitter} from "../../../../src/chain/emitter.js";
import {initializeForkChoice} from "../../../../src/chain/forkChoice/index.js";
import {ZERO_HASH_HEX} from "../../../../src/constants/index.js";
import {createCachedBeaconStateTest} from "../../../utils/cachedBeaconState.js";
import {generateState} from "../../../utils/state.js";

function range(from: number, to: number): number[] {
  return Array.from({length: to - from}, (_, i) => from + i);
}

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

  function initialize(
    anchorEpoch = 2,
    anchorState: IBeaconStateView = createState(anchorEpoch * SLOTS_PER_EPOCH),
    isFinalizedState = true
  ) {
    const checkpoint = anchorState.computeAnchorCheckpoint().checkpoint;
    const forkChoice = initializeForkChoice(
      config,
      new ChainEventEmitter(),
      anchorState.slot,
      anchorState,
      isFinalizedState,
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
    // The epoch 3 boundary slot is skipped, so the anchor block from epoch 2 is the epoch 3 checkpoint root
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
      // The dependent block is before the anchor block's epoch, below the finalized block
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

  describe.each([
    {
      name: "early chain finalized at genesis",
      anchorSlot: 2 * SLOTS_PER_EPOCH + 2,
      finalizedEpoch: 0,
      justifiedEpoch: 1,
      skippedSlots: [] as Slot[],
      ancestorSlots: [0, ...range(1, 66)],
      resolvedFromSlot: Number.NEGATIVE_INFINITY,
      next: {finalizedEpoch: 1, justifiedEpoch: 2, childSlot: 3 * SLOTS_PER_EPOCH},
    },
    {
      name: "early chain finalized one epoch after genesis",
      anchorSlot: 3 * SLOTS_PER_EPOCH + 2,
      finalizedEpoch: 1,
      justifiedEpoch: 2,
      skippedSlots: [] as Slot[],
      ancestorSlots: [32, ...range(33, 98)],
      next: {finalizedEpoch: 2, justifiedEpoch: 3, childSlot: 4 * SLOTS_PER_EPOCH},
    },
    {
      name: "finalized and justified in the two epochs before the anchor",
      anchorSlot: 6 * SLOTS_PER_EPOCH + 2,
      finalizedEpoch: 4,
      justifiedEpoch: 5,
      skippedSlots: [] as Slot[],
      // The finalized block, then every block after it
      ancestorSlots: [128, ...range(129, 194)],
      next: {finalizedEpoch: 5, justifiedEpoch: 6, childSlot: 7 * SLOTS_PER_EPOCH},
    },
    {
      name: "earliest finalizable checkpoint and finalized checkpoint at skipped slots",
      anchorSlot: 8 * SLOTS_PER_EPOCH + 2,
      finalizedEpoch: 3,
      justifiedEpoch: 7,
      skippedSlots: [96, 160],
      // The epoch 5 checkpoint block is at slot 159, so its previous dependent root is the finalized block at slot 95
      ancestorSlots: [95, ...range(97, 160), ...range(161, 258)],
      next: {finalizedEpoch: 5, justifiedEpoch: 8, childSlot: 9 * SLOTS_PER_EPOCH},
    },
    {
      name: "finalized and justified before the earliest finalizable checkpoint's dependent root",
      anchorSlot: 8 * SLOTS_PER_EPOCH + 2,
      finalizedEpoch: 2,
      justifiedEpoch: 3,
      skippedSlots: [] as Slot[],
      // The finalized and justified blocks, then every block since the dependent root of the epoch 5 checkpoint
      ancestorSlots: [64, 96, ...range(127, 258)],
      // Blocks between the justified block and slot 127 are not needed
      resolvedFromSlot: 127,
      next: {finalizedEpoch: 5, justifiedEpoch: 8, childSlot: 9 * SLOTS_PER_EPOCH},
    },
    {
      name: "justified block and the first scanned slot at skipped slots",
      anchorSlot: 8 * SLOTS_PER_EPOCH + 2,
      finalizedEpoch: 2,
      justifiedEpoch: 3,
      skippedSlots: [96, 127],
      // The justified block and the first scanned block keep their real slots
      ancestorSlots: [64, 95, 126, ...range(128, 258)],
      resolvedFromSlot: 127,
      next: {finalizedEpoch: 5, justifiedEpoch: 8, childSlot: 9 * SLOTS_PER_EPOCH},
    },
    {
      name: "justified block in the finalized block's epoch and skipped anchor epoch boundaries",
      anchorSlot: 8 * SLOTS_PER_EPOCH + 2,
      finalizedEpoch: 6,
      justifiedEpoch: 7,
      skippedSlots: [224, 256],
      // The justified checkpoint block is at slot 223, so its previous dependent root is below the finalized block
      ancestorSlots: [192, ...range(193, 224), ...range(225, 256), 257],
      next: {finalizedEpoch: 7, justifiedEpoch: 8, childSlot: 9 * SLOTS_PER_EPOCH},
    },
    {
      name: "most ancestors, the earliest finalizable checkpoint block an epoch earlier",
      anchorSlot: 10 * SLOTS_PER_EPOCH + 31,
      finalizedEpoch: 2,
      justifiedEpoch: 3,
      skippedSlots: range(192, 225),
      // The epoch 7 checkpoint block is at slot 191, so its previous dependent root is at slot 127
      ancestorSlots: [64, 96, ...range(127, 192), ...range(225, 351)],
      resolvedFromSlot: 127,
      next: {finalizedEpoch: 7, justifiedEpoch: 10, childSlot: 11 * SLOTS_PER_EPOCH},
    },
    {
      name: "anchor block before the state slot",
      anchorSlot: 8 * SLOTS_PER_EPOCH - 3,
      stateSlot: 8 * SLOTS_PER_EPOCH + 5,
      finalizedEpoch: 6,
      justifiedEpoch: 7,
      skippedSlots: [] as Slot[],
      ancestorSlots: [192, ...range(193, 253)],
      next: {finalizedEpoch: 7, justifiedEpoch: 8, childSlot: 9 * SLOTS_PER_EPOCH},
    },
    {
      name: "finalized block older than the state's block roots",
      anchorSlot: SLOTS_PER_HISTORICAL_ROOT + 9 * SLOTS_PER_EPOCH + 2,
      finalizedEpoch: 2,
      justifiedEpoch: SLOTS_PER_HISTORICAL_ROOT / SLOTS_PER_EPOCH + 8,
      skippedSlots: [] as Slot[],
      // The finalized block keeps its checkpoint slot, then every block since the dependent root of the epoch A-3
      // checkpoint
      ancestorSlots: [
        64,
        ...range(SLOTS_PER_HISTORICAL_ROOT + 5 * SLOTS_PER_EPOCH - 1, SLOTS_PER_HISTORICAL_ROOT + 290),
      ],
      resolvedFromSlot: SLOTS_PER_HISTORICAL_ROOT + 5 * SLOTS_PER_EPOCH - 1,
      next: {
        finalizedEpoch: SLOTS_PER_HISTORICAL_ROOT / SLOTS_PER_EPOCH + 6,
        justifiedEpoch: SLOTS_PER_HISTORICAL_ROOT / SLOTS_PER_EPOCH + 9,
        childSlot: SLOTS_PER_HISTORICAL_ROOT + 10 * SLOTS_PER_EPOCH,
      },
    },
    {
      name: "recent finalized checkpoint whose block is older than the state's block roots",
      anchorSlot: SLOTS_PER_HISTORICAL_ROOT + 44 * SLOTS_PER_EPOCH - 1,
      stateSlot: SLOTS_PER_HISTORICAL_ROOT + 44 * SLOTS_PER_EPOCH,
      finalizedEpoch: SLOTS_PER_HISTORICAL_ROOT / SLOTS_PER_EPOCH + 42,
      justifiedEpoch: SLOTS_PER_HISTORICAL_ROOT / SLOTS_PER_EPOCH + 43,
      // The finalized block is at slot 63, then no block until the slot after the finalized checkpoint's
      skippedSlots: range(64, SLOTS_PER_HISTORICAL_ROOT + 42 * SLOTS_PER_EPOCH + 1),
      // The finalized block is at the lowest slot the block roots hold, an upper bound and an epoch start
      ancestorSlots: [
        44 * SLOTS_PER_EPOCH,
        ...range(
          SLOTS_PER_HISTORICAL_ROOT + 42 * SLOTS_PER_EPOCH + 1,
          SLOTS_PER_HISTORICAL_ROOT + 44 * SLOTS_PER_EPOCH - 1
        ),
      ],
      resolvedFromSlot: 44 * SLOTS_PER_EPOCH,
      next: {
        finalizedEpoch: SLOTS_PER_HISTORICAL_ROOT / SLOTS_PER_EPOCH + 43,
        justifiedEpoch: SLOTS_PER_HISTORICAL_ROOT / SLOTS_PER_EPOCH + 44,
        childSlot: SLOTS_PER_HISTORICAL_ROOT + 45 * SLOTS_PER_EPOCH,
      },
    },
    {
      name: "justified checkpoint whose block is older than the state's block roots",
      anchorSlot: SLOTS_PER_HISTORICAL_ROOT + 44 * SLOTS_PER_EPOCH - 1,
      stateSlot: SLOTS_PER_HISTORICAL_ROOT + 44 * SLOTS_PER_EPOCH,
      finalizedEpoch: 1,
      justifiedEpoch: SLOTS_PER_HISTORICAL_ROOT / SLOTS_PER_EPOCH + 42,
      // The justified block is at slot 127, then no block until the slot after the justified checkpoint's
      skippedSlots: range(128, SLOTS_PER_HISTORICAL_ROOT + 42 * SLOTS_PER_EPOCH + 1),
      // The finalized block keeps its checkpoint slot and the justified block the lowest slot the block roots hold,
      // both upper bounds
      ancestorSlots: [
        32,
        44 * SLOTS_PER_EPOCH,
        ...range(
          SLOTS_PER_HISTORICAL_ROOT + 42 * SLOTS_PER_EPOCH + 1,
          SLOTS_PER_HISTORICAL_ROOT + 44 * SLOTS_PER_EPOCH - 1
        ),
      ],
      resolvedFromSlot: 44 * SLOTS_PER_EPOCH,
      next: {
        finalizedEpoch: SLOTS_PER_HISTORICAL_ROOT / SLOTS_PER_EPOCH + 42,
        justifiedEpoch: SLOTS_PER_HISTORICAL_ROOT / SLOTS_PER_EPOCH + 44,
        childSlot: SLOTS_PER_HISTORICAL_ROOT + 45 * SLOTS_PER_EPOCH,
      },
    },
  ])(
    "unfinalized anchor, $name",
    ({
      anchorSlot,
      stateSlot = anchorSlot,
      finalizedEpoch,
      justifiedEpoch,
      skippedSlots,
      ancestorSlots,
      resolvedFromSlot = 0,
      next,
    }) => {
      const skipped = new Set(skippedSlots);
      const blockSlotAt = (slot: Slot): Slot => {
        while (skipped.has(slot)) slot--;
        return slot;
      };
      const anchorHeader: phase0.BeaconBlockHeader = {
        ...ssz.phase0.BeaconBlockHeader.defaultValue(),
        slot: anchorSlot,
        // A non-zero state root keeps the anchor root independent of the state
        stateRoot: new Uint8Array(32).fill(0xaa),
      };
      const rootAt = (slot: Slot): Uint8Array => {
        if (stateSlot !== anchorSlot && slot >= anchorSlot)
          return ssz.phase0.BeaconBlockHeader.hashTreeRoot(anchorHeader);
        const root = new Uint8Array(32).fill(0xee);
        root[0] = blockSlotAt(slot) & 0xff;
        root[1] = blockSlotAt(slot) >> 8;
        return root;
      };
      const checkpointAt = (epoch: number): phase0.Checkpoint => ({epoch, root: rootAt(epoch * SLOTS_PER_EPOCH)});
      const dependentSlotOf = (slot: Slot, epochDifference: EpochDifference): Slot =>
        computeStartSlotAtEpoch(computeEpochAtSlot(slot) - epochDifference) - 1;
      const dependentRootOf = (slot: Slot, epochDifference: EpochDifference): RootHex =>
        // Spec-wise the shuffling of the first two epochs is decided by the genesis block
        toRootHex(rootAt(Math.max(0, dependentSlotOf(slot, epochDifference))));

      anchorHeader.parentRoot = rootAt(anchorSlot - 1);

      function initializeUnfinalized() {
        const anchorState = createState(stateSlot, checkpointAt(justifiedEpoch), checkpointAt(finalizedEpoch));
        for (let slot = Math.max(0, stateSlot - SLOTS_PER_HISTORICAL_ROOT); slot < stateSlot; slot++) {
          anchorState.cachedState.blockRoots.set(slot % SLOTS_PER_HISTORICAL_ROOT, rootAt(slot));
        }
        if (stateSlot === anchorSlot) {
          anchorState.cachedState.latestBlockHeader.parentRoot = rootAt(anchorSlot - 1);
        } else {
          anchorState.cachedState.latestBlockHeader = ssz.phase0.BeaconBlockHeader.toViewDU(anchorHeader);
        }
        return initialize(undefined, anchorState, false).forkChoice;
      }

      it("holds every ancestor a dependent root can be asked for", () => {
        const forkChoice = initializeUnfinalized();
        const blocks = forkChoice.forwarditerateAncestorBlocks();
        expect(blocks.slice(0, -1).map((block) => block.slot)).toEqual(ancestorSlots);
        expect(blocks.slice(0, -1).map((block) => block.blockRoot)).toEqual(
          ancestorSlots.map((slot) => toRootHex(rootAt(slot)))
        );
        // The finalized block resolves from its own fields and the record read from the anchor state
        for (const block of blocks) {
          for (const epochDifference of [EpochDifference.current, EpochDifference.previous]) {
            if (dependentSlotOf(block.slot, epochDifference) < resolvedFromSlot) continue;
            expect(
              forkChoice.getDependentRoot(block, epochDifference),
              `slot ${block.slot} epochDifference ${epochDifference}`
            ).toBe(dependentRootOf(block.slot, epochDifference));
          }
        }
      });

      it("keeps the real target root of blocks that current attestations can vote for", () => {
        const forkChoice = initializeUnfinalized();
        const anchorEpoch = computeEpochAtSlot(stateSlot);
        for (const block of forkChoice.forwarditerateAncestorBlocks().slice(0, -1)) {
          const epoch = computeEpochAtSlot(block.slot);
          if (epoch < anchorEpoch - 1) continue;
          expect(block.targetRoot, `slot ${block.slot}`).toBe(toRootHex(rootAt(computeStartSlotAtEpoch(epoch))));
        }
      });

      it("resolves the dependent roots of the first checkpoint finalized after the anchor", () => {
        const forkChoice = initializeUnfinalized();
        const nextFinalized = checkpointAt(next.finalizedEpoch);
        const finalizedBlock = forkChoice.getBlockDefaultStatus(nextFinalized.root);
        if (finalizedBlock === null) throw Error("No next finalized block");

        const anchorRoot = forkChoice.getHead().blockRoot;
        const state = createState(next.childSlot, checkpointAt(next.justifiedEpoch), nextFinalized);
        const block = {
          ...ssz.phase0.BeaconBlock.defaultValue(),
          slot: next.childSlot,
          parentRoot: fromHex(anchorRoot),
          stateRoot: state.hashTreeRoot(),
        };
        forkChoice.updateTime(next.childSlot);
        const child = forkChoice.onBlock(
          block,
          state,
          0,
          0,
          next.childSlot,
          ExecutionStatus.PreMerge,
          DataAvailabilityStatus.PreData
        );
        expect(forkChoice.getFinalizedCheckpoint().rootHex).toBe(toRootHex(nextFinalized.root));

        for (const pruned of [false, true]) {
          if (pruned) forkChoice.prune(toRootHex(nextFinalized.root));
          for (const epochDifference of [EpochDifference.current, EpochDifference.previous]) {
            // Pruning drops the genesis block, which getDependentRoot needs for the first two epochs
            if (pruned && dependentSlotOf(finalizedBlock.slot, epochDifference) < 0) continue;
            if (dependentSlotOf(finalizedBlock.slot, epochDifference) < resolvedFromSlot) continue;
            expect(
              forkChoice.getDependentRoot(finalizedBlock, epochDifference),
              `epochDifference ${epochDifference} pruned ${pruned}`
            ).toBe(dependentRootOf(finalizedBlock.slot, epochDifference));
          }
          expect(forkChoice.getDependentRoot(child, EpochDifference.previous), `child pruned ${pruned}`).toBe(
            dependentRootOf(next.childSlot, EpochDifference.previous)
          );
        }
      });
    }
  );

  it("resolves genesis dependent roots from a state whose finalized checkpoint is the genesis zero root", () => {
    const stateSlot = 2 * SLOTS_PER_EPOCH + 2;
    const rootAt = (slot: Slot): Uint8Array => {
      const root = new Uint8Array(32).fill(0xee);
      root[0] = slot & 0xff;
      root[1] = slot >> 8;
      return root;
    };
    // A real chain keeps the zero root in its finalized checkpoint until it finalizes epoch 1 or later
    const anchorState = createState(
      stateSlot,
      {epoch: 1, root: rootAt(SLOTS_PER_EPOCH)},
      ssz.phase0.Checkpoint.defaultValue()
    );
    for (let slot = 0; slot < stateSlot; slot++) {
      anchorState.cachedState.blockRoots.set(slot, rootAt(slot));
    }
    anchorState.cachedState.latestBlockHeader.parentRoot = rootAt(stateSlot - 1);
    const {forkChoice} = initialize(undefined, anchorState, false);

    const head = forkChoice.getHead();
    expect(forkChoice.getDependentRoot(head, EpochDifference.previous)).toBe(toRootHex(rootAt(SLOTS_PER_EPOCH - 1)));
    expect(forkChoice.getDependentRoot(head, EpochDifference.current)).toBe(toRootHex(rootAt(2 * SLOTS_PER_EPOCH - 1)));
    const epoch1Block = forkChoice.getBlockDefaultStatus(rootAt(SLOTS_PER_EPOCH + 8));
    if (epoch1Block === null) throw Error("No epoch 1 block");
    // Attestations of epoch 1 are still valid gossip in the anchor epoch and need the genesis decision root
    expect(forkChoice.getDependentRoot(epoch1Block, EpochDifference.previous)).toBe(toRootHex(rootAt(0)));
    expect(forkChoice.getDependentRoot(epoch1Block, EpochDifference.current)).toBe(
      toRootHex(rootAt(SLOTS_PER_EPOCH - 1))
    );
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

describe.each([
  {name: "proto-array", nativeForkChoice: false},
  {name: "native", nativeForkChoice: true},
])("$name fork choice from an unfinalized state", ({nativeForkChoice}) => {
  it.each([ForkName.fulu, ForkName.gloas] as const)("reports %s payloads of known checkpoint blocks only", (fork) => {
    const config = getConfig(fork);
    const anchorSlot = 3 * SLOTS_PER_EPOCH + 2;
    const stateRoot = new Uint8Array(32).fill(0xc0);
    const anchorPayloadHash = new Uint8Array(32).fill(0xa0);
    // No Gloas payload is revealed from the anchor on, so all bids build on the payload the anchor builds on
    const payloadHashAt = (epoch: number): Uint8Array =>
      fork === ForkName.gloas ? anchorPayloadHash : new Uint8Array(32).fill(0xa0 + epoch);
    const blockRoots = Array.from({length: SLOTS_PER_HISTORICAL_ROOT}, (_, slot) => new Uint8Array(32).fill(slot + 1));
    const [epoch1, epoch2, epoch3] = [1, 2, 3].map((epoch) => ({epoch, root: blockRoots[epoch * SLOTS_PER_EPOCH]}));

    function createState(slot: Slot, justified: phase0.Checkpoint, finalized: phase0.Checkpoint): BeaconStateView {
      const latestBlockHeader = {
        ...ssz.phase0.BeaconBlockHeader.defaultValue(),
        slot,
        parentRoot: blockRoots[slot - 1],
        stateRoot,
      };
      const state = generateState(
        {slot, latestBlockHeader, blockRoots, currentJustifiedCheckpoint: justified, finalizedCheckpoint: finalized},
        config
      );
      if (fork === ForkName.gloas) {
        const {latestExecutionPayloadBid} = state as BeaconStateGloas;
        latestExecutionPayloadBid.parentBlockHash = anchorPayloadHash;
        latestExecutionPayloadBid.blockHash = new Uint8Array(32).fill(0xb0);
        (state as BeaconStateGloas).latestBlockHash = anchorPayloadHash;
      } else {
        (state as BeaconStateFulu).latestExecutionPayloadHeader.blockHash = anchorPayloadHash;
      }
      state.commit();
      return new BeaconStateView(createCachedBeaconStateTest(state, config));
    }

    const forkChoice = initializeForkChoice(
      config,
      new ChainEventEmitter(),
      anchorSlot,
      createState(anchorSlot, epoch2, epoch1),
      false,
      {nativeForkChoice},
      (_checkpoint, state) => state.getEffectiveBalanceIncrementsZeroInactive(),
      () => null,
      null
    );

    function importBlock(epoch: number, parentRoot: Uint8Array, state: BeaconStateView): phase0.Checkpoint {
      const {BeaconBlock} = config.getForkTypes(state.slot);
      const block = {...BeaconBlock.defaultValue(), slot: state.slot, parentRoot, stateRoot};
      if (isGloasBeaconBlock(block)) {
        block.body.signedExecutionPayloadBid.message.parentBlockHash = payloadHashAt(epoch);
      } else {
        (block as fulu.BeaconBlock).body.executionPayload.blockHash = payloadHashAt(epoch);
      }
      forkChoice.updateTime(block.slot);
      forkChoice.onBlock(block, state, 0, 0, block.slot, ExecutionStatus.Syncing, DataAvailabilityStatus.Available);
      return {epoch, root: BeaconBlock.hashTreeRoot(block)};
    }

    const anchor = forkChoice.getHead();
    expect(anchor.executionPayloadBlockHash).toBe(toRootHex(anchorPayloadHash));
    expect(getSafeExecutionBlockHash(forkChoice)).toBe(ZERO_HASH_HEX);
    expect(getFinalizedExecutionBlockHash(forkChoice)).toBe(ZERO_HASH_HEX);

    const epoch4 = importBlock(4, fromHex(anchor.blockRoot), createState(4 * SLOTS_PER_EPOCH, epoch2, epoch1));
    const epoch5 = importBlock(5, epoch4.root, createState(5 * SLOTS_PER_EPOCH, epoch4, epoch3));
    expect(getSafeExecutionBlockHash(forkChoice)).toBe(toRootHex(payloadHashAt(4)));
    expect(getFinalizedExecutionBlockHash(forkChoice)).toBe(ZERO_HASH_HEX);

    importBlock(6, epoch5.root, createState(6 * SLOTS_PER_EPOCH, epoch5, epoch4));
    expect(getSafeExecutionBlockHash(forkChoice)).toBe(toRootHex(payloadHashAt(5)));
    expect(getFinalizedExecutionBlockHash(forkChoice)).toBe(toRootHex(payloadHashAt(4)));
  });
});
