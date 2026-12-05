import {afterEach, describe, expect, it, vi} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {config} from "@lodestar/config/default";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {RequestError, RequestErrorCode} from "@lodestar/reqresp";
import {computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Epoch, Slot, phase0, ssz} from "@lodestar/types";
import {Logger, fromHex, toRootHex} from "@lodestar/utils";
import {BlockInputNoData, BlockInputPreData} from "../../../../src/chain/blocks/blockInput/blockInput.js";
import {BlockInputSource, IBlockInput} from "../../../../src/chain/blocks/blockInput/types.js";
import {PayloadEnvelopeInput} from "../../../../src/chain/blocks/payloadEnvelopeInput/payloadEnvelopeInput.js";
import {PayloadEnvelopeInputSource} from "../../../../src/chain/blocks/payloadEnvelopeInput/types.js";
import {BlockError, BlockErrorCode} from "../../../../src/chain/errors/index.js";
import {ZERO_HASH} from "../../../../src/constants/index.js";
import {ExecutionPayloadStatus} from "../../../../src/execution/index.js";
import type {Metrics} from "../../../../src/metrics/metrics.js";
import {PeerAction} from "../../../../src/network/index.js";
import {MAX_BATCH_DOWNLOAD_ATTEMPTS, MAX_BATCH_PROCESSING_ATTEMPTS} from "../../../../src/sync/constants.js";
import {BatchError, BatchErrorCode} from "../../../../src/sync/range/batch.js";
import {ChainTarget, SyncChain, SyncChainFns} from "../../../../src/sync/range/chain.js";
import {DownloadByRangeError, DownloadByRangeErrorCode} from "../../../../src/sync/utils/downloadByRange.js";
import {RangeSyncType} from "../../../../src/sync/utils/remoteSyncType.js";
import {Clock} from "../../../../src/util/clock.js";
import {CustodyConfig} from "../../../../src/util/dataColumns.js";
import {linspace} from "../../../../src/util/numpy.js";
import {getMockedLogger} from "../../../mocks/loggerMock.js";
import {getRandPeerIdStr, validPeerIdStr} from "../../../utils/peer.js";

describe("sync / range / chain", () => {
  const testCases: {
    id: string;
    startEpoch: Epoch;
    targetEpoch: Epoch;
    badBlocks?: Set<Slot>;
    skippedSlots?: Set<Slot>;
  }[] = [
    {
      id: "Simulate sync with no issues",
      startEpoch: 0,
      targetEpoch: 16,
    },
    {
      // more 0-block epochs in a row than MAX_LOOK_AHEAD_EPOCHS, as on pq-devnet-0 (epochs 128..164)
      id: "Simulate sync with 5 epochs of skipped slots",
      startEpoch: 0,
      targetEpoch: 16,
      skippedSlots: new Set(linspace(3 * SLOTS_PER_EPOCH, 8 * SLOTS_PER_EPOCH - 1)),
    },
    // As of https://github.com/ChainSafe/lodestar/pull/8150, we abort the batch after a single processing error
    // {
    //   id: "Simulate sync with multiple ranges of bad blocks",
    //   startEpoch: 0,
    //   targetEpoch: 16,
    //   badBlocks: new Set(linspace(3 * SLOTS_PER_EPOCH, 10 * SLOTS_PER_EPOCH)),
    // },
    {
      id: "Simulate sync when right on genesis epoch",
      startEpoch: 0,
      targetEpoch: 0,
    },
    {
      id: "Simulate sync that must be completed immediately",
      startEpoch: 20,
      targetEpoch: 16,
    },
  ];

  // Helper variables to trigger errors
  const peer = validPeerIdStr;
  const logger = testLogger();
  const ACCEPT_BLOCK = Buffer.alloc(96, 0);
  const REJECT_BLOCK = Buffer.alloc(96, 1);
  const zeroBlockBody = ssz.phase0.BeaconBlockBody.defaultValue();
  const interval: NodeJS.Timeout | null = null;
  const nodeId = fromHex("cdbee32dc3c50e9711d22be5565c7e44ff6108af663b2dc5abd2df573d2fa83f");
  const custodyConfig = new CustodyConfig({
    nodeId,
    config,
  });

  const reportPeer: SyncChainFns["reportPeer"] = () => {};
  const getConnectedPeerSyncMeta: SyncChainFns["getConnectedPeerSyncMeta"] = (peerId) => {
    return {
      peerId,
      client: "CLIENT_AGENT",
      custodyColumns: [],
    };
  };
  const pruneBlockInputs: SyncChainFns["pruneBlockInputs"] = (_) => {};
  const hasBlock: SyncChainFns["hasBlock"] = () => true;

  afterEach(() => {
    if (interval !== null) clearInterval(interval);
  });

  for (const {id, startEpoch, targetEpoch, badBlocks, skippedSlots} of testCases) {
    it(id, async () => {
      const processChainSegment: SyncChainFns["processChainSegment"] = async (blocks) => {
        for (const blockInput of blocks) {
          const block = blockInput.getBlock();
          if (block.signature === ACCEPT_BLOCK) continue;
          if (block.signature === REJECT_BLOCK) throw Error("REJECT_BLOCK");
        }
      };

      const downloadByRange: SyncChainFns["downloadByRange"] = async (_peer, request, _partialDownload) => {
        const blocks: IBlockInput[] = [];
        for (let i = request.startSlot; i < request.startSlot + request.count; i += 1) {
          if (skippedSlots?.has(i)) {
            continue; // Skip
          }

          // Only reject once to prevent an infinite loop
          const shouldReject = badBlocks?.has(i);
          if (shouldReject) badBlocks?.delete(i);
          blocks.push(
            BlockInputPreData.createFromBlock({
              block: {
                message: generateEmptyBlock(i),
                signature: shouldReject ? REJECT_BLOCK : ACCEPT_BLOCK,
              },
              blockRootHex: "0x00",
              forkName: config.getForkName(i),
              daOutOfRange: false,
              source: BlockInputSource.byRange,
              seenTimestampSec: Math.floor(Date.now() / 1000),
            })
          );
        }
        return {result: {blocks, payloadEnvelopes: null}, warnings: null};
      };

      const target: ChainTarget = {slot: computeStartSlotAtEpoch(targetEpoch), root: ZERO_HASH};
      const syncType = RangeSyncType.Finalized;

      await new Promise<void>((resolve, reject) => {
        const onEnd: SyncChainFns["onEnd"] = (err) => (err ? reject(err) : resolve());
        const clock = new Clock({config, genesisTime: 0, signal: new AbortController().signal});
        const initialSync = new SyncChain(
          startEpoch,
          target,
          syncType,
          logSyncChainFns(logger, {
            processChainSegment,
            downloadByRange,
            getConnectedPeerSyncMeta,
            reportPeer,
            pruneBlockInputs,
            hasBlock,
            onEnd,
          }),
          {config, logger, clock, custodyConfig, metrics: null},
          undefined
        );

        const peers = [peer];
        for (const peer of peers) initialSync.addPeer(peer, target);

        initialSync.startSyncing(startEpoch);
      });
    });
  }

  // 0-block epochs 3..7 sit between the parent batch (epoch 2) and the batch at epoch 8, whose first block fails once
  // with PARENT_BLOCK_UNKNOWN. The parent batch and the 0-block batches after it must be downloaded again together
  it.each([
    {
      fault: "ParentBatch, first block at batch.startSlot",
      skipFrom: 3 * SLOTS_PER_EPOCH,
      failSlot: 8 * SLOTS_PER_EPOCH,
      expectParentRedownload: true,
    },
    {
      fault: "Ambiguous, parent batch without tail block",
      skipFrom: 3 * SLOTS_PER_EPOCH - 1,
      failSlot: 8 * SLOTS_PER_EPOCH + 1,
      expectParentRedownload: true,
    },
    {
      fault: "Ambiguous, parent batch with tail block",
      skipFrom: 3 * SLOTS_PER_EPOCH,
      failSlot: 8 * SLOTS_PER_EPOCH + 1,
      expectParentRedownload: true,
    },
  ])(
    "recovers from a processing fault after 0-block epochs: $fault",
    async ({skipFrom, failSlot, expectParentRedownload}) => {
      const parentBatchStartSlot = 2 * SLOTS_PER_EPOCH;
      let failed = false;
      let parentRedownloads = 0;

      const processChainSegment: SyncChainFns["processChainSegment"] = async (blocks) => {
        const firstBlock = blocks[0];
        if (!failed && firstBlock?.slot === failSlot) {
          failed = true;
          throw new BlockError(firstBlock.getBlock(), {code: BlockErrorCode.PARENT_BLOCK_UNKNOWN, parentRoot: "0x00"});
        }
      };

      const downloadByRange: SyncChainFns["downloadByRange"] = async (_peer, request) => {
        if (failed && request.startSlot === parentBatchStartSlot) parentRedownloads++;
        const blocks: IBlockInput[] = [];
        for (let i = request.startSlot; i < request.startSlot + request.count; i++) {
          if (i >= skipFrom && i < failSlot) continue;
          blocks.push(
            BlockInputPreData.createFromBlock({
              block: {message: generateEmptyBlock(i), signature: ACCEPT_BLOCK},
              blockRootHex: "0x00",
              forkName: config.getForkName(i),
              daOutOfRange: false,
              source: BlockInputSource.byRange,
              seenTimestampSec: Math.floor(Date.now() / 1000),
            })
          );
        }
        return {result: {blocks, payloadEnvelopes: null}, warnings: null};
      };

      const target: ChainTarget = {slot: computeStartSlotAtEpoch(12), root: ZERO_HASH};
      await new Promise<void>((resolve, reject) => {
        const syncChain = new SyncChain(
          0,
          target,
          RangeSyncType.Finalized,
          logSyncChainFns(logger, {
            processChainSegment,
            downloadByRange,
            getConnectedPeerSyncMeta,
            reportPeer,
            pruneBlockInputs,
            hasBlock,
            onEnd: (err) => (err ? reject(err) : resolve()),
          }),
          {
            config,
            logger,
            clock: new Clock({config, genesisTime: 0, signal: new AbortController().signal}),
            custodyConfig,
            metrics: null,
          },
          undefined
        );
        syncChain.addPeer(peer, target);
        syncChain.startSyncing(0);
      });

      expect(failed).toBe(true);
      expect(parentRedownloads > 0).toBe(expectParentRedownload);
    }
  );

  // A lying peer returns 0 blocks for an epoch with blocks, the epoch must be downloaded again from the honest peer.
  // Target is the first slot of epoch 8, epoch 4 starts with a skipped slot
  it.each([
    // epoch 2 has its tail block, so only the 0-block gap stops the unknown parent from being blamed on epoch 4 alone
    {case: "middle epoch", liedEpoch: 3},
    // no batch with blocks awaits validation, the first 0-block batch is the parent batch of epoch 1
    {case: "first epoch", liedEpoch: 0},
    // the terminal batch has 0 blocks but the target block is not known
    {case: "terminal epoch", liedEpoch: 8},
  ])("recovers from a peer returning 0 blocks for an epoch with blocks: $case", async ({liedEpoch}) => {
    const peers = [peer, await getRandPeerIdStr()];
    // Whichever peer is asked for the epoch first lies, the other one is honest
    let liar: string | null = null;
    const skipped = new Set([4 * SLOTS_PER_EPOCH]);
    const imported = new Set<Slot>();
    const liedEpochServedBy = new Map<string, number>();

    const parentSlotOf = (slot: Slot): Slot | null => {
      for (let s = slot - 1; s >= 0; s--) {
        if (!skipped.has(s)) return s;
      }
      return null;
    };

    const processChainSegment: SyncChainFns["processChainSegment"] = async (blocks) => {
      for (const blockInput of blocks) {
        const parentSlot = parentSlotOf(blockInput.slot);
        if (parentSlot !== null && !imported.has(parentSlot)) {
          throw new BlockError(blockInput.getBlock(), {code: BlockErrorCode.PARENT_BLOCK_UNKNOWN, parentRoot: "0x00"});
        }
        imported.add(blockInput.slot);
      }
    };

    const downloadByRange: SyncChainFns["downloadByRange"] = async (peerSyncMeta, request) => {
      const blocks: IBlockInput[] = [];
      if (request.startSlot === computeStartSlotAtEpoch(liedEpoch)) {
        liedEpochServedBy.set(peerSyncMeta.peerId, (liedEpochServedBy.get(peerSyncMeta.peerId) ?? 0) + 1);
        liar ??= peerSyncMeta.peerId;
        if (peerSyncMeta.peerId === liar) return {result: {blocks, payloadEnvelopes: null}, warnings: null};
      }
      for (let i = request.startSlot; i < request.startSlot + request.count; i++) {
        if (skipped.has(i)) continue;
        blocks.push(
          BlockInputPreData.createFromBlock({
            block: {message: generateEmptyBlock(i), signature: ACCEPT_BLOCK},
            blockRootHex: "0x00",
            forkName: config.getForkName(i),
            daOutOfRange: false,
            source: BlockInputSource.byRange,
            seenTimestampSec: Math.floor(Date.now() / 1000),
          })
        );
      }
      return {result: {blocks, payloadEnvelopes: null}, warnings: null};
    };

    const target: ChainTarget = {slot: computeStartSlotAtEpoch(8), root: ZERO_HASH};
    const reportPeerSpy = vi.fn();
    await new Promise<void>((resolve, reject) => {
      const syncChain = new SyncChain(
        0,
        target,
        RangeSyncType.Finalized,
        logSyncChainFns(logger, {
          processChainSegment,
          downloadByRange,
          getConnectedPeerSyncMeta,
          reportPeer: reportPeerSpy,
          pruneBlockInputs,
          hasBlock: () => imported.has(target.slot),
          onEnd: (err) => (err ? reject(err) : resolve()),
        }),
        {
          config,
          logger,
          clock: new Clock({config, genesisTime: 0, signal: new AbortController().signal}),
          custodyConfig,
          metrics: null,
        },
        undefined
      );
      for (const p of peers) syncChain.addPeer(p, target);
      syncChain.startSyncing(0);
    });

    // The retry prefers the peer not tried for the batch, so each peer is asked for the lied epoch exactly once
    for (const p of peers) {
      expect(liedEpochServedBy.get(p), `lied epoch requests to ${p === liar ? "liar" : "honest"} peer`).toBe(1);
    }
    expect(imported.has(target.slot)).toBe(true);
    expect(reportPeerSpy).not.toHaveBeenCalled();
  });

  it("fails without reporting peers when the terminal batch keeps returning 0 blocks without the target block", async () => {
    const target: ChainTarget = {slot: computeStartSlotAtEpoch(4), root: ZERO_HASH};
    const imported = new Set<Slot>();
    const reportPeerSpy = vi.fn();
    let terminalRequests = 0;

    const processChainSegment: SyncChainFns["processChainSegment"] = async (blocks) => {
      for (const blockInput of blocks) imported.add(blockInput.slot);
    };

    const downloadByRange: SyncChainFns["downloadByRange"] = async (_peer, request) => {
      const blocks: IBlockInput[] = [];
      if (request.startSlot === target.slot) {
        terminalRequests++;
        return {result: {blocks, payloadEnvelopes: null}, warnings: null};
      }
      for (let i = request.startSlot; i < request.startSlot + request.count; i++) {
        blocks.push(
          BlockInputPreData.createFromBlock({
            block: {message: generateEmptyBlock(i), signature: ACCEPT_BLOCK},
            blockRootHex: "0x00",
            forkName: config.getForkName(i),
            daOutOfRange: false,
            source: BlockInputSource.byRange,
            seenTimestampSec: Math.floor(Date.now() / 1000),
          })
        );
      }
      return {result: {blocks, payloadEnvelopes: null}, warnings: null};
    };

    const err = await new Promise<Error | null>((resolve) => {
      const syncChain = new SyncChain(
        0,
        target,
        RangeSyncType.Finalized,
        logSyncChainFns(logger, {
          processChainSegment,
          downloadByRange,
          getConnectedPeerSyncMeta,
          reportPeer: reportPeerSpy,
          pruneBlockInputs,
          hasBlock: () => imported.has(target.slot),
          onEnd: (err) => resolve(err),
        }),
        {
          config,
          logger,
          clock: new Clock({config, genesisTime: 0, signal: new AbortController().signal}),
          custodyConfig,
          metrics: null,
        },
        undefined
      );
      syncChain.addPeer(peer, target);
      syncChain.startSyncing(0);
    });

    expect(err).toBeInstanceOf(BatchError);
    expect((err as BatchError).type.code).toBe(BatchErrorCode.MAX_PROCESSING_ATTEMPTS);
    expect(terminalRequests).toBe(MAX_BATCH_PROCESSING_ATTEMPTS + 1);
    expect(reportPeerSpy).not.toHaveBeenCalled();
  });

  it.each([
    {receivedSlots: [1, 3], expectedEnvelopeSlots: "[1, 3]"},
    {receivedSlots: [], expectedEnvelopeSlots: "[]"},
  ])("logs only received envelope slots: $expectedEnvelopeSlots", async ({receivedSlots, expectedEnvelopeSlots}) => {
    const gloasConfig = createChainForkConfig({...config, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 0});
    const gloasCustodyConfig = new CustodyConfig({nodeId, config: gloasConfig});
    const log = getMockedLogger();
    const blocks: IBlockInput[] = [];
    const payloadEnvelopes = new Map<Slot, PayloadEnvelopeInput>();

    for (const slot of [3, 1, 2]) {
      const block = ssz.gloas.SignedBeaconBlock.defaultValue();
      block.message.slot = slot;
      const blockRoot = ssz.gloas.BeaconBlock.hashTreeRoot(block.message);
      const blockRootHex = toRootHex(blockRoot);
      blocks.push(
        BlockInputNoData.createFromBlock({
          block,
          blockRootHex,
          forkName: ForkName.gloas,
          daOutOfRange: false,
          source: BlockInputSource.byRange,
          seenTimestampSec: 0,
        })
      );
      const payloadInput = PayloadEnvelopeInput.createFromBlock({
        block,
        blockRootHex,
        forkName: ForkName.gloas,
        sampledColumns: gloasCustodyConfig.sampledColumns,
        custodyColumns: gloasCustodyConfig.custodyColumns,
        daOutOfRange: false,
        source: PayloadEnvelopeInputSource.byRange,
        seenTimestampSec: 0,
      });
      if (receivedSlots.includes(slot)) {
        const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
        envelope.message.beaconBlockRoot = blockRoot;
        envelope.message.payload.slotNumber = slot;
        payloadInput.addPayloadEnvelope({envelope, source: PayloadEnvelopeInputSource.byRange, seenTimestampSec: 0});
      }
      payloadEnvelopes.set(slot, payloadInput);
    }

    const target: ChainTarget = {slot: 3, root: ZERO_HASH};
    const processChainSegment = vi.fn<SyncChainFns["processChainSegment"]>().mockResolvedValue(undefined);
    await new Promise<void>((resolve, reject) => {
      const chain = new SyncChain(
        0,
        target,
        RangeSyncType.Finalized,
        {
          processChainSegment,
          downloadByRange: async () => ({result: {blocks, payloadEnvelopes}, warnings: null}),
          getConnectedPeerSyncMeta: (peerId) => ({
            ...getConnectedPeerSyncMeta(peerId),
            custodyColumns: gloasCustodyConfig.sampledColumns,
            earliestAvailableSlot: 0,
          }),
          reportPeer,
          pruneBlockInputs,
          hasBlock,
          onEnd: (err) => (err ? reject(err) : resolve()),
        },
        {
          config: gloasConfig,
          clock: new Clock({config: gloasConfig, genesisTime: 0, signal: new AbortController().signal}),
          custodyConfig: gloasCustodyConfig,
          logger: log,
          metrics: null,
        },
        undefined
      );
      chain.addPeer(peer, target);
      chain.startSyncing(0);
    });

    expect(processChainSegment).toHaveBeenCalledExactlyOnceWith(blocks, payloadEnvelopes, RangeSyncType.Finalized);
    const expectedLog = expect.objectContaining({envelopeSlots: expectedEnvelopeSlots, blockSlots: "[1-3]"});
    expect(log.debug).toHaveBeenCalledWith("Finished downloading batch by range", expectedLog);
    expect(log.verbose).toHaveBeenCalledWith("Processing batch", expectedLog);
    expect(log.verbose).toHaveBeenCalledWith("Processed batch", expectedLog);
  });

  it("does not self-register a metrics collect fn per SyncChain (leak regression)", () => {
    const headSyncPeers = {addCollect: vi.fn(), set: vi.fn(), reset: vi.fn()};
    const finalizedSyncPeers = {addCollect: vi.fn(), set: vi.fn(), reset: vi.fn()};
    const metrics = {syncRange: {headSyncPeers, finalizedSyncPeers}} as unknown as Metrics;

    const target: ChainTarget = {slot: computeStartSlotAtEpoch(16), root: ZERO_HASH};
    const clock = new Clock({config, genesisTime: 0, signal: new AbortController().signal});
    const fns = logSyncChainFns(logger, {
      processChainSegment: async () => {},
      // never resolves; sync is never started in this test, so it is never called
      downloadByRange: () => new Promise(() => {}),
      getConnectedPeerSyncMeta,
      reportPeer,
      pruneBlockInputs,
      hasBlock,
      onEnd: () => {},
    });

    const chains: SyncChain[] = [];
    for (let i = 0; i < 5; i++) {
      chains.push(
        new SyncChain(
          0,
          target,
          RangeSyncType.Finalized,
          fns,
          {config, logger, clock, custodyConfig, metrics},
          undefined
        )
      );
    }

    // Constructing many SyncChains must not register any collect fn (the leak).
    expect(headSyncPeers.addCollect).not.toHaveBeenCalled();
    expect(finalizedSyncPeers.addCollect).not.toHaveBeenCalled();

    // The collection logic still works when driven explicitly, as RangeSync's single collector does.
    chains[0].scrapeMetrics(metrics);
    expect(finalizedSyncPeers.set).toHaveBeenCalled();

    for (const chain of chains) chain.remove();
  });

  it("Should start with no peers, then sync to target", async () => {
    const startEpoch = 0;
    const targetEpoch = 16;
    const peers = [peer];

    const processChainSegment: SyncChainFns["processChainSegment"] = async () => {};
    const downloadByRange: SyncChainFns["downloadByRange"] = async (_peer, request, _partialDownload) => {
      const blocks: IBlockInput[] = [];
      for (let i = request.startSlot; i < request.startSlot + request.count; i += 1) {
        blocks.push(
          BlockInputPreData.createFromBlock({
            block: {
              message: generateEmptyBlock(i),
              signature: ACCEPT_BLOCK,
            },
            blockRootHex: "0x00",
            forkName: config.getForkName(i),
            seenTimestampSec: Math.floor(Date.now() / 1000),
            daOutOfRange: false,
            source: BlockInputSource.byRange,
          })
        );
      }
      return {result: {blocks, payloadEnvelopes: null}, warnings: null};
    };

    const target: ChainTarget = {slot: computeStartSlotAtEpoch(targetEpoch), root: ZERO_HASH};
    const syncType = RangeSyncType.Finalized;

    await new Promise<void>((resolve, reject) => {
      const onEnd: SyncChainFns["onEnd"] = (err) => (err ? reject(err) : resolve());
      const clock = new Clock({config, genesisTime: 0, signal: new AbortController().signal});
      const initialSync = new SyncChain(
        startEpoch,
        target,
        syncType,
        logSyncChainFns(logger, {
          processChainSegment,
          downloadByRange,
          reportPeer,
          pruneBlockInputs,
          hasBlock,
          getConnectedPeerSyncMeta,
          onEnd,
        }),
        {config, logger, clock, custodyConfig, metrics: null},
        undefined
      );

      // Add peers after some time
      setTimeout(() => {
        for (const peer of peers) initialSync.addPeer(peer, target);
      }, 20);

      initialSync.startSyncing(startEpoch);
    });
  });

  it.each([
    {persistent: false, alternativeLeaves: false},
    {persistent: true, alternativeLeaves: false},
    {persistent: false, alternativeLeaves: true},
  ])(
    "settles a batch after a download timeout (persistent=$persistent, alternativeLeaves=$alternativeLeaves)",
    async ({persistent, alternativeLeaves}) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const clock = new Clock({config, genesisTime: 0, signal: controller.signal});
      const onEnd = vi.fn<SyncChainFns["onEnd"]>();
      let attempts = 0;
      const alternative = "alternative";
      const downloadByRange: SyncChainFns["downloadByRange"] = async ({peerId}) => {
        if (peerId === alternative) {
          throw new RequestError({code: RequestErrorCode.RESP_RATE_LIMITED, rateLimitedUntilMs: Date.now() + 1000});
        }
        if (++attempts === 1 || persistent) throw new RequestError({code: RequestErrorCode.REQUEST_TIMEOUT});
        return {result: {blocks: [], payloadEnvelopes: null}, warnings: null};
      };
      const target = {slot: 0, root: ZERO_HASH};
      const syncChain = new SyncChain(
        0,
        target,
        RangeSyncType.Finalized,
        {
          processChainSegment: async () => {},
          downloadByRange,
          getConnectedPeerSyncMeta,
          reportPeer,
          pruneBlockInputs,
          hasBlock,
          onEnd,
        },
        {config, logger, clock, custodyConfig, metrics: null},
        undefined
      );

      try {
        syncChain.addPeer(peer, target);
        syncChain.startSyncing(0);
        if (alternativeLeaves) {
          syncChain.addPeer(alternative, target);
          await vi.advanceTimersByTimeAsync(0);
          expect(attempts).toBe(1);
          expect(onEnd).not.toHaveBeenCalled();
          syncChain.removePeer(alternative);
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(attempts).toBe(persistent ? MAX_BATCH_DOWNLOAD_ATTEMPTS + 1 : 2);
        expect(syncChain.getPeersToReStatus()).toEqual(persistent ? [] : [peer]);
        if (persistent) {
          expect(onEnd).toHaveBeenCalledWith(
            expect.objectContaining({type: expect.objectContaining({code: BatchErrorCode.MAX_DOWNLOAD_ATTEMPTS})}),
            null
          );
        } else {
          expect(onEnd).toHaveBeenCalledWith(null, target);
        }
      } finally {
        syncChain.remove();
        controller.abort();
        vi.useRealTimers();
      }
    }
  );

  it("Should retry a rate-limited peer if the chain is stopped and started during the backoff", async () => {
    vi.useFakeTimers();
    let downloads = 0;

    const downloadByRange: SyncChainFns["downloadByRange"] = async (_peerMeta, request, _partialDownload) => {
      downloads++;
      if (downloads === 1) {
        throw new RequestError({code: RequestErrorCode.RESP_RATE_LIMITED, rateLimitedUntilMs: Date.now() + 1000});
      }

      const blocks: IBlockInput[] = [];
      for (let i = request.startSlot; i < request.startSlot + request.count; i += 1) {
        blocks.push(
          BlockInputPreData.createFromBlock({
            block: {message: generateEmptyBlock(i), signature: ACCEPT_BLOCK},
            blockRootHex: "0x00",
            forkName: config.getForkName(i),
            seenTimestampSec: 0,
            daOutOfRange: false,
            source: BlockInputSource.byRange,
          })
        );
      }
      return {result: {blocks, payloadEnvelopes: null}, warnings: null};
    };

    const target: ChainTarget = {slot: computeStartSlotAtEpoch(2), root: ZERO_HASH};
    const controller = new AbortController();
    const clock = new Clock({config, genesisTime: 0, signal: controller.signal});
    const initialSync = new SyncChain(
      0,
      target,
      RangeSyncType.Finalized,
      logSyncChainFns(logger, {
        processChainSegment: async () => {},
        downloadByRange,
        getConnectedPeerSyncMeta,
        reportPeer,
        pruneBlockInputs,
        hasBlock,
        onEnd: () => {},
      }),
      {config, logger, clock, custodyConfig, metrics: null},
      undefined
    );

    try {
      initialSync.addPeer(peer, target);
      initialSync.startSyncing(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(downloads).toBe(1);

      initialSync.stopSyncing();
      initialSync.startSyncing(0);
      await vi.advanceTimersByTimeAsync(1000);

      expect(downloads).toBeGreaterThanOrEqual(2);
    } finally {
      initialSync.remove();
      controller.abort();
      vi.useRealTimers();
    }
  });

  it("Should handle rate-limited peer without counting as a failed download attempt", async () => {
    const startEpoch = 0;
    const targetEpoch = 4;
    const peer1 = peer;
    const peer2 = "16Uiu2HAmRateLimitTestPeer2";
    let peer1Downloads = 0;
    let peer2Downloads = 0;

    const processChainSegment: SyncChainFns["processChainSegment"] = async () => {};

    const downloadByRange: SyncChainFns["downloadByRange"] = async (peerMeta, request, _partialDownload) => {
      if (peerMeta.peerId === peer1) {
        peer1Downloads++;
        throw new RequestError({
          code: RequestErrorCode.RESP_RATE_LIMITED,
          rateLimitedUntilMs: Date.now() + 50,
        });
      }

      // peer2 returns blocks normally
      peer2Downloads++;
      const blocks: IBlockInput[] = [];
      for (let i = request.startSlot; i < request.startSlot + request.count; i += 1) {
        blocks.push(
          BlockInputPreData.createFromBlock({
            block: {
              message: generateEmptyBlock(i),
              signature: ACCEPT_BLOCK,
            },
            blockRootHex: "0x00",
            forkName: config.getForkName(i),
            seenTimestampSec: Math.floor(Date.now() / 1000),
            daOutOfRange: false,
            source: BlockInputSource.byRange,
          })
        );
      }
      return {result: {blocks, payloadEnvelopes: null}, warnings: null};
    };

    const target: ChainTarget = {slot: computeStartSlotAtEpoch(targetEpoch), root: ZERO_HASH};
    const syncType = RangeSyncType.Finalized;

    await new Promise<void>((resolve, reject) => {
      const onEnd: SyncChainFns["onEnd"] = (err) => (err ? reject(err) : resolve());
      const clock = new Clock({config, genesisTime: 0, signal: new AbortController().signal});
      const initialSync = new SyncChain(
        startEpoch,
        target,
        syncType,
        logSyncChainFns(logger, {
          processChainSegment,
          downloadByRange,
          getConnectedPeerSyncMeta,
          reportPeer,
          pruneBlockInputs,
          hasBlock,
          onEnd,
        }),
        {config, logger, clock, custodyConfig, metrics: null},
        undefined
      );

      // Add peer1 first — it will get rate-limited
      initialSync.addPeer(peer1, target);

      // Add peer2 after a short delay — it will complete the sync.
      // Without rate-limit handling, the chain would die from MAX_BATCH_DOWNLOAD_ATTEMPTS
      // before peer2 is ever used, because rate-limit errors would rapidly exhaust the retry counter.
      setTimeout(() => initialSync.addPeer(peer2, target), 50);

      initialSync.startSyncing(startEpoch);
    });

    // peer1 should have been attempted at least once (rate-limited)
    expect(peer1Downloads).toBeGreaterThanOrEqual(1);
    // peer2 should have handled the actual downloads
    expect(peer2Downloads).toBeGreaterThanOrEqual(1);
  });

  it("Should retry a rate-limited peer after metadata backoff expires", async () => {
    const startEpoch = 0;
    const targetEpoch = 2;
    let downloads = 0;

    const processChainSegment: SyncChainFns["processChainSegment"] = async () => {};

    const downloadByRange: SyncChainFns["downloadByRange"] = async (_peerMeta, request, _partialDownload) => {
      downloads++;
      if (downloads === 1) {
        throw new RequestError({
          code: RequestErrorCode.RESP_RATE_LIMITED,
          rateLimitedUntilMs: Date.now() + 50,
        });
      }

      const blocks: IBlockInput[] = [];
      for (let i = request.startSlot; i < request.startSlot + request.count; i += 1) {
        blocks.push(
          BlockInputPreData.createFromBlock({
            block: {
              message: generateEmptyBlock(i),
              signature: ACCEPT_BLOCK,
            },
            blockRootHex: "0x00",
            forkName: config.getForkName(i),
            seenTimestampSec: Math.floor(Date.now() / 1000),
            daOutOfRange: false,
            source: BlockInputSource.byRange,
          })
        );
      }
      return {result: {blocks, payloadEnvelopes: null}, warnings: null};
    };

    const target: ChainTarget = {slot: computeStartSlotAtEpoch(targetEpoch), root: ZERO_HASH};
    const syncType = RangeSyncType.Finalized;

    await new Promise<void>((resolve, reject) => {
      const onEnd: SyncChainFns["onEnd"] = (err) => (err ? reject(err) : resolve());
      const clock = new Clock({config, genesisTime: 0, signal: new AbortController().signal});
      const initialSync = new SyncChain(
        startEpoch,
        target,
        syncType,
        logSyncChainFns(logger, {
          processChainSegment,
          downloadByRange,
          getConnectedPeerSyncMeta,
          reportPeer,
          pruneBlockInputs,
          hasBlock,
          onEnd,
        }),
        {config, logger, clock, custodyConfig, metrics: null},
        undefined
      );

      initialSync.addPeer(peer, target);
      initialSync.startSyncing(startEpoch);
    });

    expect(downloads).toBeGreaterThanOrEqual(2);
  });

  it("reports only the block peer for an invalid cached block", async () => {
    const reportPeerSpy = vi.fn();
    let downloads = 0;

    const downloadByRange: SyncChainFns["downloadByRange"] = async (_peerMeta, request) => {
      downloads++;
      if (downloads === 1) {
        throw new DownloadByRangeError({
          code: DownloadByRangeErrorCode.INVALID_CACHED_BLOCK,
          slot: 0,
          blockRoot: "0x00",
          blockPeer: "attacker",
        });
      }

      const blocks: IBlockInput[] = [];
      for (let i = request.startSlot; i < request.startSlot + request.count; i += 1) {
        blocks.push(
          BlockInputPreData.createFromBlock({
            block: {message: generateEmptyBlock(i), signature: ACCEPT_BLOCK},
            blockRootHex: "0x00",
            forkName: config.getForkName(i),
            seenTimestampSec: 0,
            daOutOfRange: false,
            source: BlockInputSource.byRange,
          })
        );
      }
      return {result: {blocks, payloadEnvelopes: null}, warnings: null};
    };

    const target: ChainTarget = {slot: computeStartSlotAtEpoch(2), root: ZERO_HASH};
    await new Promise<void>((resolve, reject) => {
      const onEnd: SyncChainFns["onEnd"] = (err) => (err ? reject(err) : resolve());
      const clock = new Clock({config, genesisTime: 0, signal: new AbortController().signal});
      const initialSync = new SyncChain(
        0,
        target,
        RangeSyncType.Finalized,
        logSyncChainFns(logger, {
          processChainSegment: async () => {},
          downloadByRange,
          getConnectedPeerSyncMeta,
          reportPeer: reportPeerSpy,
          pruneBlockInputs,
          hasBlock,
          onEnd,
        }),
        {config, logger, clock, custodyConfig, metrics: null},
        undefined
      );

      initialSync.addPeer(peer, target);
      initialSync.startSyncing(0);
    });

    expect(reportPeerSpy).toHaveBeenCalledExactlyOnceWith("attacker", PeerAction.LowToleranceError, expect.any(String));
    expect(reportPeerSpy).not.toHaveBeenCalledWith(peer, expect.anything(), expect.anything());
  });

  it.each([RangeSyncType.Finalized, RangeSyncType.Head])(
    "reports the peer for a block over the blob limit during %s sync",
    async (syncType) => {
      const reportPeerSpy = vi.fn();
      const peers = [peer, await getRandPeerIdStr()];
      let offender: string | undefined;

      const downloadByRange: SyncChainFns["downloadByRange"] = async (peerMeta, request) => {
        if (offender === undefined) {
          offender = peerMeta.peerId;
          throw new DownloadByRangeError({
            code: DownloadByRangeErrorCode.TOO_MANY_KZG_COMMITMENTS,
            slot: 0,
            count: 2,
            limit: 1,
          });
        }

        const blocks: IBlockInput[] = [];
        for (let i = request.startSlot; i < request.startSlot + request.count; i += 1) {
          blocks.push(
            BlockInputPreData.createFromBlock({
              block: {message: generateEmptyBlock(i), signature: ACCEPT_BLOCK},
              blockRootHex: "0x00",
              forkName: config.getForkName(i),
              seenTimestampSec: 0,
              daOutOfRange: false,
              source: BlockInputSource.byRange,
            })
          );
        }
        return {result: {blocks, payloadEnvelopes: null}, warnings: null};
      };

      const target: ChainTarget = {slot: computeStartSlotAtEpoch(2), root: ZERO_HASH};
      await new Promise<void>((resolve, reject) => {
        const onEnd: SyncChainFns["onEnd"] = (err) => (err ? reject(err) : resolve());
        const clock = new Clock({config, genesisTime: 0, signal: new AbortController().signal});
        const syncChain = new SyncChain(
          0,
          target,
          syncType,
          logSyncChainFns(logger, {
            processChainSegment: async () => {},
            downloadByRange,
            getConnectedPeerSyncMeta,
            reportPeer: reportPeerSpy,
            pruneBlockInputs,
            hasBlock,
            onEnd,
          }),
          {config, logger, clock, custodyConfig, metrics: null},
          undefined
        );

        for (const p of peers) syncChain.addPeer(p, target);
        syncChain.startSyncing(0);
      });

      expect(reportPeerSpy).toHaveBeenCalledExactlyOnceWith(offender, PeerAction.LowToleranceError, expect.any(String));
    }
  );

  // The retry timer can fire before the backoff expires and the expiry can land between clock reads in its callback.
  // Try each crossing point so the test does not depend on how many times the callback reads the clock.
  it.each([0, 1, 2, 3, 4])(
    "Should retry a rate-limited peer if the backoff expires after %i clock reads in the retry timer callback",
    async (readsBeforeExpiry) => {
      const rateLimitedUntilMs = 10_000;
      let inRetryWindow = false;
      let readsInRetryWindow = 0;
      let downloads = 0;

      vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
      const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
        if (!inRetryWindow) return rateLimitedUntilMs - 1000;
        return readsInRetryWindow++ < readsBeforeExpiry ? rateLimitedUntilMs - 1 : rateLimitedUntilMs;
      });

      const downloadByRange: SyncChainFns["downloadByRange"] = async (_peerMeta, request, _partialDownload) => {
        downloads++;
        if (downloads === 1) {
          throw new RequestError({code: RequestErrorCode.RESP_RATE_LIMITED, rateLimitedUntilMs});
        }

        const blocks: IBlockInput[] = [];
        for (let i = request.startSlot; i < request.startSlot + request.count; i += 1) {
          blocks.push(
            BlockInputPreData.createFromBlock({
              block: {message: generateEmptyBlock(i), signature: ACCEPT_BLOCK},
              blockRootHex: "0x00",
              forkName: config.getForkName(i),
              seenTimestampSec: 0,
              daOutOfRange: false,
              source: BlockInputSource.byRange,
            })
          );
        }
        return {result: {blocks, payloadEnvelopes: null}, warnings: null};
      };

      const target: ChainTarget = {slot: computeStartSlotAtEpoch(2), root: ZERO_HASH};
      const controller = new AbortController();
      const clock = new Clock({config, genesisTime: 0, signal: controller.signal});
      const initialSync = new SyncChain(
        0,
        target,
        RangeSyncType.Finalized,
        logSyncChainFns(logger, {
          processChainSegment: async () => {},
          downloadByRange,
          getConnectedPeerSyncMeta,
          reportPeer,
          pruneBlockInputs,
          hasBlock,
          onEnd: () => {},
        }),
        {config, logger, clock, custodyConfig, metrics: null},
        undefined
      );

      try {
        initialSync.addPeer(peer, target);
        initialSync.startSyncing(0);
        await vi.advanceTimersByTimeAsync(0);
        expect(downloads).toBe(1);

        inRetryWindow = true;
        await vi.advanceTimersByTimeAsync(2000);

        expect(downloads).toBeGreaterThanOrEqual(2);
      } finally {
        initialSync.remove();
        controller.abort();
        dateNowSpy.mockRestore();
        vi.useRealTimers();
      }
    }
  );

  describe("batch teardown peer reporting", () => {
    async function runToTeardown(
      syncType: RangeSyncType,
      // Default: a peer-attributable processing failure (the batch's own blocks are bad), so teardown
      // trips MAX_PROCESSING_ATTEMPTS and reports the offending peers.
      processChainSegment: SyncChainFns["processChainSegment"] = async (blocks) => {
        throw new BlockError(blocks[0].getBlock(), {code: BlockErrorCode.NON_LINEAR_SLOTS});
      }
    ): Promise<{reportPeerSpy: ReturnType<typeof vi.fn>; err: Error | null}> {
      const reportPeerSpy = vi.fn();
      const downloadByRange: SyncChainFns["downloadByRange"] = async (_peer, request) => {
        const blocks: IBlockInput[] = [];
        for (let i = request.startSlot; i < request.startSlot + request.count; i += 1) {
          blocks.push(
            BlockInputPreData.createFromBlock({
              block: {message: generateEmptyBlock(i), signature: ACCEPT_BLOCK},
              blockRootHex: "0x00",
              forkName: config.getForkName(i),
              daOutOfRange: false,
              source: BlockInputSource.byRange,
              seenTimestampSec: Math.floor(Date.now() / 1000),
            })
          );
        }
        return {result: {blocks, payloadEnvelopes: null}, warnings: null};
      };

      const target: ChainTarget = {slot: computeStartSlotAtEpoch(16), root: ZERO_HASH};
      const clock = new Clock({config, genesisTime: 0, signal: new AbortController().signal});
      const peers = await Promise.all(Array.from({length: 6}, () => getRandPeerIdStr()));

      let timer: NodeJS.Timeout | undefined;
      const ended = new Promise<Error | null>((resolve) => {
        const onEnd: SyncChainFns["onEnd"] = (err) => resolve(err ?? null);
        const chain = new SyncChain(
          0,
          target,
          syncType,
          logSyncChainFns(logger, {
            processChainSegment,
            downloadByRange,
            getConnectedPeerSyncMeta,
            reportPeer: reportPeerSpy,
            pruneBlockInputs,
            hasBlock,
            onEnd,
          }),
          {config, logger, clock, custodyConfig, metrics: null},
          undefined
        );
        for (const p of peers) chain.addPeer(p, target);
        chain.startSyncing(0);
      });

      const err = await Promise.race([
        ended,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error("SyncChain stalled: onEnd never called")), 5000);
        }),
      ]).finally(() => clearTimeout(timer));

      return {reportPeerSpy, err};
    }

    it("finalized sync reports peers on teardown", async () => {
      const {reportPeerSpy} = await runToTeardown(RangeSyncType.Finalized);
      expect(reportPeerSpy).toHaveBeenCalled();
    });

    it("head sync also reports peers on teardown", async () => {
      const {reportPeerSpy} = await runToTeardown(RangeSyncType.Head);
      expect(reportPeerSpy).toHaveBeenCalled();
    });

    it("first batch failing PARENT_BLOCK_UNKNOWN at startSlot tears down instead of stalling", async () => {
      const processChainSegment: SyncChainFns["processChainSegment"] = async (blocks) => {
        const signedBlock = blocks[0].getBlock();
        throw new BlockError(signedBlock, {code: BlockErrorCode.PARENT_BLOCK_UNKNOWN, parentRoot: "0x00"});
      };

      const {err} = await runToTeardown(RangeSyncType.Finalized, processChainSegment);

      expect(err).toBeInstanceOf(BatchError);
      expect((err as BatchError).type.code).toBe(BatchErrorCode.MAX_PROCESSING_ATTEMPTS);
    });

    it("does not report peers when teardown is caused by execution engine errors", async () => {
      const processChainSegment: SyncChainFns["processChainSegment"] = async (blocks) => {
        throw new BlockError(blocks[0].getBlock(), {
          code: BlockErrorCode.EXECUTION_ENGINE_ERROR,
          execStatus: ExecutionPayloadStatus.ELERROR,
          errorMessage: "el is down",
        });
      };

      const {reportPeerSpy, err} = await runToTeardown(RangeSyncType.Finalized, processChainSegment);

      expect((err as BatchError).type.code).toBe(BatchErrorCode.MAX_EXECUTION_ENGINE_ERROR_ATTEMPTS);
      // our EL malfunctioning is not evidence against any peer
      expect(reportPeerSpy).not.toHaveBeenCalled();
    });

    it("reports only the offending peers when teardown is caused by INVALID payloads", async () => {
      const processChainSegment: SyncChainFns["processChainSegment"] = async (blocks) => {
        throw new BlockError(blocks[0].getBlock(), {
          code: BlockErrorCode.EXECUTION_ENGINE_INVALID,
          execStatus: ExecutionPayloadStatus.INVALID,
          errorMessage: "bal is empty",
        });
      };

      const {reportPeerSpy, err} = await runToTeardown(RangeSyncType.Finalized, processChainSegment);

      expect((err as BatchError).type.code).toBe(BatchErrorCode.MAX_EXECUTION_ENGINE_ERROR_ATTEMPTS);
      expect(reportPeerSpy).toHaveBeenCalled();

      const reportedPeers = reportPeerSpy.mock.calls.map(([peerId]) => peerId);
      // only the peers that actually served an INVALID attempt, each reported once
      expect(new Set(reportedPeers).size).toBe(reportedPeers.length);
      expect(reportedPeers.length).toBeLessThan(6);
      for (const call of reportPeerSpy.mock.calls) {
        expect(call[2]).toBe("SyncChainMaxExecutionEngineErrorAttempts");
      }
    });

    it("reports only the offending peers when teardown trips MAX_PROCESSING_ATTEMPTS", async () => {
      // default processChainSegment throws a peer-attributable NON_LINEAR_SLOTS
      const {reportPeerSpy, err} = await runToTeardown(RangeSyncType.Finalized);

      expect((err as BatchError).type.code).toBe(BatchErrorCode.MAX_PROCESSING_ATTEMPTS);
      expect(reportPeerSpy).toHaveBeenCalled();

      const reportedPeers = reportPeerSpy.mock.calls.map(([peerId]) => peerId);
      // only the peers that served a bad attempt, each reported once — not the whole peerset
      expect(new Set(reportedPeers).size).toBe(reportedPeers.length);
      expect(reportedPeers.length).toBeLessThan(6);
      for (const call of reportPeerSpy.mock.calls) {
        expect(call[2]).toBe("SyncChainMaxProcessingAttempts");
      }
    });

    it("does not report peers when teardown is caused by our own internal error", async () => {
      const processChainSegment: SyncChainFns["processChainSegment"] = async (blocks) => {
        throw new BlockError(blocks[0].getBlock(), {code: BlockErrorCode.BEACON_CHAIN_ERROR, error: new Error("boom")});
      };

      const {reportPeerSpy, err} = await runToTeardown(RangeSyncType.Finalized, processChainSegment);

      expect((err as BatchError).type.code).toBe(BatchErrorCode.MAX_PROCESSING_ATTEMPTS);
      // repeated internal errors tear the chain down, but blaming a peer for our own bug would risk self-isolation
      expect(reportPeerSpy).not.toHaveBeenCalled();
    });
  });

  function generateEmptyBlock(slot: Slot): phase0.BeaconBlock {
    return {
      slot,
      proposerIndex: 0,
      parentRoot: Buffer.alloc(32),
      stateRoot: ZERO_HASH,
      body: zeroBlockBody,
    };
  }
});

function logSyncChainFns(logger: Logger, fns: SyncChainFns): SyncChainFns {
  return {
    processChainSegment(blocks, payloadEnvelopes, syncType) {
      logger.debug("mock processChainSegment", {blocks: blocks.map((b) => b.slot).join(",")});
      return fns.processChainSegment(blocks, payloadEnvelopes, syncType);
    },
    downloadByRange(peer, request, syncType) {
      logger.debug("mock downloadBeaconBlocksByRange", request.state.status);
      return fns.downloadByRange(peer, request, syncType);
    },
    getConnectedPeerSyncMeta(peerId) {
      logger.debug("mock getConnectedPeerSyncMeta", peerId);
      return fns.getConnectedPeerSyncMeta(peerId);
    },
    reportPeer(peer, action, actionName) {
      logger.debug("mock reportPeer", {peer: peer.toString(), action, actionName});
      return fns.reportPeer(peer, action, actionName);
    },
    pruneBlockInputs(blockInputs) {
      logger.debug("mock pruneBlockInputs", {blockInputsLength: blockInputs.length});
      return fns.pruneBlockInputs(blockInputs);
    },
    hasBlock(blockRoot) {
      return fns.hasBlock(blockRoot);
    },
    onEnd(err, target) {
      logger.debug("mock onEnd", {target: target?.slot}, err ?? undefined);
      return fns.onEnd(err, target);
    },
  };
}
