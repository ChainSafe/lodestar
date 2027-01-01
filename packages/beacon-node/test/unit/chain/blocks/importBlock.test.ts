import {describe, expect, it, vi} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {config as configDef} from "@lodestar/config/default";
import {
  ExecutionStatus,
  ForkChoiceError,
  ForkChoiceErrorCode,
  InvalidBlockCode,
  PayloadStatus,
} from "@lodestar/fork-choice";
import {ForkName} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {BlockInputNoData, BlockInputPreData} from "../../../../src/chain/blocks/blockInput/blockInput.js";
import {BlockInputSource} from "../../../../src/chain/blocks/blockInput/types.js";
import {importBlock} from "../../../../src/chain/blocks/importBlock.js";
import {FullyVerifiedBlock} from "../../../../src/chain/blocks/types.js";
import type {BeaconChain} from "../../../../src/chain/chain.js";
import {BlockError, BlockErrorCode} from "../../../../src/chain/errors/index.js";
import {getMockedLogger} from "../../../mocks/loggerMock.js";
import {generateProtoBlock} from "../../../utils/typeGenerator.js";

describe("chain / blocks / importBlock", () => {
  const config = createChainForkConfig({...configDef, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 0});
  const parentRoot = Buffer.alloc(32, 1);
  const parentBlockHash = Buffer.alloc(32, 2);

  function importGloasBlock(onBlockError: Error) {
    const block = ssz.gloas.SignedBeaconBlock.defaultValue();
    block.message.slot = 1;
    block.message.parentRoot = parentRoot;
    block.message.body.signedExecutionPayloadBid.message.parentBlockHash = parentBlockHash;
    const blockInput = BlockInputNoData.createFromBlock({
      block,
      blockRootHex: toRootHex(ssz.gloas.BeaconBlock.hashTreeRoot(block.message)),
      forkName: ForkName.gloas,
      daOutOfRange: false,
      source: BlockInputSource.gossip,
      seenTimestampSec: 0,
    });

    const forkChoice = {
      getTime: vi.fn().mockReturnValue(1),
      getFinalizedCheckpoint: vi.fn().mockReturnValue({epoch: 0}),
      onBlock: vi.fn().mockImplementation(() => {
        throw onBlockError;
      }),
    };
    const chain = {
      config,
      forkChoice,
      checkpointBalancesCache: {processState: vi.fn()},
      logger: getMockedLogger(),
      clock: {secFromSlot: vi.fn().mockReturnValue(0), msFromSlot: vi.fn().mockReturnValue(0)},
      unfinalizedBlockWrites: {
        waitForSpace: vi.fn().mockResolvedValue(undefined),
        push: vi.fn().mockResolvedValue(undefined),
      },
    } as unknown as BeaconChain;

    const fullyVerifiedBlock: FullyVerifiedBlock = {
      blockInput,
      postState: {genesisTime: 0} as IBeaconStateView,
      parentBlockSlot: 0,
      proposerBalanceDelta: 0,
      dataAvailabilityStatus: DataAvailabilityStatus.NotRequired,
      indexedAttestations: [],
      seenTimestampSec: 0,
      executionStatus: ExecutionStatus.Valid,
    };

    return importBlock.call(chain, fullyVerifiedBlock, {});
  }

  it("reports a parent invalidated during verification as PARENT_EXECUTION_INVALID", async () => {
    const result = importGloasBlock(
      new ForkChoiceError({
        code: ForkChoiceErrorCode.INVALID_BLOCK,
        err: {
          code: InvalidBlockCode.PARENT_EXECUTION_INVALID,
          root: toRootHex(parentRoot),
          hash: toRootHex(parentBlockHash),
        },
      })
    );

    await expect(result).rejects.toBeInstanceOf(BlockError);
    await expect(result).rejects.toMatchObject({
      type: {code: BlockErrorCode.PARENT_EXECUTION_INVALID, parentRoot: toRootHex(parentRoot)},
    });
  });

  it("reports a payload fork choice already invalidated as EXECUTION_ENGINE_INVALID", async () => {
    const result = importGloasBlock(
      new ForkChoiceError({
        code: ForkChoiceErrorCode.INVALID_BLOCK,
        err: {code: InvalidBlockCode.EXECUTION_INVALID, root: toRootHex(parentRoot), hash: toRootHex(parentBlockHash)},
      })
    );

    await expect(result).rejects.toBeInstanceOf(BlockError);
    await expect(result).rejects.toMatchObject({type: {code: BlockErrorCode.EXECUTION_ENGINE_INVALID}});
  });

  it("rethrows any other fork choice error", async () => {
    const error = new ForkChoiceError({
      code: ForkChoiceErrorCode.INVALID_BLOCK,
      err: {code: InvalidBlockCode.UNKNOWN_PARENT, root: toRootHex(parentRoot), hash: toRootHex(parentBlockHash)},
    });

    await expect(importGloasBlock(error)).rejects.toBe(error);
  });

  it("skips shouldOverrideForkChoiceUpdate suppression for Gloas blocks while preserving it pre-Gloas", async () => {
    async function runImport(forkName: ForkName.gloas | ForkName.capella) {
      const forkConfig =
        forkName === ForkName.gloas
          ? config
          : createChainForkConfig({...configDef, CAPELLA_FORK_EPOCH: 0, DENEB_FORK_EPOCH: Infinity});
      let blockRootHex: string;
      let blockInput: BlockInputNoData | BlockInputPreData;
      if (forkName === ForkName.gloas) {
        const block = ssz.gloas.SignedBeaconBlock.defaultValue();
        block.message.slot = 1;
        block.message.parentRoot = parentRoot;
        block.message.body.signedExecutionPayloadBid.message.parentBlockHash = parentBlockHash;
        blockRootHex = toRootHex(ssz.gloas.BeaconBlock.hashTreeRoot(block.message));
        blockInput = BlockInputNoData.createFromBlock({
          block,
          blockRootHex,
          forkName,
          daOutOfRange: false,
          source: BlockInputSource.gossip,
          seenTimestampSec: 0,
        });
      } else {
        const block = ssz.capella.SignedBeaconBlock.defaultValue();
        block.message.slot = 1;
        block.message.parentRoot = parentRoot;
        blockRootHex = toRootHex(ssz.capella.BeaconBlock.hashTreeRoot(block.message));
        blockInput = BlockInputPreData.createFromBlock({
          block,
          blockRootHex,
          forkName,
          daOutOfRange: false,
          source: BlockInputSource.gossip,
          seenTimestampSec: 0,
        });
      }

      const oldHead = generateProtoBlock({
        slot: 0,
        blockRoot: toRootHex(parentRoot),
        executionPayloadBlockHash: toRootHex(parentBlockHash),
        payloadStatus: PayloadStatus.FULL,
      });
      const newHead = generateProtoBlock({
        slot: 1,
        blockRoot: blockRootHex,
        parentRoot: toRootHex(parentRoot),
        executionPayloadBlockHash: toRootHex(parentBlockHash),
        payloadStatus: forkName === ForkName.gloas ? PayloadStatus.EMPTY : PayloadStatus.FULL,
      });

      const shouldOverrideForkChoiceUpdate = vi.fn().mockReturnValue({
        shouldOverrideFcu: true,
        parentBlock: oldHead,
      });
      const notifyForkchoiceUpdate = vi.fn().mockResolvedValue(null);
      let head = oldHead;
      const forkChoice = {
        getTime: vi.fn().mockReturnValue(1),
        getFinalizedCheckpoint: vi.fn().mockReturnValue({epoch: 0}),
        onBlock: vi.fn().mockReturnValue(newHead),
        getHead: vi.fn().mockImplementation(() => head),
        getBlockHexDefaultStatus: vi.fn().mockReturnValue(oldHead),
        getConfirmedRoot: vi.fn().mockReturnValue(oldHead.blockRoot),
        getConfirmedBlock: vi.fn().mockReturnValue(oldHead),
        getFinalizedBlock: vi.fn().mockReturnValue(oldHead),
        shouldOverrideForkChoiceUpdate,
      };
      const chain = {
        config: forkConfig,
        opts: {disableImportExecutionFcU: false},
        forkChoice,
        recomputeForkChoiceHead: vi.fn().mockImplementation(() => {
          head = newHead;
          return newHead;
        }),
        regen: {processState: vi.fn()},
        beaconProposerCache: {has: vi.fn().mockReturnValue(true)},
        executionEngine: {notifyForkchoiceUpdate},
        singleAttestationPool: {isEmpty: vi.fn().mockReturnValue(true)},
        seenPayloadEnvelopeInputCache: {pruneBelowParent: vi.fn()},
        checkpointBalancesCache: {processState: vi.fn()},
        emitter: {listenerCount: vi.fn().mockReturnValue(0)},
        reprocessController: {onBlockImported: vi.fn()},
        logger: getMockedLogger(),
        clock: {
          currentSlot: 1,
          secFromSlot: vi.fn().mockReturnValue(4),
          msFromSlot: vi.fn().mockReturnValue(4000),
          slotWithFutureTolerance: vi.fn().mockReturnValue(1),
        },
        unfinalizedBlockWrites: {
          waitForSpace: vi.fn().mockResolvedValue(undefined),
          push: vi.fn().mockResolvedValue(undefined),
        },
      } as unknown as BeaconChain;

      const postState = {
        forkName,
        genesisTime: 0,
        slot: 1,
        isExecutionStateType: true,
        getBeaconProposer: vi.fn().mockReturnValue(7),
        isStateValidatorsNodesPopulated: vi.fn().mockReturnValue(true),
      } as unknown as IBeaconStateView;

      await importBlock.call(
        chain,
        {
          blockInput,
          postState,
          parentBlockSlot: 0,
          proposerBalanceDelta: 0,
          dataAvailabilityStatus: DataAvailabilityStatus.NotRequired,
          indexedAttestations: [],
          seenTimestampSec: 0,
          executionStatus: ExecutionStatus.Valid,
        },
        {}
      );
      return {shouldOverrideForkChoiceUpdate, notifyForkchoiceUpdate};
    }

    const gloas = await runImport(ForkName.gloas);
    expect(gloas.shouldOverrideForkChoiceUpdate).not.toHaveBeenCalled();
    expect(gloas.notifyForkchoiceUpdate).toHaveBeenCalledOnce();

    const preGloas = await runImport(ForkName.capella);
    expect(preGloas.shouldOverrideForkChoiceUpdate).toHaveBeenCalledOnce();
    expect(preGloas.notifyForkchoiceUpdate).not.toHaveBeenCalled();
  });
});
