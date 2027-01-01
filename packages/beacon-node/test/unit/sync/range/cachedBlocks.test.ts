import {describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {ISignatureSet, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {SignedBeaconBlock, Slot, fulu, ssz} from "@lodestar/types";
import {byteArrayEquals, toRootHex} from "@lodestar/utils";
import {BlockInputSource, IBlockInput} from "../../../../src/chain/blocks/blockInput/types.js";
import {ChainEventEmitter} from "../../../../src/chain/emitter.js";
import {BlockError, BlockErrorCode} from "../../../../src/chain/errors/index.js";
import {ZERO_HASH} from "../../../../src/constants/index.js";
import {PeerAction} from "../../../../src/network/index.js";
import {RangeSync} from "../../../../src/sync/range/range.js";
import {DownloadByRangeErrorCode} from "../../../../src/sync/utils/downloadByRange.js";
import {SerializedCache} from "../../../../src/util/serializedCache.js";
import {getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";
import {getMockedNetwork} from "../../../mocks/mockedNetwork.js";
import {
  FULU_FORK_EPOCH,
  clock,
  custodyConfig,
  config as forkConfig,
  generateBlock,
  generateBlockWithColumnSidecars,
} from "../../../utils/blocksAndData.js";

const {SeenBlockInput} = await vi.importActual<
  typeof import("../../../../src/chain/seenCache/seenGossipBlockInput.js")
>("../../../../src/chain/seenCache/seenGossipBlockInput.js");

const VALID_SIGNATURE = Buffer.alloc(96, 1);
const INVALID_SIGNATURE = Buffer.alloc(96, 2);

describe("sync / range / cached block with an invalid proposer signature", () => {
  const config = createBeaconConfig(forkConfig, ZERO_HASH);
  const startSlot = computeStartSlotAtEpoch(FULU_FORK_EPOCH);
  const invalidSlots = [startSlot + 1, startSlot + 3];

  // Only the first block has columns, the slot between the invalid blocks is empty
  const forkName = ForkName.fulu;
  const first = generateBlockWithColumnSidecars({forkName, slot: startSlot, parentRoot: ZERO_HASH});
  const second = generateBlock({forkName, slot: invalidSlots[0], parentRoot: first.blockRoot});
  const third = generateBlock({forkName, slot: invalidSlots[1], parentRoot: second.blockRoot});
  const target = generateBlock({forkName, slot: startSlot + SLOTS_PER_EPOCH, parentRoot: third.blockRoot});
  const blocks = [first, second, third, target].map(({block}) => ({...block, signature: VALID_SIGNATURE}));
  const columnSidecars = first.columnSidecars.map((c) => ({
    ...c,
    signedBlockHeader: {...c.signedBlockHeader, signature: VALID_SIGNATURE},
  }));
  const invalidBlocks = blocks.map((block) =>
    invalidSlots.includes(block.message.slot) ? {...block, signature: INVALID_SIGNATURE} : block
  );

  /** Runs a finalized sync to the end, the first peer is asked for the first batch */
  async function sync({
    peers,
    liarColumns = custodyConfig.sampledColumns,
    cachedBlocks = [],
    replaceCachedBlocks = false,
  }: {
    peers: string[];
    liarColumns?: number[];
    cachedBlocks?: SignedBeaconBlock[];
    /** Another sync chain replaces the cached blocks while the first batch still holds the ones of the liar */
    replaceCachedBlocks?: boolean;
  }) {
    const chain = getMockedBeaconChain({config});
    const seenBlockInputCache = new SeenBlockInput({
      config,
      clock,
      custodyConfig,
      chainEvents: new ChainEventEmitter(),
      signal: new AbortController().signal,
      serializedCache: new SerializedCache(),
      metrics: null,
    });
    const setCachedBlocks = (blocks: SignedBeaconBlock[]): void => {
      for (const block of blocks) {
        const blockRootHex = toRootHex(ssz.fulu.BeaconBlock.hashTreeRoot(block.message as fulu.BeaconBlock));
        seenBlockInputCache.remove(blockRootHex);
        seenBlockInputCache.getByBlock({
          block,
          blockRootHex,
          source: BlockInputSource.byRange,
          seenTimestampSec: 0,
          peerIdStr: "disconnected",
        });
      }
    };
    setCachedBlocks(cachedBlocks);
    const segments: IBlockInput[][] = [];
    const importedRoots = new Set<string>();
    Object.assign(chain, {
      anchorStateLatestBlockSlot: 0,
      clock,
      custodyConfig,
      seenBlockInputCache,
      bls: {
        verifySignatureSets: async (sets: ISignatureSet[]) =>
          sets.every(({signature}) => byteArrayEquals(signature, VALID_SIGNATURE)),
      },
      processChainSegment: async (segment: IBlockInput[]) => {
        segments.push(segment);
        const invalid = segment.find((b) => !byteArrayEquals(b.getBlock().signature, VALID_SIGNATURE));
        if (invalid) {
          throw new BlockError(invalid.getBlock(), {
            code: BlockErrorCode.INVALID_SIGNATURE,
            state: chain.getHeadState(),
          });
        }
        for (const {blockRootHex} of segment) importedRoots.add(blockRootHex);
        return {orphaned: [], skipped: false};
      },
    });
    chain.getHeadState.mockReturnValue({forkName} as ReturnType<typeof chain.getHeadState>);
    chain.forkChoice.getFinalizedCheckpoint.mockReturnValue({epoch: FULU_FORK_EPOCH} as never);
    chain.forkChoice.hasBlock.mockImplementation((root) => importedRoots.has(toRootHex(root)));

    const reportPeer = vi.fn();
    const network = Object.assign(getMockedNetwork(), {
      sendBeaconBlocksByRange: async (peer: string, req: {startSlot: Slot; count: number}) => {
        if (replaceCachedBlocks && peer !== "liar" && req.startSlot < target.block.message.slot)
          setCachedBlocks(blocks);
        return (peer === "liar" ? invalidBlocks : blocks).filter(
          ({message: {slot}}) => slot >= req.startSlot && slot < req.startSlot + req.count
        );
      },
      sendDataColumnSidecarsByRange: async (_peer: string, req: fulu.DataColumnSidecarsByRangeRequest) =>
        req.startSlot === startSlot ? columnSidecars.filter(({index}) => req.columns.includes(index)) : [],
      getConnectedPeerSyncMeta: (peerId: string) => ({
        peerId,
        client: "",
        custodyColumns: peerId === "liar" ? liarColumns : custodyConfig.sampledColumns,
        earliestAvailableSlot: 0,
      }),
      reStatusPeers: async () => {},
      reportPeer,
    });
    const rangeSync = new RangeSync({chain, network, config, logger: chain.logger, metrics: null});
    const localStatus = {...ssz.fulu.Status.defaultValue(), finalizedEpoch: FULU_FORK_EPOCH};
    const remoteStatus = {...localStatus, finalizedEpoch: FULU_FORK_EPOCH + 1, finalizedRoot: target.blockRoot};
    for (const peer of peers) rangeSync.addPeer(peer, localStatus, remoteStatus);

    await vi.waitFor(() => expect(rangeSync.getSyncChainsDebugState()).toEqual([]));
    return {segments, segmentLengths: segments.map((segment) => segment.length), reportPeer};
  }

  it("replaces it with the block of the next peer and only reports the peer that sent it", async () => {
    const {segments, segmentLengths, reportPeer} = await sync({peers: ["liar", "honest1", "honest2"]});

    expect(segmentLengths).toEqual([3, 3, 1]);
    // Valid blocks stay cached, they can have columns that no other peer has
    expect(segments[1][0]).toBe(segments[0][0]);
    expect(reportPeer).toHaveBeenCalledExactlyOnceWith("liar", PeerAction.LowToleranceError, expect.any(String));
  });

  it.each([{replaceCachedBlocks: false}, {replaceCachedBlocks: true}])(
    "downloads the batch again if it holds more invalid blocks than the next peer is asked for, replaced in the cache: $replaceCachedBlocks",
    async ({replaceCachedBlocks}) => {
      // The next peer is asked for the missing column and the blocks from the empty slot on
      const {segmentLengths, reportPeer} = await sync({
        peers: ["liar", "honest1", "honest2"],
        liarColumns: custodyConfig.sampledColumns.slice(1),
        replaceCachedBlocks,
      });

      expect(segmentLengths).toEqual([3, 1]);
      expect(reportPeer).toHaveBeenCalledExactlyOnceWith(
        "liar",
        PeerAction.LowToleranceError,
        DownloadByRangeErrorCode.INVALID_CACHED_BLOCK
      );
    }
  );

  it("replaces it if it was cached by an earlier sync chain or a rejected download", async () => {
    const {segmentLengths, reportPeer} = await sync({peers: ["honest1", "honest2"], cachedBlocks: invalidBlocks});

    expect(segmentLengths).toEqual([3, 1]);
    expect(reportPeer).not.toHaveBeenCalled();
  });

  it("keeps a valid block if a peer sends it with an invalid signature", async () => {
    const {segmentLengths, reportPeer} = await sync({peers: ["liar", "honest1"], cachedBlocks: blocks});

    expect(segmentLengths).toEqual([3, 1]);
    expect(reportPeer).not.toHaveBeenCalled();
  });
});
