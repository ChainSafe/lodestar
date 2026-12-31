import {beforeEach, describe, expect, it} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {config} from "@lodestar/config/default";
import {IForkChoice, ProtoBlock} from "@lodestar/fork-choice";
import {ForkPostGloas, ForkPreDeneb, isForkPostDeneb, isForkPostGloas} from "@lodestar/params";
import {computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {SignedBeaconBlock, Slot, phase0, ssz} from "@lodestar/types";
import {toHex, toRootHex} from "@lodestar/utils";
import {BlockInputNoData, BlockInputPreData} from "../../../../src/chain/blocks/blockInput/blockInput.js";
import {BlockInputSource} from "../../../../src/chain/blocks/blockInput/index.js";
import {verifyBlocksSanityChecks as verifyBlocksImportSanityChecks} from "../../../../src/chain/blocks/verifyBlocksSanityChecks.js";
import {BlockErrorCode} from "../../../../src/chain/errors/index.js";
import {IChainOptions} from "../../../../src/chain/options.js";
import {ClockStopped} from "../../../mocks/clock.js";
import {MockedBeaconChain, getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";
import {expectThrowsLodestarError} from "../../../utils/errors.js";

describe("chain / blocks / verifyBlocksSanityChecks", () => {
  let forkChoice: MockedBeaconChain["forkChoice"];
  let clock: ClockStopped;
  let modules: Parameters<typeof verifyBlocksImportSanityChecks>[0];
  let block: phase0.SignedBeaconBlock;
  const currentSlot = 1;

  beforeEach(() => {
    block = ssz.phase0.SignedBeaconBlock.defaultValue();
    block.message.slot = currentSlot;

    forkChoice = getMockedBeaconChain().forkChoice;
    forkChoice.getFinalizedCheckpoint.mockReturnValue({
      epoch: 0,
      root: Buffer.alloc(32),
      rootHex: "",
    });
    clock = new ClockStopped(currentSlot);
    modules = {config, forkChoice, clock, opts: {} as IChainOptions, blacklistedBlocks: new Map()};
    // On first call, parentRoot is known
    forkChoice.getBlockHexDefaultStatus.mockReturnValue({} as ProtoBlock);
  });

  it("PARENT_BLOCK_UNKNOWN", () => {
    forkChoice.getBlockHexDefaultStatus.mockReturnValue(null);
    expectThrowsLodestarError(
      () => verifyBlocksSanityChecks(modules, [block], null, {}),
      BlockErrorCode.PARENT_BLOCK_UNKNOWN
    );
  });

  it("PARENT_PAYLOAD_UNKNOWN", () => {
    const gloasConfig = createChainForkConfig({
      ...config,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
    });
    const gloasBlock = ssz.gloas.SignedBeaconBlock.defaultValue();
    gloasBlock.message.slot = currentSlot;

    forkChoice.getBlockHexDefaultStatus.mockReturnValue({slot: 0} as ProtoBlock);
    forkChoice.getBlockHexAndBlockHash.mockReturnValue(null);

    expectThrowsLodestarError(
      () => verifyBlocksSanityChecks({...modules, config: gloasConfig}, [gloasBlock], null, {}),
      BlockErrorCode.PARENT_PAYLOAD_UNKNOWN
    );
  });

  it("GENESIS_BLOCK", () => {
    block.message.slot = 0;
    expectThrowsLodestarError(() => verifyBlocksSanityChecks(modules, [block], null, {}), BlockErrorCode.GENESIS_BLOCK);
  });

  it("ALREADY_KNOWN", () => {
    forkChoice.hasBlockHex.mockReturnValue(true);
    expectThrowsLodestarError(() => verifyBlocksSanityChecks(modules, [block], null, {}), BlockErrorCode.ALREADY_KNOWN);
  });

  it("WOULD_REVERT_FINALIZED_SLOT", () => {
    forkChoice.getFinalizedCheckpoint.mockReturnValue({
      epoch: 5,
      root: Buffer.alloc(32),
      rootHex: "",
    });
    expectThrowsLodestarError(
      () => verifyBlocksSanityChecks(modules, [block], null, {}),
      BlockErrorCode.WOULD_REVERT_FINALIZED_SLOT
    );
  });

  it("FUTURE_SLOT", () => {
    block.message.slot = currentSlot + 1;
    expectThrowsLodestarError(() => verifyBlocksSanityChecks(modules, [block], null, {}), BlockErrorCode.FUTURE_SLOT);
  });

  it("BLACKLISTED_BLOCK", () => {
    modules.blacklistedBlocks.set(toRootHex(ssz.phase0.BeaconBlock.hashTreeRoot(block.message)), null);
    expectThrowsLodestarError(
      () => verifyBlocksSanityChecks(modules, [block], null, {}),
      BlockErrorCode.BLACKLISTED_BLOCK
    );
  });

  it("[OK, OK]", () => {
    const blocks = getValidChain(3);
    const blocksToProcess = [blocks[1], blocks[2]];

    // allBlocks[0] = Genesis, not submitted
    // allBlocks[1] = OK
    // allBlocks[2] = OK
    modules.forkChoice = getForkChoice([blocks[0]]);
    clock.setSlot(3);

    const {relevantBlocks, parentSlots} = verifyBlocksSanityChecks(modules, blocksToProcess, null, {
      ignoreIfKnown: true,
    });

    expect(relevantBlocks).toEqual([blocks[1], blocks[2]]);
    // Also check parentSlots
    expect(parentSlots).toEqual(slots([blocks[0], blocks[1]]));
  });

  it("[ALREADY_KNOWN, OK, OK]", () => {
    const blocks = getValidChain(4);
    const blocksToProcess = [blocks[1], blocks[2], blocks[3]];

    // allBlocks[0] = Genesis, not submitted
    // allBlocks[1] = ALREADY_KNOWN
    // allBlocks[2] = OK
    // allBlocks[3] = OK
    modules.forkChoice = getForkChoice([blocks[0], blocks[1]]);
    clock.setSlot(4);

    const {relevantBlocks} = verifyBlocksSanityChecks(modules, blocksToProcess, null, {
      ignoreIfKnown: true,
    });

    expectBlocks(relevantBlocks, [blocks[2], blocks[3]], blocks);
  });

  it("[ALREADY_KNOWN with unknown parent payload, OK]", () => {
    const gloasConfig = createChainForkConfig({...config, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 0});
    // ancestor of an unfinalized anchor, fork choice does not know the payload of its parent
    const knownBlock = ssz.gloas.SignedBeaconBlock.defaultValue();
    knownBlock.message.slot = 2;
    const knownRoot = ssz.gloas.BeaconBlock.hashTreeRoot(knownBlock.message);
    const newBlock = ssz.gloas.SignedBeaconBlock.defaultValue();
    newBlock.message.slot = 3;
    newBlock.message.parentRoot = knownRoot;

    const knownProtoBlock = {slot: 2} as ProtoBlock;
    forkChoice.hasBlockHex.mockImplementation((root) => root === toRootHex(knownRoot));
    forkChoice.getBlockHexAndBlockHash.mockImplementation((root) =>
      root === toRootHex(knownRoot) ? knownProtoBlock : null
    );
    clock.setSlot(3);

    const {relevantBlocks, parentSlots, parentBlock} = verifyBlocksSanityChecks(
      {...modules, config: gloasConfig},
      [knownBlock, newBlock],
      null,
      {ignoreIfKnown: true}
    );

    expect(relevantBlocks).toEqual([newBlock]);
    expect(parentSlots).toEqual([2]);
    expect(parentBlock).toBe(knownProtoBlock);
  });

  it("[WOULD_REVERT_FINALIZED_SLOT, OK, OK]", () => {
    const finalizedEpoch = 5;
    const finalizedSlot = computeStartSlotAtEpoch(finalizedEpoch);
    const blocks = getValidChain(4, finalizedSlot - 1);
    const blocksToProcess = [blocks[1], blocks[2], blocks[3]];

    // allBlocks[0] = Genesis, not submitted
    // allBlocks[1] = WOULD_REVERT_FINALIZED_SLOT + ALREADY_KNOWN
    // allBlocks[2] = OK
    // allBlocks[3] = OK
    modules.forkChoice = getForkChoice([blocks[0], blocks[1]], finalizedEpoch);
    clock.setSlot(finalizedSlot + 4);

    const {relevantBlocks} = verifyBlocksSanityChecks(modules, blocksToProcess, null, {
      ignoreIfFinalized: true,
    });

    expectBlocks(relevantBlocks, [blocks[2], blocks[3]], blocks);
  });
});

/**
 * Wrap verifyBlocksSanityChecks to deal with SignedBeaconBlock instead of BlockImport
 */
function verifyBlocksSanityChecks(
  modules: Parameters<typeof verifyBlocksImportSanityChecks>[0],
  blocks: SignedBeaconBlock[],
  payloadEnvelopes: Parameters<typeof verifyBlocksImportSanityChecks>[2],
  opts: Parameters<typeof verifyBlocksImportSanityChecks>[3]
): {relevantBlocks: SignedBeaconBlock[]; parentSlots: Slot[]; parentBlock: ProtoBlock | null} {
  const {relevantBlocks, parentSlots, parentBlock} = verifyBlocksImportSanityChecks(
    modules,
    blocks.map((block) => {
      const blockRootHex = toHex(
        modules.config.getForkTypes(block.message.slot).BeaconBlock.hashTreeRoot(block.message)
      );
      const forkName = modules.config.getForkName(block.message.slot);
      const props = {
        blockRootHex,
        forkName,
        daOutOfRange: true,
        source: BlockInputSource.byRange,
        seenTimestampSec: Math.floor(Date.now() / 1000),
      };
      if (isForkPostGloas(forkName)) {
        return BlockInputNoData.createFromBlock({...props, block: block as SignedBeaconBlock<ForkPostGloas>});
      }
      if (isForkPostDeneb(forkName)) {
        throw Error("This sanity-check helper does not construct data sidecars");
      }
      return BlockInputPreData.createFromBlock({...props, block: block as SignedBeaconBlock<ForkPreDeneb>});
    }),
    payloadEnvelopes,
    opts
  );
  return {
    relevantBlocks: relevantBlocks.map((blockInput) => blockInput.getBlock() as SignedBeaconBlock),
    parentSlots,
    parentBlock,
  };
}

function getValidChain(count: number, initialSlot = 0): phase0.SignedBeaconBlock[] {
  const blocks: phase0.SignedBeaconBlock[] = [];

  for (let i = 0; i < count; i++) {
    const block = ssz.phase0.SignedBeaconBlock.defaultValue();
    if (i === 0) {
      block.message.slot = initialSlot;
      block.message.parentRoot = ssz.Root.defaultValue();
    } else {
      block.message.slot = blocks[i - 1].message.slot + 1;
      block.message.parentRoot = ssz.phase0.BeaconBlock.hashTreeRoot(blocks[i - 1].message);
    }
    blocks.push(block);
  }

  return blocks;
}

function getForkChoice(knownBlocks: phase0.SignedBeaconBlock[], finalizedEpoch = 0): IForkChoice {
  const blocks = new Map<string, ProtoBlock>();
  for (const block of knownBlocks) {
    const protoBlock = toProtoBlock(block);
    blocks.set(protoBlock.blockRoot, protoBlock);
  }

  return {
    getBlockHexDefaultStatus(blockRoot) {
      return blocks.get(blockRoot) ?? null;
    },
    hasBlockHex(blockRoot) {
      return blocks.has(blockRoot);
    },
    getFinalizedCheckpoint() {
      return {epoch: finalizedEpoch, root: Buffer.alloc(32), rootHex: ""};
    },
  } as Partial<IForkChoice> as IForkChoice;
}

function toProtoBlock(block: phase0.SignedBeaconBlock): ProtoBlock {
  return {
    slot: block.message.slot,
    blockRoot: toHex(ssz.phase0.BeaconBlock.hashTreeRoot(block.message)),
    parentRoot: toHex(block.message.parentRoot),
    stateRoot: toHex(block.message.stateRoot),
  } as Partial<ProtoBlock> as ProtoBlock;
}

function slots(blocks: SignedBeaconBlock[]): Slot[] {
  return blocks.map((block) => block.message.slot);
}

/** Since blocks have no meaning compare the indexes against `allBlocks` */
function expectBlocks(
  expectedBlocks: SignedBeaconBlock[],
  actualBlocks: SignedBeaconBlock[],
  allBlocks: SignedBeaconBlock[]
): void {
  function indexOfBlocks(blocks: SignedBeaconBlock[]): number[] {
    return blocks.map((block) => allBlocks.indexOf(block));
  }

  expect(indexOfBlocks(actualBlocks)).toEqual(indexOfBlocks(expectedBlocks));
}
