import {beforeEach, describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {ChainForkConfig, createChainForkConfig} from "@lodestar/config";
import {config} from "@lodestar/config/default";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus} from "@lodestar/state-transition";
import {Slot} from "@lodestar/types";
import {toHex} from "@lodestar/utils";
import {NotReorgedReason} from "../../../src/forkChoice/interface.js";
import {
  ExecutionStatus,
  ForkChoice,
  IForkChoiceStore,
  PayloadStatus,
  ProtoArray,
  ProtoBlock,
} from "../../../src/index.js";
import {getBlockRoot, getStateRoot} from "../../utils/index.js";

type ProtoBlockWithWeight = ProtoBlock & {weight: number}; // weight of the block itself

describe("Forkchoice / GetProposerHead", () => {
  const genesisSlot = 0;
  const genesisEpoch = 0;
  const genesisRoot = "0x0000000000000000000000000000000000000000000000000000000000000000";

  const parentSlot = genesisSlot + 1;
  const headSlot = genesisSlot + 2;
  const validatorCount = 100;
  // At 10 s slots PROPOSER_REORG_CUTOFF_BPS lands on a non-whole second (1667 ms), so the cutoff
  // comparison must be exact at the millisecond
  const tenSecondSlotConfig = createChainForkConfig({SLOT_DURATION_MS: 10_000});
  const fuluConfig = createChainForkConfig({
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
  });

  let protoArr: ProtoArray;

  const genesisBlock: Omit<ProtoBlock, "targetRoot"> = {
    slot: genesisSlot,
    stateRoot: getStateRoot(genesisSlot),
    parentRoot: toHex(Buffer.alloc(32, 0xff)),
    blockRoot: getBlockRoot(genesisSlot),

    justifiedEpoch: genesisEpoch,
    justifiedRoot: genesisRoot,
    finalizedEpoch: genesisEpoch,
    finalizedRoot: genesisRoot,
    unrealizedJustifiedEpoch: genesisEpoch,
    unrealizedJustifiedRoot: genesisRoot,
    unrealizedFinalizedEpoch: genesisEpoch,
    unrealizedFinalizedRoot: genesisRoot,

    executionPayloadBlockHash: null,
    executionStatus: ExecutionStatus.PreMerge,

    timeliness: false,
    importedTimely: false,
    ptcTimeliness: false,
    proposerIndex: 0,
    dataAvailabilityStatus: DataAvailabilityStatus.PreData,

    parentBlockHash: null,
    payloadStatus: PayloadStatus.FULL,
  };

  const baseHeadBlock: ProtoBlockWithWeight = {
    slot: headSlot,
    stateRoot: getStateRoot(headSlot),
    parentRoot: getBlockRoot(parentSlot),
    blockRoot: getBlockRoot(headSlot),
    targetRoot: getBlockRoot(headSlot),

    justifiedEpoch: genesisEpoch,
    justifiedRoot: genesisRoot,
    finalizedEpoch: genesisEpoch,
    finalizedRoot: genesisRoot,
    unrealizedJustifiedEpoch: genesisEpoch,
    unrealizedJustifiedRoot: genesisRoot,
    unrealizedFinalizedEpoch: genesisEpoch,
    unrealizedFinalizedRoot: genesisRoot,

    executionPayloadBlockHash: null,
    executionStatus: ExecutionStatus.PreMerge,

    timeliness: false,
    importedTimely: false,
    ptcTimeliness: false,
    proposerIndex: 0,

    weight: 29,
    dataAvailabilityStatus: DataAvailabilityStatus.PreData,

    parentBlockHash: null,
    payloadStatus: PayloadStatus.FULL,
  };

  const baseParentHeadBlock: ProtoBlockWithWeight = {
    slot: parentSlot,
    stateRoot: getStateRoot(parentSlot),
    parentRoot: getBlockRoot(genesisSlot),
    blockRoot: getBlockRoot(parentSlot),
    targetRoot: getBlockRoot(parentSlot),

    justifiedEpoch: genesisEpoch,
    justifiedRoot: genesisRoot,
    finalizedEpoch: genesisEpoch,
    finalizedRoot: genesisRoot,
    unrealizedJustifiedEpoch: genesisEpoch,
    unrealizedJustifiedRoot: genesisRoot,
    unrealizedFinalizedEpoch: genesisEpoch,
    unrealizedFinalizedRoot: genesisRoot,

    executionPayloadBlockHash: null,
    executionStatus: ExecutionStatus.PreMerge,

    timeliness: false,
    importedTimely: false,
    ptcTimeliness: false,
    proposerIndex: 0,
    weight: 212, // 240 - 29 + 1
    dataAvailabilityStatus: DataAvailabilityStatus.PreData,

    parentBlockHash: null,
    payloadStatus: PayloadStatus.FULL,
  };

  const epochBoundaryParentBlock = {
    ...baseParentHeadBlock,
    slot: SLOTS_PER_EPOCH * 2 - 2,
    stateRoot: getStateRoot(SLOTS_PER_EPOCH * 2 - 2),
    blockRoot: getBlockRoot(SLOTS_PER_EPOCH * 2 - 2),
    targetRoot: getBlockRoot(SLOTS_PER_EPOCH),
  };
  const epochBoundaryHeadBlock = {
    ...baseHeadBlock,
    slot: SLOTS_PER_EPOCH * 2 - 1,
    stateRoot: getStateRoot(SLOTS_PER_EPOCH * 2 - 1),
    parentRoot: getBlockRoot(SLOTS_PER_EPOCH * 2 - 2),
    blockRoot: getBlockRoot(SLOTS_PER_EPOCH * 2 - 1),
    targetRoot: getBlockRoot(SLOTS_PER_EPOCH),
  };

  const fcStore: IForkChoiceStore = {
    currentSlot: genesisSlot + 1,
    justified: {
      checkpoint: {
        epoch: genesisEpoch,
        root: fromHexString(genesisBlock.blockRoot),
        rootHex: genesisBlock.blockRoot,
      },
      balances: new Uint16Array(Array(32).fill(150)),
      totalBalance: 32 * 150,
    },
    unrealizedJustified: {
      checkpoint: {
        epoch: genesisEpoch,
        root: fromHexString(genesisBlock.blockRoot),
        rootHex: genesisBlock.blockRoot,
      },
      balances: new Uint16Array(Array(32).fill(150)),
    },
    finalizedBlockDependentRoots: null,
    finalizedCheckpoint: {
      epoch: genesisEpoch,
      root: fromHexString(genesisBlock.blockRoot),
      rootHex: genesisBlock.blockRoot,
    },
    unrealizedFinalizedCheckpoint: {
      epoch: genesisEpoch,
      root: fromHexString(genesisBlock.blockRoot),
      rootHex: genesisBlock.blockRoot,
    },
    justifiedBalancesGetter: () => ({balances: new Uint16Array(Array(32).fill(150))}),
    equivocatingIndices: new Set(),
    confirmedRoot: genesisBlock.blockRoot,
    previousEpochObservedJustifiedCheckpoint: {
      epoch: genesisEpoch,
      root: fromHexString(genesisBlock.blockRoot),
      rootHex: genesisBlock.blockRoot,
    },
    currentEpochObservedJustifiedCheckpoint: {
      epoch: genesisEpoch,
      root: fromHexString(genesisBlock.blockRoot),
      rootHex: genesisBlock.blockRoot,
    },
    previousEpochGreatestUnrealizedCheckpoint: {
      epoch: genesisEpoch,
      root: fromHexString(genesisBlock.blockRoot),
      rootHex: genesisBlock.blockRoot,
    },
    previousEpochObservedJustifiedBalances: new Uint16Array(Array(32).fill(150)),
    currentEpochObservedJustifiedBalances: new Uint16Array(Array(32).fill(150)),
    previousEpochGreatestUnrealizedBalances: new Uint16Array(Array(32).fill(150)),
    previousSlotHead: genesisBlock.blockRoot,
    currentSlotHead: genesisBlock.blockRoot,
    stateGetter: () => null,
  };

  /** Another block at the head slot from the same proposer, ie. a proposer equivocation */
  const equivocatingHeadBlock: ProtoBlockWithWeight = {
    ...baseHeadBlock,
    stateRoot: getStateRoot(headSlot + 100),
    blockRoot: getBlockRoot(headSlot + 100),
    targetRoot: getBlockRoot(headSlot + 100),
    weight: 0,
  };

  // head block's weight < 30 is considered weak. parent block's total weight > 240 is considered strong
  const testCases: {
    id: string;
    parentBlock: ProtoBlockWithWeight;
    headBlock: ProtoBlockWithWeight;
    /** Imported alongside the head, to simulate an equivocation */
    siblingBlock?: ProtoBlockWithWeight;
    expectReorg: boolean;
    currentSlot?: Slot;
    msFromSlot?: number;
    expectedNotReorgedReason?: NotReorgedReason;
    config?: ChainForkConfig;
  }[] = [
    {
      id: "Case that meets all conditions to be re-orged",
      parentBlock: {...baseParentHeadBlock},
      headBlock: {...baseHeadBlock},
      expectReorg: true,
    },
    {
      id: "No reorg when head block is timly",
      parentBlock: {...baseParentHeadBlock},
      headBlock: {...baseHeadBlock, timeliness: true},
      expectReorg: false,
      expectedNotReorgedReason: NotReorgedReason.HeadBlockIsTimely,
    },
    {
      id: "No reorg when proposer shuffling is not stable",
      parentBlock: epochBoundaryParentBlock,
      headBlock: epochBoundaryHeadBlock,
      expectReorg: false,
      currentSlot: SLOTS_PER_EPOCH * 2,
      expectedNotReorgedReason: NotReorgedReason.NotShufflingStable,
    },
    {
      id: "Reorg when currentSlot is at a post-Fulu epoch boundary",
      parentBlock: epochBoundaryParentBlock,
      headBlock: epochBoundaryHeadBlock,
      expectReorg: true,
      currentSlot: SLOTS_PER_EPOCH * 2,
      config: fuluConfig,
    },
    {
      id: "No reorg when the blocks are not ffg competitive",
      parentBlock: {...baseParentHeadBlock},
      headBlock: {...baseHeadBlock, unrealizedJustifiedEpoch: 1},
      expectReorg: false,
      expectedNotReorgedReason: NotReorgedReason.NotFFGCompetitive,
    },
    {
      id: "No reorg when the blocks are not ffg competitive 2",
      parentBlock: {...baseParentHeadBlock},
      headBlock: {...baseHeadBlock, unrealizedJustifiedRoot: "-"},
      expectReorg: false,
      expectedNotReorgedReason: NotReorgedReason.NotFFGCompetitive,
    },
    {
      id: "No reorg if long unfinality",
      parentBlock: {...baseParentHeadBlock},
      headBlock: {...baseHeadBlock},
      expectReorg: false,
      currentSlot: (genesisEpoch + 2) * SLOTS_PER_EPOCH + 1,
      expectedNotReorgedReason: NotReorgedReason.ReorgMoreThanOneSlot, // TODO: To make it such that it returns NotReorgedReason.ChainLongUnfinality
    },
    {
      id: "No reorg if reorg spans more than a single slot",
      parentBlock: {...baseParentHeadBlock},
      headBlock: {...baseHeadBlock, slot: headSlot + 1},
      expectReorg: false,
      expectedNotReorgedReason: NotReorgedReason.ParentBlockDistanceMoreThanOneSlot,
    },
    {
      id: "No reorg if current slot is more than one slot from head block",
      parentBlock: {...baseParentHeadBlock},
      headBlock: {...baseHeadBlock},
      expectReorg: false,
      currentSlot: headSlot + 2,
      expectedNotReorgedReason: NotReorgedReason.ReorgMoreThanOneSlot,
    },
    {
      id: "No reorg if head is strong",
      parentBlock: {...baseParentHeadBlock},
      headBlock: {...baseHeadBlock, weight: 30},
      expectReorg: false,
      expectedNotReorgedReason: NotReorgedReason.HeadBlockNotWeak,
    },
    {
      id: "No reorg if parent is weak",
      parentBlock: {...baseParentHeadBlock, weight: 211},
      headBlock: {...baseHeadBlock},
      expectReorg: false,
      expectedNotReorgedReason: NotReorgedReason.ParentBlockNotStrong,
    },
    {
      id: "No reorg if not proposing on time",
      parentBlock: {...baseParentHeadBlock, weight: 211},
      headBlock: {...baseHeadBlock},
      expectReorg: false,
      msFromSlot: config.getProposerReorgCutoffMs(ForkName.phase0) + 1,
      expectedNotReorgedReason: NotReorgedReason.NotProposingOnTime,
    },
    {
      id: "Reorg when proposing exactly at the reorg cutoff millisecond",
      parentBlock: {...baseParentHeadBlock},
      headBlock: {...baseHeadBlock},
      expectReorg: true,
      msFromSlot: tenSecondSlotConfig.getProposerReorgCutoffMs(ForkName.phase0),
      config: tenSecondSlotConfig,
    },
    {
      id: "No reorg when proposing one millisecond after the reorg cutoff",
      parentBlock: {...baseParentHeadBlock},
      headBlock: {...baseHeadBlock},
      expectReorg: false,
      msFromSlot: tenSecondSlotConfig.getProposerReorgCutoffMs(ForkName.phase0) + 1,
      expectedNotReorgedReason: NotReorgedReason.NotProposingOnTime,
      config: tenSecondSlotConfig,
    },
    {
      id: "Reorg weak equivocating head even if head is timely",
      parentBlock: {...baseParentHeadBlock},
      headBlock: {...baseHeadBlock, timeliness: true},
      siblingBlock: equivocatingHeadBlock,
      expectReorg: true,
    },
    {
      id: "Reorg weak equivocating head even if parent is weak",
      parentBlock: {...baseParentHeadBlock, weight: 211},
      headBlock: {...baseHeadBlock},
      siblingBlock: equivocatingHeadBlock,
      expectReorg: true,
    },
    {
      id: "Reorg weak equivocating head even if not proposing on time",
      parentBlock: {...baseParentHeadBlock},
      headBlock: {...baseHeadBlock},
      siblingBlock: equivocatingHeadBlock,
      expectReorg: true,
      msFromSlot: config.getProposerReorgCutoffMs(ForkName.phase0) + 1,
    },
    {
      id: "Reorg weak equivocating head regardless of the equivocating block's PTC timeliness",
      parentBlock: {...baseParentHeadBlock},
      headBlock: {...baseHeadBlock, timeliness: true},
      siblingBlock: {...equivocatingHeadBlock, ptcTimeliness: true},
      expectReorg: true,
    },
    {
      id: "No equivocation reorg if head is strong",
      parentBlock: {...baseParentHeadBlock},
      headBlock: {...baseHeadBlock, timeliness: true, weight: 30},
      siblingBlock: equivocatingHeadBlock,
      expectReorg: false,
      expectedNotReorgedReason: NotReorgedReason.HeadBlockIsTimely,
    },
    {
      id: "No equivocation reorg if current slot is more than one slot from head block",
      parentBlock: {...baseParentHeadBlock},
      headBlock: {...baseHeadBlock},
      siblingBlock: equivocatingHeadBlock,
      expectReorg: false,
      currentSlot: headSlot + 2,
      expectedNotReorgedReason: NotReorgedReason.ReorgMoreThanOneSlot,
    },
    {
      id: "No equivocation reorg if the other block at the head slot is from a different proposer",
      parentBlock: {...baseParentHeadBlock},
      headBlock: {...baseHeadBlock, timeliness: true},
      siblingBlock: {...equivocatingHeadBlock, proposerIndex: 1},
      expectReorg: false,
      expectedNotReorgedReason: NotReorgedReason.HeadBlockIsTimely,
    },
  ];

  beforeEach(() => {
    protoArr = ProtoArray.initialize(genesisBlock, genesisSlot);
  });

  for (const {
    id,
    parentBlock,
    headBlock,
    siblingBlock,
    expectReorg,
    currentSlot: proposalSlot,
    msFromSlot,
    expectedNotReorgedReason,
    config: forkChoiceConfig,
  } of testCases) {
    it(`${id}`, async () => {
      protoArr.onBlock(parentBlock, parentBlock.slot, null);
      protoArr.onBlock(headBlock, headBlock.slot, null);
      if (siblingBlock) {
        protoArr.onBlock(siblingBlock, siblingBlock.slot, null);
      }

      const currentSlot = proposalSlot ?? headBlock.slot + 1;
      const currentMsFromSlot = msFromSlot ?? 0;
      protoArr.applyScoreChanges({
        attestationDeltas: [0, parentBlock.weight, headBlock.weight, ...(siblingBlock ? [siblingBlock.weight] : [])],
        proposerBoost: null,
        justifiedEpoch: genesisEpoch,
        justifiedRoot: genesisRoot,
        finalizedEpoch: genesisEpoch,
        finalizedRoot: genesisRoot,
        currentSlot,
      });

      const forkChoice = new ForkChoice(forkChoiceConfig ?? config, fcStore, protoArr, validatorCount, null, {
        proposerBoost: true,
        proposerBoostReorg: true,
      });

      const {proposerHead, isHeadTimely, notReorgedReason} = forkChoice.getProposerHead(
        headBlock,
        currentMsFromSlot,
        currentSlot
      );

      expect(isHeadTimely).toBe(headBlock.timeliness);
      expect(notReorgedReason).toBe(expectedNotReorgedReason);
      expect(proposerHead.blockRoot).toBe(expectReorg ? parentBlock.blockRoot : headBlock.blockRoot);
    });
  }

  it("forces the epoch's last-slot proposer to build on the current head's parent", () => {
    const proposalSlot = SLOTS_PER_EPOCH - 1;
    const parentBlock = {
      ...baseParentHeadBlock,
      slot: proposalSlot - 2,
      parentRoot: genesisBlock.blockRoot,
      blockRoot: getBlockRoot(proposalSlot - 2),
      targetRoot: getBlockRoot(proposalSlot - 2),
    };
    const headBlock = {
      ...baseHeadBlock,
      slot: proposalSlot - 1,
      parentRoot: parentBlock.blockRoot,
      blockRoot: getBlockRoot(proposalSlot - 1),
      targetRoot: getBlockRoot(proposalSlot - 1),
      timeliness: true,
      weight: validatorCount,
    };
    protoArr.onBlock(parentBlock, parentBlock.slot, null);
    protoArr.onBlock(headBlock, headBlock.slot, null);

    const forkChoice = new ForkChoice(config, {...fcStore, currentSlot: proposalSlot}, protoArr, validatorCount, null, {
      proposerBoost: false,
      proposerBoostReorg: false,
      adversarialReorgBuildOnParentInLastSlot: true,
    });

    const {proposerHead, isHeadTimely, notReorgedReason} = forkChoice.getProposerHead(headBlock, 0, proposalSlot);

    expect(proposerHead.blockRoot).toBe(parentBlock.blockRoot);
    expect(isHeadTimely).toBe(true);
    expect(notReorgedReason).toBeUndefined();

    const {proposerHead: nonLastSlotProposerHead} = forkChoice.getProposerHead(headBlock, 0, proposalSlot - 1);
    expect(nonLastSlotProposerHead.blockRoot).toBe(headBlock.blockRoot);

    Object.assign(forkChoice["opts"] as object, {adversarialActiveSlots: {from: 0, to: proposalSlot - 1}});
    const {proposerHead: inactiveSlotProposerHead} = forkChoice.getProposerHead(headBlock, 0, proposalSlot);
    expect(inactiveSlotProposerHead.blockRoot).toBe(headBlock.blockRoot);
  });
});
