import {generateKeyPair} from "@libp2p/crypto/keys";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {ForkName} from "@lodestar/params";
import {SignedBeaconBlock, ssz, sszTypesFor} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {
  BlockInputColumns,
  BlockInputNoData,
  BlockInputPreData,
} from "../../../../src/chain/blocks/blockInput/blockInput.js";
import {BlockInputSource} from "../../../../src/chain/blocks/blockInput/types.js";
import {PayloadError, PayloadErrorCode} from "../../../../src/chain/blocks/importExecutionPayload.js";
import {PayloadEnvelopeInput} from "../../../../src/chain/blocks/payloadEnvelopeInput/payloadEnvelopeInput.js";
import {PayloadEnvelopeInputSource} from "../../../../src/chain/blocks/payloadEnvelopeInput/types.js";
import {BlockError, BlockErrorCode} from "../../../../src/chain/errors/index.js";
import {ExecutionPayloadStatus} from "../../../../src/execution/index.js";
import {computeNodeIdFromPrivateKey} from "../../../../src/network/subnets/index.js";
import {Batch, BatchError, BatchErrorCode, BatchStatus} from "../../../../src/sync/range/batch.js";
import {getBatchSlotRange} from "../../../../src/sync/range/utils/index.js";
import {ParentPayload} from "../../../../src/sync/utils/downloadByRange.js";
import {CustodyConfig} from "../../../../src/util/dataColumns.js";
import {clock, config} from "../../../utils/blocksAndData.js";
import {expectThrowsLodestarError} from "../../../utils/errors.js";
import {validPeerIdStr} from "../../../utils/peer.js";

/**
 * Should not be called directly. Only exported for unit testing purposes
 */
// export function validateRequests({
//   config,
//   daOutOfRange,
//   blocksRequest,
//   blobsRequest,
//   columnsRequest,
// }: DownloadByRangeRequests & Pick<DownloadAndCacheByRangeProps, "config" | "daOutOfRange">): string {
//   const startSlot = (blocksRequest?.startSlot ?? blobsRequest?.startSlot ?? columnsRequest?.startSlot) as number;
//   const count = (blocksRequest?.count ?? blobsRequest?.count ?? columnsRequest?.count) as number;
//   const slotRange = `${startSlot} - ${startSlot + count}`;
//   const dataRequest = blobsRequest ?? columnsRequest;

//   if (!blocksRequest) {
//     throw new DownloadByRangeError({
//       code: DownloadByRangeErrorCode.MISSING_BLOCKS_REQUEST,
//       slotRange,
//     });
//   }

//   if (daOutOfRange) {
//     if (dataRequest) {
//       throw new DownloadByRangeError(
//         {
//           code: DownloadByRangeErrorCode.INVALID_DATA_REQUEST,
//           slotRange,
//         },
//         "Cannot request data if it is outside of the availability range"
//       );
//     }

//     return slotRange;
//   }

//   if (!dataRequest) {
//     throw new DownloadByRangeError(
//       {
//         code: DownloadByRangeErrorCode.MISSING_DATA_REQUEST,
//         slotRange,
//       },
//       "Must request data if it is available"
//     );
//   }

//   if (blobsRequest && columnsRequest) {
//     throw new DownloadByRangeError(
//       {
//         code: DownloadByRangeErrorCode.INVALID_DATA_REQUEST,
//         slotRange,
//       },
//       "Cannot request both blob and column data in the same slot range"
//     );
//   }

//   const forkName = config.getForkName(startSlot);
//   if (!isForkPostDeneb(forkName)) {
//     throw new DownloadByRangeError(
//       {
//         code: DownloadByRangeErrorCode.INVALID_DATA_REQUEST,
//         slotRange,
//       },
//       "Cannot request data pre-deneb"
//     );
//   }

//   if (isForkPostDeneb(forkName) && !isForkPostFulu(forkName) && !blobsRequest) {
//     throw new DownloadByRangeError(
//       {
//         code: DownloadByRangeErrorCode.MISSING_BLOBS_REQUEST,
//         slotRange,
//       },
//       "Must request blobs for blob-only forks"
//     );
//   }

//   if (isForkPostFulu(forkName) && !columnsRequest) {
//     throw new DownloadByRangeError(
//       {
//         code: DownloadByRangeErrorCode.MISSING_COLUMNS_REQUEST,
//         slotRange,
//       },
//       "Must request columns for forks with columns"
//     );
//   }

//   if (blocksRequest.startSlot !== dataRequest.startSlot) {
//     throw new DownloadByRangeError({
//       code: DownloadByRangeErrorCode.START_SLOT_MISMATCH,
//       blockStartSlot: blocksRequest.startSlot,
//       dataStartSlot: dataRequest.startSlot,
//     });
//   }

//   if (blocksRequest.count !== dataRequest.count) {
//     throw new DownloadByRangeError({
//       code: DownloadByRangeErrorCode.COUNT_MISMATCH,
//       blockCount: blocksRequest.count,
//       dataCount: dataRequest.count,
//     });
//   }

//   return slotRange;
// }

describe("sync / range / batch", async () => {
  // Common mock data
  const privateKey = await generateKeyPair("secp256k1");
  const nodeId = computeNodeIdFromPrivateKey(privateKey);
  const custodyConfig = new CustodyConfig({config, nodeId});
  const peer = validPeerIdStr;
  const peerSyncMeta = {peerId: peer, client: "lodestar", custodyColumns: custodyConfig.sampledColumns};
  const payloadBlock = ssz.gloas.SignedBeaconBlock.defaultValue();
  const payloadInput = PayloadEnvelopeInput.createFromBlock({
    block: payloadBlock,
    blockRootHex: toRootHex(ssz.gloas.BeaconBlock.hashTreeRoot(payloadBlock.message)),
    forkName: ForkName.gloas,
    sampledColumns: [],
    custodyColumns: [],
    seenTimestampSec: 0,
    source: PayloadEnvelopeInputSource.gossip,
    daOutOfRange: false,
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function downloadBlock(batch: Batch): void {
    batch.startDownloading(peerSyncMeta);
    batch.downloadingSuccess(
      peer,
      [
        BlockInputPreData.createFromBlock({
          block: ssz.capella.SignedBeaconBlock.defaultValue(),
          blockRootHex: "0x1234",
          source: BlockInputSource.byRoot,
          seenTimestampSec: Date.now() / 1000,
          forkName: ForkName.capella,
          daOutOfRange: false,
        }),
      ],
      null
    );
  }

  function batchInProcessing(startEpoch = 0): Batch {
    const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);
    downloadBlock(batch);
    batch.startProcessing();
    return batch;
  }

  describe("getRequests", () => {
    describe("PreDeneb", () => {
      let batch: Batch;
      const startEpoch = config.CAPELLA_FORK_EPOCH + 1;

      it("should make default pre-deneb requests if no existing blocks are passed", () => {
        batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);
        expect(batch.requests.blocksRequest).toEqual({startSlot: batch.startSlot, count: batch.count, step: 1});
        expect(batch.requests.columnsRequest).toBeUndefined();
      });

      it("should have correct start slot to not re-download blocks", () => {});
    });

    describe("ForkDABlobs", () => {
      let batch: Batch;
      const startEpoch = config.DENEB_FORK_EPOCH + 1;

      it("should make blocks-only requests for deneb-era epochs (blob download removed)", () => {
        batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);

        expect(batch.requests.blocksRequest).toEqual({startSlot: batch.startSlot, count: batch.count, step: 1});
        expect(batch.requests.columnsRequest).toBeUndefined();
      });
    });

    describe("ForkDAColumns", () => {
      let batch: Batch;
      const startEpoch = config.FULU_FORK_EPOCH + 1;

      beforeEach(() => {
        batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);
      });

      it("should make ForkDAColumns requests if no existing blocks are passed", () => {
        expect(batch.requests.blocksRequest).toEqual({startSlot: batch.startSlot, count: batch.count, step: 1});
        expect(batch.requests.columnsRequest).toEqual({
          startSlot: batch.startSlot,
          count: batch.count,
          columns: custodyConfig.sampledColumns,
        });
      });

      it("should make ForkDAColumns requests if current epoch is the last in request range", () => {
        vi.spyOn(clock, "currentEpoch", "get").mockReturnValue(
          startEpoch + config.MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS
        );
        batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);

        expect(batch.requests.blocksRequest).toEqual({startSlot: batch.startSlot, count: batch.count, step: 1});
        expect(batch.requests.columnsRequest).toEqual({
          startSlot: batch.startSlot,
          count: batch.count,
          columns: custodyConfig.sampledColumns,
        });
      });

      it("should not make ForkDAColumns if current epoch is the last in request range", () => {
        vi.spyOn(clock, "currentEpoch", "get").mockReturnValue(
          startEpoch + config.MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS + 1
        );
        batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);

        expect(batch.requests.blocksRequest).toEqual({startSlot: batch.startSlot, count: batch.count, step: 1});
        expect(batch.requests.columnsRequest).toBeUndefined();
      });
    });

    it("should not request data pre-deneb", () => {
      const startEpoch = config.CAPELLA_FORK_EPOCH - 1;
      const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);
      expect(batch.requests.blocksRequest).toEqual({startSlot: batch.startSlot, count: batch.count, step: 1});
      expect(batch.requests.columnsRequest).toBeUndefined();
    });

    it("should not request data when before availability window", () => {});

    // it("should request data within availability window", () => {});

    // it("should only request blobs or columns, not both", () => {});

    // it("should request blobs between post-deneb and pre-fulu ", () => {});

    it("should request columns post-fulu", () => {
      const startEpoch = config.FULU_FORK_EPOCH + 1;
      const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);
      expect(batch.requests.blocksRequest).toEqual({startSlot: batch.startSlot, count: batch.count, step: 1});
      expect(batch.requests.columnsRequest).toEqual({
        startSlot: batch.startSlot,
        count: batch.count,
        columns: custodyConfig.sampledColumns,
      });
    });

    it("should have same start slot and count for blocks and data requests", () => {
      const startEpoch = config.FULU_FORK_EPOCH + 1;
      const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);
      expect(batch.requests.blocksRequest?.startSlot).toEqual(batch.requests.columnsRequest?.startSlot);
      expect(batch.requests.blocksRequest?.count).toEqual(batch.requests.columnsRequest?.count);
    });
  });

  describe("downloadingSuccess", () => {
    it("should handle blocks that are not in slot-wise order", () => {});

    describe("post-Gloas", () => {
      const startEpoch = config.GLOAS_FORK_EPOCH + 1;
      const seenTimestampSec = Date.now() / 1000;

      function buildGloasBlockWithEnvelope({
        slot,
        parentRoot,
        parentBlockHash,
        blobCount = 0,
        sampledColumns = [],
        addEnvelope = true,
        addAllColumns = true,
      }: {
        slot: number;
        parentRoot?: Uint8Array;
        parentBlockHash?: Uint8Array;
        blobCount?: number;
        sampledColumns?: number[];
        addEnvelope?: boolean;
        addAllColumns?: boolean;
      }): {blockInput: BlockInputNoData; payloadInput: PayloadEnvelopeInput} {
        const block = ssz.gloas.SignedBeaconBlock.defaultValue();
        block.message.slot = slot;
        if (parentRoot) block.message.parentRoot = parentRoot;
        if (parentBlockHash) block.message.body.signedExecutionPayloadBid.message.parentBlockHash = parentBlockHash;
        block.message.body.signedExecutionPayloadBid.message.blobKzgCommitments = Array.from({length: blobCount}, () =>
          Buffer.alloc(48, 0x11)
        );
        const blockRoot = ssz.gloas.BeaconBlock.hashTreeRoot(block.message);
        const blockRootHex = toRootHex(blockRoot);
        const blockInput = BlockInputNoData.createFromBlock({
          block: block as SignedBeaconBlock<typeof ForkName.gloas>,
          blockRootHex,
          forkName: ForkName.gloas,
          daOutOfRange: false,
          seenTimestampSec,
          source: BlockInputSource.byRange,
          peerIdStr: peer,
        });
        const payloadInput = PayloadEnvelopeInput.createFromBlock({
          blockRootHex,
          block: block as SignedBeaconBlock<typeof ForkName.gloas>,
          forkName: ForkName.gloas,
          sampledColumns,
          custodyColumns: sampledColumns,
          seenTimestampSec,
          source: PayloadEnvelopeInputSource.byRange,
          daOutOfRange: false,
        });
        if (addEnvelope) {
          const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
          envelope.message.beaconBlockRoot = blockRoot;
          envelope.message.payload.slotNumber = slot;
          payloadInput.addPayloadEnvelope({
            envelope,
            source: PayloadEnvelopeInputSource.byRange,
            seenTimestampSec,
            peerIdStr: peer,
          });
        }
        if (addAllColumns && sampledColumns.length > 0) {
          for (const index of sampledColumns) {
            const columnSidecar = ssz.gloas.DataColumnSidecar.defaultValue();
            columnSidecar.beaconBlockRoot = blockRoot;
            columnSidecar.slot = slot;
            columnSidecar.index = index;
            payloadInput.addColumn({
              columnSidecar,
              source: PayloadEnvelopeInputSource.byRange,
              seenTimestampSec,
              peerIdStr: peer,
            });
          }
        }
        return {blockInput, payloadInput};
      }

      it("requests the dangling parent payload only if the first block builds on the FULL variant of the parent", () => {
        const parentBid = ssz.gloas.ExecutionPayloadBid.defaultValue();
        parentBid.blockHash = Buffer.alloc(32, 0x22);
        const parentRoot = Buffer.alloc(32, 0x33);
        const parentPayload: ParentPayload = {
          blockRoot: parentRoot,
          blockRootHex: toRootHex(parentRoot),
          slot: getBatchSlotRange(startEpoch).startSlot - 1,
          proposerIndex: 0,
          forkName: ForkName.gloas,
          bid: parentBid,
        };
        const testCases = [
          {
            name: "parent root and parent block hash match",
            parentRoot,
            parentBlockHash: parentBid.blockHash,
            expected: true,
          },
          {
            name: "parent block hash matches but parent root does not",
            parentRoot: Buffer.alloc(32, 0x44),
            parentBlockHash: parentBid.blockHash,
            expected: false,
          },
          {
            name: "parent root matches but the block builds on the EMPTY variant",
            parentRoot,
            parentBlockHash: Buffer.alloc(32, 0x55),
            expected: false,
          },
        ];

        for (const {name, parentRoot, parentBlockHash, expected} of testCases) {
          const batch = new Batch(
            startEpoch,
            config,
            clock,
            custodyConfig,
            true,
            parentPayload,
            Number.MAX_SAFE_INTEGER
          );
          batch.startDownloading(peerSyncMeta);
          const {blockInput, payloadInput} = buildGloasBlockWithEnvelope({
            slot: batch.startSlot + 1,
            parentRoot,
            parentBlockHash,
          });

          batch.downloadingSuccess(peer, [blockInput], new Map([[blockInput.slot, payloadInput]]));

          expect(batch.requests.parentPayloadRequest !== undefined, name).toBe(expected);
          expect(batch.state.status, name).toBe(
            expected ? BatchStatus.AwaitingDownload : BatchStatus.AwaitingProcessing
          );
        }
      });

      it("requests the dangling parent columns only if the parent is within the DA window", () => {
        const parentBid = ssz.gloas.ExecutionPayloadBid.defaultValue();
        parentBid.blockHash = Buffer.alloc(32, 0x22);
        const parentRoot = Buffer.alloc(32, 0x33);
        const parentPayload: ParentPayload = {
          blockRoot: parentRoot,
          blockRootHex: toRootHex(parentRoot),
          slot: getBatchSlotRange(startEpoch).startSlot - 1,
          proposerIndex: 0,
          forkName: ForkName.gloas,
          bid: parentBid,
        };
        const testCases = [
          {name: "parent within DA window", currentEpoch: clock.currentEpoch, expected: custodyConfig.sampledColumns},
          {
            // batch start epoch is the oldest in-window epoch, the parent's epoch is just outside
            name: "parent outside DA window while batch is inside",
            currentEpoch: startEpoch + config.MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS,
            expected: undefined,
          },
        ];

        for (const {name, currentEpoch, expected} of testCases) {
          vi.spyOn(clock, "currentEpoch", "get").mockReturnValue(currentEpoch);
          const batch = new Batch(
            startEpoch,
            config,
            clock,
            custodyConfig,
            true,
            parentPayload,
            Number.MAX_SAFE_INTEGER
          );
          batch.startDownloading(peerSyncMeta);
          const {blockInput, payloadInput} = buildGloasBlockWithEnvelope({
            slot: batch.startSlot + 1,
            parentRoot,
            parentBlockHash: parentBid.blockHash,
          });

          batch.downloadingSuccess(peer, [blockInput], new Map([[blockInput.slot, payloadInput]]));

          expect(batch.requests.parentPayloadRequest?.envelopeBlockRoot, name).toEqual(parentRoot);
          expect(batch.requests.parentPayloadRequest?.columns, name).toEqual(expected);
        }
      });

      it("transitions to AwaitingProcessing when every block has a complete payload envelope", () => {
        const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);
        batch.startDownloading(peerSyncMeta);

        const {blockInput: bi1, payloadInput: pi1} = buildGloasBlockWithEnvelope({slot: batch.startSlot});
        const {blockInput: bi2, payloadInput: pi2} = buildGloasBlockWithEnvelope({slot: batch.startSlot + 1});
        const payloadEnvelopes = new Map([
          [bi1.slot, pi1],
          [bi2.slot, pi2],
        ]);

        batch.downloadingSuccess(peer, [bi1, bi2], payloadEnvelopes);

        expect(batch.state.status).toBe(BatchStatus.AwaitingProcessing);
      });

      it("transitions to AwaitingProcessing when a block has no payload envelope (EMPTY variant)", () => {
        // Regression test for https://github.com/ChainSafe/lodestar/issues/9357
        // For post-Gloas, a block without an envelope is a valid EMPTY-variant slot. The download
        // path cannot distinguish "EMPTY" from "peer doesn't have the envelope", so we accept it
        // as complete here and let `assertLinearChainSegment` (run during processing with the real
        // parent execution hash) decide whether the variant is correct.
        const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);
        batch.startDownloading(peerSyncMeta);

        const {blockInput: bi1, payloadInput: pi1} = buildGloasBlockWithEnvelope({slot: batch.startSlot});
        const {blockInput: bi2} = buildGloasBlockWithEnvelope({slot: batch.startSlot + 1, addEnvelope: false});
        const payloadEnvelopes = new Map([[bi1.slot, pi1]]);

        batch.downloadingSuccess(peer, [bi1, bi2], payloadEnvelopes);

        expect(batch.state.status).toBe(BatchStatus.AwaitingProcessing);
      });

      it("transitions to AwaitingProcessing for count=1 with only the block (no envelope)", () => {
        // The exact scenario from #9357: count=1 batch, peer returns block but no envelope.
        const {startSlot} = getBatchSlotRange(startEpoch);
        const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, startSlot);
        expect(batch.count).toBe(1);
        batch.startDownloading(peerSyncMeta);

        const {blockInput: bi1} = buildGloasBlockWithEnvelope({slot: batch.startSlot, addEnvelope: false});

        batch.downloadingSuccess(peer, [bi1], null);

        expect(batch.state.status).toBe(BatchStatus.AwaitingProcessing);
      });

      it("stays AwaitingDownload when a payload envelope is missing sampled columns", () => {
        const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);
        batch.startDownloading(peerSyncMeta);

        const sampledColumns = [0, 1];
        const {blockInput: bi1, payloadInput: pi1} = buildGloasBlockWithEnvelope({
          slot: batch.startSlot,
          blobCount: 1,
          sampledColumns,
          addAllColumns: true,
        });
        // Envelope received but its sampled columns were not
        const {blockInput: bi2, payloadInput: pi2} = buildGloasBlockWithEnvelope({
          slot: batch.startSlot + 1,
          blobCount: 1,
          sampledColumns,
          addAllColumns: false,
        });
        const payloadEnvelopes = new Map([
          [bi1.slot, pi1],
          [bi2.slot, pi2],
        ]);

        batch.downloadingSuccess(peer, [bi1, bi2], payloadEnvelopes);

        expect(batch.state.status).toBe(BatchStatus.AwaitingDownload);
        expect(batch.requests.columnsRequest).toBeDefined();
        // Re-request must start at the slot whose payload is missing columns,
        // and only include the missing column indices.
        expect(batch.requests.columnsRequest?.startSlot).toBe(bi2.slot);
        expect(batch.requests.columnsRequest?.columns).toEqual(sampledColumns);
      });

      it.each([
        {name: "processing error", err: new Error("processing failed")},
        {
          name: "execution engine error",
          err: new PayloadError(payloadInput, {
            code: PayloadErrorCode.EXECUTION_ENGINE_ERROR,
            execStatus: ExecutionPayloadStatus.ELERROR,
            errorMessage: "el is down",
          }),
        },
      ])("requests the whole batch again after a $name following a partial download", ({err}) => {
        // count=1 so the first round returns every block of the batch
        const {startSlot} = getBatchSlotRange(startEpoch);
        const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, startSlot);
        const initialRequests = batch.requests;

        // first round returns the block and envelope but not its columns
        const sampledColumns = [0, 1];
        const {blockInput, payloadInput} = buildGloasBlockWithEnvelope({
          slot: batch.startSlot,
          blobCount: 1,
          sampledColumns,
          addAllColumns: false,
        });
        const payloadEnvelopes = new Map([[blockInput.slot, payloadInput]]);
        batch.startDownloading(peerSyncMeta);
        batch.downloadingSuccess(peer, [blockInput], payloadEnvelopes);
        expect(batch.requests.blocksRequest).toBeUndefined();
        expect(batch.requests.columnsRequest?.columns).toEqual(sampledColumns);

        // second round completes the columns
        for (const index of sampledColumns) {
          const columnSidecar = ssz.gloas.DataColumnSidecar.defaultValue();
          columnSidecar.beaconBlockRoot = sszTypesFor(blockInput.forkName).BeaconBlock.hashTreeRoot(
            blockInput.getBlock().message
          );
          columnSidecar.slot = blockInput.slot;
          columnSidecar.index = index;
          payloadInput.addColumn({
            columnSidecar,
            source: PayloadEnvelopeInputSource.byRange,
            seenTimestampSec,
            peerIdStr: peer,
          });
        }
        batch.startDownloading(peerSyncMeta);
        batch.downloadingSuccess(peer, [blockInput], payloadEnvelopes);
        expect(batch.state.status).toBe(BatchStatus.AwaitingProcessing);

        batch.startProcessing();
        batch.processingError(err);

        expect(batch.state.status).toBe(BatchStatus.AwaitingDownload);
        expect(batch.state.blocks).toEqual([]);
        expect(batch.requests).toEqual(initialRequests);
      });
    });

    describe("Fulu (pre-Gloas)", () => {
      const startEpoch = config.FULU_FORK_EPOCH + 1;
      const seenTimestampSec = Date.now() / 1000;

      it("stays AwaitingDownload when reconstruction threshold reached but sampled columns missing", () => {
        const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);
        batch.startDownloading(peerSyncMeta);

        // Pick sampled indices outside the range we'll fill so they stay physically missing
        const sampledColumns = [100, 101, 102, 103];
        const block = ssz.fulu.SignedBeaconBlock.defaultValue();
        block.message.slot = batch.startSlot;
        block.message.body.blobKzgCommitments = [Buffer.alloc(48, 0x11)];
        const blockRoot = ssz.fulu.BeaconBlock.hashTreeRoot(block.message);
        const blockRootHex = toRootHex(blockRoot);

        const blockInput = BlockInputColumns.createFromBlock({
          block: block as SignedBeaconBlock<typeof ForkName.fulu>,
          blockRootHex,
          forkName: ForkName.fulu,
          daOutOfRange: false,
          seenTimestampSec,
          source: BlockInputSource.byRange,
          peerIdStr: peer,
          sampledColumns,
          custodyColumns: sampledColumns,
        });

        // Add NUMBER_OF_COLUMNS/2 columns at non-sampled indices (0..63) to hit the
        // reconstruction threshold without any sampled column being physically present.
        for (let i = 0; i < 64; i++) {
          const columnSidecar = ssz.fulu.DataColumnSidecar.defaultValue();
          columnSidecar.index = i;
          blockInput.addColumn({
            columnSidecar,
            blockRootHex,
            source: BlockInputSource.byRange,
            seenTimestampSec,
            peerIdStr: peer,
          });
        }

        // Reconstruction-threshold semantics: hasAllData true, hasComputedAllData false.
        expect(blockInput.hasAllData()).toBe(true);
        expect(blockInput.hasComputedAllData()).toBe(false);

        batch.downloadingSuccess(peer, [blockInput], null);

        expect(batch.state.status).toBe(BatchStatus.AwaitingDownload);
        expect(batch.requests.columnsRequest).toBeDefined();
        expect(batch.requests.columnsRequest?.startSlot).toBe(batch.startSlot);
        expect(batch.requests.columnsRequest?.columns.slice().sort((a, b) => a - b)).toEqual(sampledColumns);
      });

      it("drops the downloaded blocks and restarts the batch after an invalid cached block", () => {
        const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);
        const initialRequests = batch.requests;

        const block = ssz.fulu.SignedBeaconBlock.defaultValue();
        block.message.slot = batch.startSlot;
        block.message.body.blobKzgCommitments = [Buffer.alloc(48, 0x11)];
        const blockInput = BlockInputColumns.createFromBlock({
          block: block as SignedBeaconBlock<typeof ForkName.fulu>,
          blockRootHex: toRootHex(ssz.fulu.BeaconBlock.hashTreeRoot(block.message)),
          forkName: ForkName.fulu,
          daOutOfRange: false,
          seenTimestampSec,
          source: BlockInputSource.byRange,
          peerIdStr: peer,
          sampledColumns: custodyConfig.sampledColumns,
          custodyColumns: custodyConfig.custodyColumns,
        });
        batch.startDownloading(peerSyncMeta);
        batch.downloadingSuccess(peer, [blockInput], null);
        expect(batch.state.status).toBe(BatchStatus.AwaitingDownload);

        batch.startDownloading(peerSyncMeta);
        batch.downloadingInvalidBlock("attacker");

        expect(batch.state.status).toBe(BatchStatus.AwaitingDownload);
        expect(batch.getBlocks()).toEqual([]);
        expect(batch.requests).toEqual(initialRequests);
        expect(batch.getFailedPeers()).toEqual(["attacker"]);
        expect(batch.hasPeerSucceededCurrentRequest(peerSyncMeta)).toBe(false);
      });
    });
  });

  it("Complete state flow", () => {
    const startEpoch = 0;
    const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);

    // Instantion: AwaitingDownload
    expect(batch.state.status).toBe(BatchStatus.AwaitingDownload);

    // startDownloading: AwaitingDownload -> Downloading
    batch.startDownloading(peerSyncMeta);
    expect(batch.state.status).toBe(BatchStatus.Downloading);

    // downloadingError: Downloading -> AwaitingDownload
    batch.downloadingError(peer);
    expect(batch.state.status).toBe(BatchStatus.AwaitingDownload);
    expect(batch.getFailedPeers()[0]).toBe(peer);

    // As of https://github.com/ChainSafe/lodestar/pull/8150, we abort the batch after a single processing error
    // commented out the rest of the flow for now

    // retry download: AwaitingDownload -> Downloading
    // downloadingSuccess: Downloading -> AwaitingProcessing
    batch.startDownloading(peerSyncMeta);
    batch.downloadingSuccess(
      peer,
      [
        BlockInputPreData.createFromBlock({
          block: ssz.capella.SignedBeaconBlock.defaultValue(),
          blockRootHex: "0x1234",
          source: BlockInputSource.byRoot,
          seenTimestampSec: Date.now() / 1000,
          forkName: ForkName.capella,
          daOutOfRange: false,
        }),
      ],
      null
    );
    expect(batch.state.status).toBe(BatchStatus.AwaitingProcessing);

    // startProcessing: AwaitingProcessing -> Processing
    // const blocksToProcess = batch.startProcessing();
    // expect(batch.state.status).toBe(BatchStatus.Processing);
    // expect(blocksToProcess).toBe(blocksDownloaded);

    // processingError: Processing -> AwaitingDownload

    // batch.processingError(new Error());
    // expect(batch.state.status).toBe(BatchStatus.AwaitingDownload);

    // retry download + processing: AwaitingDownload -> Downloading -> AwaitingProcessing -> Processing
    // processingSuccess: Processing -> AwaitingValidation
    // batch.startDownloading(peerSyncMeta);
    // batch.downloadingSuccess({blocks: blocksDownloaded, pendingDataColumns: null});
    // batch.startProcessing();
    // batch.processingSuccess();
    // expect(batch.state.status).toBe(BatchStatus.AwaitingValidation);

    // validationError: AwaitingValidation -> AwaitingDownload

    // batch.validationError(new Error());
    // expect(batch.state.status).toBe(BatchStatus.AwaitingDownload);

    // retry download + processing + validation: AwaitingDownload -> Downloading -> AwaitingProcessing -> Processing -> AwaitingValidation
    // batch.startDownloading(peerSyncMeta);
    // batch.downloadingSuccess({blocks: blocksDownloaded, pendingDataColumns: null});
    batch.startProcessing();
    batch.processingSuccess();
    expect(batch.state.status).toBe(BatchStatus.AwaitingValidation);
    // On validationSuccess() the batch will just be dropped and garbage collected
  });

  it("Should throw on inconsistent state - downloadingSuccess", () => {
    const startEpoch = 0;
    const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);

    expectThrowsLodestarError(
      () => batch.downloadingSuccess(peer, [], null),
      new BatchError({
        code: BatchErrorCode.WRONG_STATUS,
        startEpoch,
        status: BatchStatus.AwaitingDownload,
        expectedStatus: BatchStatus.Downloading,
      })
    );
  });

  it("Should throw on inconsistent state - startProcessing", () => {
    const startEpoch = 0;
    const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);

    expectThrowsLodestarError(
      () => batch.startProcessing(),
      new BatchError({
        code: BatchErrorCode.WRONG_STATUS,
        startEpoch,
        status: BatchStatus.AwaitingDownload,
        expectedStatus: BatchStatus.AwaitingProcessing,
      })
    );
  });

  it("Should throw on inconsistent state - processingSuccess", () => {
    const startEpoch = 0;
    const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);

    expectThrowsLodestarError(
      () => batch.processingSuccess(),
      new BatchError({
        code: BatchErrorCode.WRONG_STATUS,
        startEpoch,
        status: BatchStatus.AwaitingDownload,
        expectedStatus: BatchStatus.Processing,
      })
    );
  });

  describe("processing failure routing", () => {
    const startEpoch = 0;

    function downloadedBatch(): Batch {
      const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);
      batch.startDownloading(peerSyncMeta);
      batch.downloadingSuccess(
        peer,
        [
          BlockInputPreData.createFromBlock({
            block: ssz.capella.SignedBeaconBlock.defaultValue(),
            blockRootHex: "0x1234",
            source: BlockInputSource.byRoot,
            seenTimestampSec: Date.now() / 1000,
            forkName: ForkName.capella,
            daOutOfRange: false,
          }),
        ],
        null
      );
      return batch;
    }

    function blockError(type: ConstructorParameters<typeof BlockError>[1]): BlockError {
      return new BlockError(ssz.phase0.SignedBeaconBlock.defaultValue(), type);
    }

    const executionInvalidBlockError = (): BlockError =>
      blockError({
        code: BlockErrorCode.EXECUTION_ENGINE_INVALID,
        execStatus: ExecutionPayloadStatus.INVALID,
        errorMessage: "bal is empty",
      });

    type ExecutionEngineErrorStatus =
      | ExecutionPayloadStatus.ELERROR
      | ExecutionPayloadStatus.UNAVAILABLE
      | ExecutionPayloadStatus.INVALID_BLOCK_HASH;

    const executionErrorBlockError = (execStatus: ExecutionEngineErrorStatus): BlockError =>
      blockError({code: BlockErrorCode.EXECUTION_ENGINE_ERROR, execStatus, errorMessage: "el is down"});

    describe("processingError", () => {
      const executionEngineErrorStatuses: ExecutionEngineErrorStatus[] = [
        ExecutionPayloadStatus.ELERROR,
        ExecutionPayloadStatus.UNAVAILABLE,
        ExecutionPayloadStatus.INVALID_BLOCK_HASH,
      ];

      it.each(executionEngineErrorStatuses)(
        "EXECUTION_ENGINE_ERROR (%s) => executionErrorAttempts, not peer attributable",
        (execStatus) => {
          const batch = downloadedBatch();
          batch.startProcessing();
          batch.processingError(executionErrorBlockError(execStatus));

          expect(batch.failedProcessingAttempts.length).toBe(0);
          expect(batch.executionErrorAttempts.length).toBe(1);
          expect(batch.executionErrorAttempts[0].peerAttributable).toBe(false);
          expect(batch.getPeerAttributableAttempts()).toEqual([]);
          expect(batch.state.status).toBe(BatchStatus.AwaitingDownload);
        }
      );

      it("EXECUTION_ENGINE_INVALID => executionErrorAttempts, not peer attributable", () => {
        const batch = downloadedBatch();
        batch.startProcessing();
        batch.processingError(executionInvalidBlockError());

        // shares the EL budget rather than the processing budget
        expect(batch.failedProcessingAttempts.length).toBe(0);
        expect(batch.executionErrorAttempts.length).toBe(1);
        expect(batch.executionErrorAttempts[0].peerAttributable).toBe(false);
        expect(batch.getPeerAttributableAttempts()).toEqual([]);
      });

      // Under this PR, processBlocks passes PayloadError through UNWRAPPED, so range sync sees it
      // directly (no BEACON_CHAIN_ERROR wrapper). A local EL ERROR must not be peer-attributable.
      it("PayloadError EXECUTION_ENGINE_ERROR => executionErrorAttempts, not peer attributable", () => {
        const batch = downloadedBatch();
        batch.startProcessing();
        batch.processingError(
          new PayloadError(payloadInput, {
            code: PayloadErrorCode.EXECUTION_ENGINE_ERROR,
            execStatus: ExecutionPayloadStatus.ELERROR,
            errorMessage: "el is down",
          })
        );

        expect(batch.failedProcessingAttempts.length).toBe(0);
        expect(batch.executionErrorAttempts.length).toBe(1);
        expect(batch.executionErrorAttempts[0].peerAttributable).toBe(false);
      });

      it("PayloadError EXECUTION_ENGINE_INVALID => executionErrorAttempts, not peer attributable", () => {
        const batch = downloadedBatch();
        batch.startProcessing();
        batch.processingError(
          new PayloadError(payloadInput, {
            code: PayloadErrorCode.EXECUTION_ENGINE_INVALID,
            execStatus: ExecutionPayloadStatus.INVALID,
            errorMessage: "bal is empty",
          })
        );

        expect(batch.executionErrorAttempts.length).toBe(1);
        expect(batch.executionErrorAttempts[0].peerAttributable).toBe(false);
      });

      it("non execution error => failedProcessingAttempts, peer attributable", () => {
        const batch = downloadedBatch();
        batch.startProcessing();
        batch.processingError(blockError({code: BlockErrorCode.NON_LINEAR_SLOTS}));

        expect(batch.executionErrorAttempts.length).toBe(0);
        expect(batch.failedProcessingAttempts.length).toBe(1);
        expect(batch.failedProcessingAttempts[0].peerAttributable).toBe(true);
        expect(batch.getFailedPeers()).toContain(peer);
      });

      it.each([
        {source: PayloadEnvelopeInputSource.gossip, servedBy: peer, peerAttributable: false},
        {source: PayloadEnvelopeInputSource.byRoot, servedBy: peer, peerAttributable: false},
        {source: PayloadEnvelopeInputSource.byRange, servedBy: peer, peerAttributable: true},
        {source: PayloadEnvelopeInputSource.byRange, servedBy: "otherPeer", peerAttributable: false},
      ])("attributes envelope failures from $source served by $servedBy", ({source, servedBy, peerAttributable}) => {
        const batch = downloadedBatch();
        batch.startProcessing();

        const block = ssz.gloas.SignedBeaconBlock.defaultValue();
        const blockRoot = ssz.gloas.BeaconBlock.hashTreeRoot(block.message);
        const envelopeInput = PayloadEnvelopeInput.createFromBlock({
          block,
          blockRootHex: toRootHex(blockRoot),
          forkName: ForkName.gloas,
          sampledColumns: [],
          custodyColumns: [],
          seenTimestampSec: 0,
          source: PayloadEnvelopeInputSource.byRange,
          daOutOfRange: false,
        });
        const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
        envelope.message.beaconBlockRoot = blockRoot;
        envelopeInput.addPayloadEnvelope({envelope, source, seenTimestampSec: 0, peerIdStr: servedBy});

        batch.processingError(
          new PayloadError(envelopeInput, {code: PayloadErrorCode.ENVELOPE_VERIFICATION_ERROR, message: "invalid"})
        );

        expect(batch.failedProcessingAttempts).toHaveLength(1);
        expect(batch.failedProcessingAttempts[0].peerAttributable).toBe(peerAttributable);
        expect(batch.getFailedPeers().includes(peer)).toBe(peerAttributable);
      });

      it("PER_BLOCK_PROCESSING_ERROR (invalid block) => failedProcessingAttempts, peer attributable", () => {
        const batch = downloadedBatch();
        batch.startProcessing();
        batch.processingError(
          blockError({code: BlockErrorCode.PER_BLOCK_PROCESSING_ERROR, blockRoot: "0x1234", error: new Error("bad op")})
        );

        // a block that fails per_slot/per_block processing is the peer's bad data
        expect(batch.failedProcessingAttempts.length).toBe(1);
        expect(batch.failedProcessingAttempts[0].peerAttributable).toBe(true);
        expect(batch.getFailedPeers()).toContain(peer);
      });

      it("BEACON_CHAIN_ERROR (our internal fault) => failedProcessingAttempts, NOT peer attributable", () => {
        const batch = downloadedBatch();
        batch.startProcessing();
        batch.processingError(blockError({code: BlockErrorCode.BEACON_CHAIN_ERROR, error: new Error("regen boom")}));

        // still counts toward the processing retry budget, but blaming a peer for our own bug would
        // risk self-isolation, so it must not be peer-attributable
        expect(batch.failedProcessingAttempts.length).toBe(1);
        expect(batch.failedProcessingAttempts[0].peerAttributable).toBe(false);
        expect(batch.getPeerAttributableAttempts()).toEqual([]);
        expect(batch.getFailedPeers()).not.toContain(peer);
      });

      it("blames the peer for a block with attester slashings while they are disabled", () => {
        const batch = downloadedBatch();
        batch.startProcessing();
        batch.processingError(blockError({code: BlockErrorCode.ATTESTER_SLASHINGS_DISABLED}));

        expect(batch.failedProcessingAttempts).toHaveLength(1);
        expect(batch.failedProcessingAttempts[0].peerAttributable).toBe(true);
        expect(batch.getFailedPeers()).toContain(peer);
      });

      it("PARENT_BLOCK_UNKNOWN (segment-boundary gap) => failedProcessingAttempts, NOT peer attributable", () => {
        const batch = downloadedBatch();
        batch.startProcessing();
        batch.processingError(blockError({code: BlockErrorCode.PARENT_BLOCK_UNKNOWN, parentRoot: "0x1234"}));

        // a missing parent at a segment boundary implicates a previous batch / a gap / a reorg, not
        // the peer that served this batch — so it must not be peer-attributable
        expect(batch.failedProcessingAttempts.length).toBe(1);
        expect(batch.failedProcessingAttempts[0].peerAttributable).toBe(false);
        expect(batch.getPeerAttributableAttempts()).toEqual([]);
        expect(batch.getFailedPeers()).not.toContain(peer);
      });

      it("PayloadError BLOCK_NOT_IN_FORK_CHOICE (local precondition) => failedProcessingAttempts, NOT peer attributable", () => {
        const batch = downloadedBatch();
        batch.startProcessing();
        batch.processingError(
          new PayloadError(payloadInput, {code: PayloadErrorCode.BLOCK_NOT_IN_FORK_CHOICE, blockRootHex: "0x1234"})
        );

        expect(batch.failedProcessingAttempts.length).toBe(1);
        expect(batch.failedProcessingAttempts[0].peerAttributable).toBe(false);
        expect(batch.getPeerAttributableAttempts()).toEqual([]);
        expect(batch.getFailedPeers()).not.toContain(peer);
      });

      it("PayloadError MISS_BLOCK_STATE (local precondition) => failedProcessingAttempts, NOT peer attributable", () => {
        const batch = downloadedBatch();
        batch.startProcessing();
        batch.processingError(
          new PayloadError(payloadInput, {code: PayloadErrorCode.MISS_BLOCK_STATE, blockRootHex: "0x1234"})
        );

        expect(batch.failedProcessingAttempts.length).toBe(1);
        expect(batch.failedProcessingAttempts[0].peerAttributable).toBe(false);
        expect(batch.getPeerAttributableAttempts()).toEqual([]);
        expect(batch.getFailedPeers()).not.toContain(peer);
      });

      it("mixed EL statuses share one budget and trip MAX_EXECUTION_ENGINE_ERROR_ATTEMPTS", () => {
        const errors = [
          executionErrorBlockError(ExecutionPayloadStatus.ELERROR),
          executionInvalidBlockError(),
          executionErrorBlockError(ExecutionPayloadStatus.UNAVAILABLE),
        ];

        const batch = downloadedBatch();
        for (const err of errors) {
          batch.startProcessing();
          batch.processingError(err);
          // re-download so the batch can be processed again
          batch.startDownloading(peerSyncMeta);
          batch.downloadingSuccess(
            peer,
            [
              BlockInputPreData.createFromBlock({
                block: ssz.capella.SignedBeaconBlock.defaultValue(),
                blockRootHex: "0x1234",
                source: BlockInputSource.byRoot,
                seenTimestampSec: Date.now() / 1000,
                forkName: ForkName.capella,
                daOutOfRange: false,
              }),
            ],
            null
          );
        }
        expect(batch.executionErrorAttempts.length).toBe(3);

        // the 4th EL failure exceeds MAX_BATCH_PROCESSING_ATTEMPTS
        batch.startProcessing();
        expectThrowsLodestarError(
          () => batch.processingError(executionErrorBlockError(ExecutionPayloadStatus.ELERROR)),
          new BatchError({
            code: BatchErrorCode.MAX_EXECUTION_ENGINE_ERROR_ATTEMPTS,
            startEpoch,
            status: BatchStatus.Processing,
          })
        );
      });
    });

    describe("validationError", () => {
      function batchAwaitingValidation(): Batch {
        const batch = downloadedBatch();
        batch.startProcessing();
        batch.processingSuccess();
        return batch;
      }

      it("EXECUTION_ENGINE_ERROR => executionErrorAttempts, not peer attributable", () => {
        const batch = batchAwaitingValidation();
        batch.validationError(executionErrorBlockError(ExecutionPayloadStatus.ELERROR));

        expect(batch.failedProcessingAttempts.length).toBe(0);
        expect(batch.executionErrorAttempts.length).toBe(1);
        expect(batch.executionErrorAttempts[0].peerAttributable).toBe(false);
        expect(batch.getPeerAttributableAttempts()).toEqual([]);
      });

      it("EXECUTION_ENGINE_INVALID => executionErrorAttempts, not peer attributable", () => {
        const batch = batchAwaitingValidation();
        batch.validationError(executionInvalidBlockError());

        expect(batch.executionErrorAttempts.length).toBe(1);
        expect(batch.executionErrorAttempts[0].peerAttributable).toBe(false);
        expect(batch.getPeerAttributableAttempts()).toEqual([]);
      });

      it("PayloadError EXECUTION_ENGINE_ERROR => executionErrorAttempts, not peer attributable", () => {
        const batch = batchAwaitingValidation();
        batch.validationError(
          new PayloadError(payloadInput, {
            code: PayloadErrorCode.EXECUTION_ENGINE_ERROR,
            execStatus: ExecutionPayloadStatus.UNAVAILABLE,
            errorMessage: "el is down",
          })
        );

        expect(batch.failedProcessingAttempts.length).toBe(0);
        expect(batch.executionErrorAttempts.length).toBe(1);
        expect(batch.executionErrorAttempts[0].peerAttributable).toBe(false);
      });

      it("non execution error => failedProcessingAttempts, peer attributable", () => {
        const batch = batchAwaitingValidation();
        batch.validationError(blockError({code: BlockErrorCode.NON_LINEAR_SLOTS}));

        expect(batch.executionErrorAttempts.length).toBe(0);
        expect(batch.failedProcessingAttempts.length).toBe(1);
        expect(batch.failedProcessingAttempts[0].peerAttributable).toBe(true);
      });
    });

    it("getFailedPeers excludes a peer whose only failure was a local execution engine error", () => {
      const batch = downloadedBatch();
      batch.startProcessing();
      batch.processingError(executionErrorBlockError(ExecutionPayloadStatus.ELERROR));

      // local EL error is blameless => peer stays retryable
      expect(batch.getFailedPeers()).not.toContain(peer);
    });

    it("getFailedPeers avoids an execution-invalid block supplier unless fallback is needed", () => {
      const batch = downloadedBatch();
      batch.startProcessing();
      batch.processingError(executionInvalidBlockError());

      expect(batch.getFailedPeers()).toContain(peer);
      expect(batch.getFailedPeers(false)).not.toContain(peer);
      expect(batch.hasPeerSucceededCurrentRequest(peerSyncMeta)).toBe(false);
    });

    it.each([
      {source: PayloadEnvelopeInputSource.byRange, servedBy: peer, excluded: true},
      {source: PayloadEnvelopeInputSource.byRange, servedBy: "otherPeer", excluded: false},
      {source: PayloadEnvelopeInputSource.gossip, servedBy: peer, excluded: false},
    ])(
      "avoids invalid envelope supplier $servedBy from $source without downscoring",
      ({source, servedBy, excluded}) => {
        const batch = downloadedBatch();
        const block = ssz.gloas.SignedBeaconBlock.defaultValue();
        const blockRoot = ssz.gloas.BeaconBlock.hashTreeRoot(block.message);
        const input = PayloadEnvelopeInput.createFromBlock({
          block,
          blockRootHex: toRootHex(blockRoot),
          forkName: ForkName.gloas,
          sampledColumns: [],
          custodyColumns: [],
          seenTimestampSec: 0,
          source: PayloadEnvelopeInputSource.byRange,
          daOutOfRange: false,
        });
        const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
        envelope.message.beaconBlockRoot = blockRoot;
        input.addPayloadEnvelope({envelope, source, peerIdStr: servedBy, seenTimestampSec: 0});
        batch.startProcessing();
        batch.processingError(
          new PayloadError(input, {
            code: PayloadErrorCode.EXECUTION_ENGINE_INVALID,
            execStatus: ExecutionPayloadStatus.INVALID,
            errorMessage: "invalid execution payload",
          })
        );
        expect(batch.getFailedPeers().includes(peer)).toBe(excluded);
        expect(batch.getFailedPeers(false)).not.toContain(peer);
        expect(batch.getPeerAttributableAttempts()).toEqual([]);
      }
    );

    it("getFailedPeers excludes a peer that served an execution-invalid payload (PayloadError)", () => {
      const batch = downloadedBatch();
      batch.startProcessing();
      batch.processingError(
        new PayloadError(payloadInput, {
          code: PayloadErrorCode.EXECUTION_ENGINE_INVALID,
          execStatus: ExecutionPayloadStatus.INVALID,
          errorMessage: "bal is empty",
        })
      );

      expect(batch.getFailedPeers()).not.toContain(peer);
    });
  });

  describe("retainForReprocessing", () => {
    const startEpoch = 0;

    it("Processing -> AwaitingProcessing, keeps blocks and records no failed attempt", () => {
      const batch = batchInProcessing();
      const blocksBefore = batch.getBlocks();

      batch.retainForReprocessing();

      expect(batch.state.status).toBe(BatchStatus.AwaitingProcessing);
      expect(batch.getBlocks()).toBe(blocksBefore);
      expect(batch.failedProcessingAttempts.length).toBe(0);
      expect(batch.getFailedPeers().length).toBe(0);
    });

    it("Should throw on inconsistent state - retainForReprocessing", () => {
      const batch = new Batch(startEpoch, config, clock, custodyConfig, false, undefined, Number.MAX_SAFE_INTEGER);

      expectThrowsLodestarError(
        () => batch.retainForReprocessing(),
        new BatchError({
          code: BatchErrorCode.WRONG_STATUS,
          startEpoch,
          status: BatchStatus.AwaitingDownload,
          expectedStatus: BatchStatus.Processing,
        })
      );
    });

    it("preserves the original peer across retain: a non-EL failure on reprocess is still attributed", () => {
      const batch = batchInProcessing();
      batch.retainForReprocessing();
      batch.startProcessing();
      batch.processingError(
        new BlockError(ssz.phase0.SignedBeaconBlock.defaultValue(), {code: BlockErrorCode.NON_LINEAR_SLOTS})
      );

      expect(batch.failedProcessingAttempts).toHaveLength(1);
      expect(batch.failedProcessingAttempts[0].peers).toEqual([peer]);
    });

    it("preserves the original peer across retain without attributing an EL INVALID to it", () => {
      const batch = batchInProcessing();
      batch.retainForReprocessing();
      batch.startProcessing();
      batch.processingError(
        new BlockError(ssz.phase0.SignedBeaconBlock.defaultValue(), {
          code: BlockErrorCode.EXECUTION_ENGINE_INVALID,
          execStatus: ExecutionPayloadStatus.INVALID,
          errorMessage: "bal is empty",
        })
      );

      expect(batch.executionErrorAttempts).toHaveLength(1);
      expect(batch.executionErrorAttempts[0].peerAttributable).toBe(false);
      expect(batch.executionErrorAttempts[0].peers).toEqual([peer]);
      expect(batch.getFailedPeers()).toContain(peer);
      expect(batch.getFailedPeers(false)).not.toContain(peer);
    });
  });
});
