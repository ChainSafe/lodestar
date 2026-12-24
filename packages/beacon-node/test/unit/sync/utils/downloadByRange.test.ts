import {beforeEach, describe, expect, it} from "vitest";
import {BitArray} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {config} from "@lodestar/config/default";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName, MAX_ATTESTATION_SIGNATURES_PER_BLOCK, SLOTS_PER_EPOCH} from "@lodestar/params";
import {RequestError, RequestErrorCode} from "@lodestar/reqresp";
import {RootHex, gloas, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {
  BlockInputColumns,
  BlockInputNoData,
  BlockInputPreData,
} from "../../../../src/chain/blocks/blockInput/blockInput.js";
import {BlockInputSource, IBlockInput} from "../../../../src/chain/blocks/blockInput/types.js";
import {PayloadEnvelopeInput} from "../../../../src/chain/blocks/payloadEnvelopeInput/payloadEnvelopeInput.js";
import {
  CreateFromBidProps,
  PayloadEnvelopeInputSource,
} from "../../../../src/chain/blocks/payloadEnvelopeInput/types.js";
import {INetwork} from "../../../../src/network/index.js";
import {
  DownloadByRangeError,
  DownloadByRangeErrorCode,
  ParentPayload,
  ValidatedBlock,
  cacheByRangeResponses,
  downloadByRange,
  getBlocksForDataValidation,
  validateBlockByRangeResponse,
  validateColumnsByRangeResponse,
  validateEnvelopesByRangeResponse,
  validateResponses,
} from "../../../../src/sync/utils/downloadByRange.js";
import {getRateLimitedUntilMs} from "../../../../src/sync/utils/rateLimit.js";
import {
  config as blocksAndDataConfig,
  generateBlockWithColumnSidecars,
  generateChainOfBlockMaybeSidecars,
  slots,
} from "../../../utils/blocksAndData.js";

/**
 * Logic errors and gaps identified during test case creation:
 *
 * INSERT_LOGIC_ERROR_BULLET_POINTS_HERE
 *
 * - validateBlockByRangeResponse: Commented out zero blocks check breaks during chain liveness issues (line 445-453)
 * - validateBlobsByRangeResponse: Missing validation that blob sidecars are in consecutive (slot, index) order as per spec
 * - validateColumnsByRangeResponse: Missing validation that column sidecars are in consecutive (slot, index) order
 * - cacheByRangeResponses: Error handling for wrong chain only breaks loop but doesn't throw/propagate error properly
 * - getBlocksForDataValidation: No validation that cached blocks are actually before current blocks as assumed in comments
 * - validateResponses: Missing validation that blocks and data requests have matching/compatible slot ranges
 * - downloadByRange: Original error details are lost when catching and re-throwing REQ_RESP_ERROR
 * - validateBlobsByRangeResponse: Doesn't validate blob indices are sequential (0, 1, 2...) within each block
 * - validateColumnsByRangeResponse: Logic assumes all requested columns present but doesn't validate properly
 * - cacheByRangeResponses: Type checking for DAType mismatch happens after attempting operations
 * - validateBlockByRangeResponse: Parent root validation only checks consecutive blocks, missing skip slot handling
 * - requestByRange: No timeout handling for concurrent network requests
 * - validateResponses: batchBlocks parameter can be undefined but not properly handled in all cases
 */

// describe("downloadByRange", () => {
// const peerIdStr = "0x1234567890abcdef";
// // let cache: SeenBlockInputCache;
// let network: INetwork;
// // const logger = getMockedLogger();

// const startSlot = slots.deneb;
// const count = 32;
// let requests!: DownloadByRangeRequests;
// let networkResponse!: {
//   blocks: WithBytes<SignedBeaconBlock>[];
//   blobSidecars: deneb.BlobSidecars;
//   columnSidecars: fulu.DataColumnSidecars;
// };
// let expected!: DownloadByRangeResponses;

// beforeAll(() => {
//   // Test setup code here
// });

// describe("cacheByRangeResponses", () => {
//   it("should cache blocks only when no data sidecars present");
//   it("should cache blocks with blob sidecars");
//   it("should cache blocks with column sidecars");
//   it("should add blocks to existing batch blocks");
//   it("should add blob sidecars to existing batch blocks");
//   it("should add column sidecars to existing batch blocks");
//   it("should create new block input when block doesn't exist in batch");
//   it("should create new block input from blob sidecars when block doesn't exist");
//   it("should create new block input from column sidecars when block doesn't exist");
//   it("should throw error when block input type mismatches for blobs");
//   it("should throw error when block input type mismatches for columns");
//   it("should handle wrong chain error for blocks in finalized sync");
//   it("should handle wrong chain error for blobs in finalized sync");
//   it("should handle wrong chain error for columns in finalized sync");
//   it("should not report peer for wrong chain in non-finalized sync");
//   it("should maintain slot ordering in returned block inputs");
//   it("should handle empty responses gracefully");
//   it("should handle duplicate blocks with throwOnDuplicateAdd false");
//   it("should handle duplicate blobs with throwOnDuplicateAdd false");
//   it("should handle duplicate columns with throwOnDuplicateAdd false");
// });

// describe("downloadByRange", () => {
//   it("should download and validate blocks only");
//   it("should download and validate blocks with blobs");
//   it("should download and validate blocks with columns");
//   it("should download blocks, blobs and columns concurrently");
//   it("should use cached batch blocks for data validation when no blocks request");
//   it("should throw REQ_RESP_ERROR when network request fails");
//   it("should handle empty responses from network");
//   it("should validate responses before returning");
//   it("should pass through validation errors");
//   it("should log verbose error before throwing");
// });

// describe("requestByRange", () => {
//   it("should make block requests");
//   it("should make blob requests");
//   it("should make column requests");
//   it("should make concurrent block/blob/column requests from the same peer");
//   it("should handle undefined responses properly");
//   it("should throw if one of the concurrent requests fails");
//   it("should not make requests for undefined request parameters");
//   it("should return empty object when no requests provided");
//   it("should handle network timeout errors");
//   it("should preserve response order for concurrent requests");
// });

// describe("validateResponses", () => {
//   it("should validate blocks when blocksRequest provided");
//   it("should validate blobs when blobsRequest provided with blocks");
//   it("should validate columns when columnsRequest provided with blocks");
//   it("should use batchBlocks for data validation when no blocksRequest");
//   it("should throw MISSING_BLOCKS when data request but no blocks available");
//   it("should throw MISSING_BLOBS_RESPONSE when blobsRequest but no blobSidecars");
//   it("should throw MISSING_COLUMNS_RESPONSE when columnsRequest but no columnSidecars");
//   it("should return empty responses when no requests provided");
//   it("should validate blocks before validating data sidecars");
//   it("should use validated blocks for data validation when both downloaded");
//   it("should handle mixed cached and downloaded blocks for validation");
//   it("should validate slot ranges match between blocks and data requests");
// });

// describe("validateBlockByRangeResponse", () => {
//   it("should accept valid chain of blocks");
//   it("should accept empty response during chain liveness issues");
//   it("should throw EXTRA_BLOCKS when more blocks than requested count");
//   it("should throw OUT_OF_RANGE_BLOCKS when block slot before startSlot");
//   it("should throw OUT_OF_RANGE_BLOCKS when block slot after lastValidSlot");
//   it("should throw OUT_OF_ORDER_BLOCKS when blocks not in ascending slot order");
//   it("should allow skip slots in block chain");
//   it("should validate parent root matches previous block root");
//   it("should throw PARENT_ROOT_MISMATCH when chain broken");
//   it("should handle single block response");
//   it("should handle maximum count blocks");
//   it("should compute block roots correctly for each fork");
//   it("should validate blocks at fork boundaries");
//   it("should handle blocks with same slot (reorgs)");
// });

// describe("validateBlobsByRangeResponse", () => {
//   it("should accept valid blob sidecars matching blocks");
//   it("should throw EXTRA_BLOBS when more blobs than expected");
//   it("should throw MISSING_BLOBS when fewer blobs than expected");
//   it("should validate blob count matches block kzg commitments");
//   it("should skip blocks with zero kzg commitments");
//   it("should validate blobs in consecutive (slot, index) order");
//   it("should validate blob indices are sequential within block");
//   it("should validate all blobs for a block are included");
//   it("should call validateBlockBlobSidecars for each block with blobs");
//   it("should handle blocks with different blob counts");
//   it("should validate blobs across multiple blocks");
//   it("should return validated blob sidecars grouped by block");
//   it("should handle maximum blob count per block");
//   it("should validate blob sidecars in parallel");
//   it("should propagate validation errors from validateBlockBlobSidecars");
// });

// describe("validateColumnsByRangeResponse", () => {
//   it("should accept valid column sidecars matching blocks");
//   it("should throw EXTRA_COLUMNS when more columns than expected");
//   it("should throw MISSING_COLUMNS when fewer columns than expected");
//   it("should validate column count matches requested columns times blocks with commitments");
//   it("should skip blocks with zero kzg commitments");
//   it("should validate columns in consecutive (slot, index) order");
//   it("should validate all requested column indices present for each block");
//   it("should validate column indices match requested columns array");
//   it("should validate columns are in order within each block");
//   it("should throw MISSING_COLUMNS when columns not in correct order");
//   it("should call validateBlockDataColumnSidecars for each block with columns");
//   it("should handle blocks with different commitment counts");
//   it("should validate columns across multiple blocks");
//   it("should return validated column sidecars grouped by block");
//   it("should handle partial column requests (subset of indices)");
//   it("should validate column sidecars in parallel");
//   it("should propagate validation errors from validateBlockDataColumnSidecars");
// });

describe("getBlocksForDataValidation", () => {
  const forkName = ForkName.capella;
  let chainOfBlocks: ReturnType<typeof generateChainOfBlockMaybeSidecars>;
  let blockInputs: IBlockInput[];
  let validatedBlocks: ValidatedBlock[];

  beforeEach(() => {
    chainOfBlocks = generateChainOfBlockMaybeSidecars({forkName, count: 32, oomProtection: true});
    blockInputs = chainOfBlocks.map(({block, rootHex}) =>
      BlockInputPreData.createFromBlock({
        block,
        forkName,
        blockRootHex: rootHex,
        daOutOfRange: true,
        seenTimestampSec: Date.now() / 1000,
        source: BlockInputSource.gossip,
      })
    );
    validatedBlocks = chainOfBlocks.map(({block, blockRoot}) => ({block, blockRoot}));
  });

  it("should return requested slot range from cached", () => {
    // Request slots 10-20 from cached blocks (slots 0-31)
    const dataRequest = {startSlot: 10, count: 10};
    const lastSlot = dataRequest.startSlot + dataRequest.count - 1;

    const result = getBlocksForDataValidation(dataRequest, blockInputs.slice(10, 20), undefined);

    expect(result).toHaveLength(10);
    expect(result[0].block.message.slot).toBe(dataRequest.startSlot);
    expect(result[dataRequest.count - 1].block.message.slot).toBe(lastSlot);
  });

  it("should filter out blocks before and after range from cached", () => {
    // Request slots 10-20 but provide cached blocks from slots 5-25
    const dataRequest = {startSlot: 10, count: 10};
    const lastSlot = dataRequest.startSlot + dataRequest.count - 1;
    const cached = blockInputs;

    const result = getBlocksForDataValidation(dataRequest, cached, undefined);

    expect(result).toHaveLength(10);
    expect(result[0].block.message.slot).toBe(dataRequest.startSlot);
    expect(result[dataRequest.count - 1].block.message.slot).toBe(lastSlot);
    // Verify no blocks outside range
    for (const block of result) {
      expect(block.block.message.slot).toBeGreaterThanOrEqual(10);
      expect(block.block.message.slot).toBeLessThan(20);
    }
  });

  it("should return requested slot range from current", () => {
    // Request slots 10-20 from current blocks (slots 0-31)
    const dataRequest = {startSlot: 10, count: 10};
    const lastSlot = dataRequest.startSlot + dataRequest.count - 1;
    const current = validatedBlocks.slice(10, 20);

    const result = getBlocksForDataValidation(dataRequest, undefined, current);

    expect(result).toHaveLength(10);
    expect(result[0].block.message.slot).toBe(dataRequest.startSlot);
    expect(result[dataRequest.count - 1].block.message.slot).toBe(lastSlot);
  });

  it("should filter out blocks before and after range from current", () => {
    // Request slots 10-20 but provide current blocks from slots 5-25
    const dataRequest = {startSlot: 10, count: 10};
    const lastSlot = dataRequest.startSlot + dataRequest.count - 1;
    const current = validatedBlocks;

    const result = getBlocksForDataValidation(dataRequest, undefined, current);

    expect(result).toHaveLength(10);
    expect(result[0].block.message.slot).toBe(dataRequest.startSlot);
    expect(result[dataRequest.count - 1].block.message.slot).toBe(lastSlot);
    // Verify no blocks outside range
    for (const block of result) {
      expect(block.block.message.slot).toBeGreaterThanOrEqual(10);
      expect(block.block.message.slot).toBeLessThan(20);
    }
  });

  it("should return requested slot range from combination of cached and current", () => {
    const dataRequest = {startSlot: 5, count: 25};
    const lastSlot = dataRequest.startSlot + dataRequest.count - 1;
    const cached = blockInputs.slice(0, 15);
    const current = validatedBlocks.slice(15);

    const result = getBlocksForDataValidation(dataRequest, cached, current);

    expect(result).toHaveLength(25);
    expect(result[0].block.message.slot).toBe(dataRequest.startSlot);

    expect(result[dataRequest.count - 1].block.message.slot).toBe(lastSlot);
  });

  it("should always return ValidatedBlocks for mixed block source", () => {
    const dataRequest = {startSlot: 5, count: 25};
    const cached = blockInputs.slice(0, 15);
    const current = validatedBlocks.slice(15);

    const result = getBlocksForDataValidation(dataRequest, cached, current);

    // All results should be ValidatedBlock type with block and blockRoot
    for (const validatedBlock of result) {
      expect(validatedBlock).toHaveProperty("block");
      expect(validatedBlock).toHaveProperty("blockRoot");
      expect(validatedBlock.blockRoot).toBeInstanceOf(Uint8Array);
    }
  });

  it("should maintain ascending slot order", () => {
    const dataRequest = {startSlot: 5, count: 25};
    const cached = blockInputs.slice(0, 15);
    const current = validatedBlocks.slice(15);

    const result = getBlocksForDataValidation(dataRequest, cached, current);

    expect(result.sort((a, b) => a.block.message.slot - b.block.message.slot)).toEqual(result);
  });

  it("should handle overlapping slot ranges between cached and current", () => {
    // Both cached and current have blocks for slots 12-15
    const dataRequest = {startSlot: 10, count: 10};
    const lastSlot = dataRequest.startSlot + dataRequest.count - 1;
    const cached = blockInputs.slice(0, 16); // slots 0-15
    const current = validatedBlocks.slice(12, 25); // slots 12-24

    const result = getBlocksForDataValidation(dataRequest, cached, current);

    // Should not have duplicates, cached takes precedence
    expect(result).toHaveLength(10);
    expect(result[0].block.message.slot).toBe(dataRequest.startSlot);
    expect(result[dataRequest.count - 1].block.message.slot).toBe(lastSlot);
    // Verify no duplicate slots
    const slots = result.map((b) => b.block.message.slot);
    const uniqueSlots = new Set(slots);
    expect(uniqueSlots.size).toBe(slots.length);
  });

  it("should return empty array when no blocks in range", () => {
    const dataRequest = {startSlot: 100, count: 10};
    const cached = blockInputs.slice(0, 10); // slots 0-9
    const current = validatedBlocks.slice(10, 20); // slots 10-19

    const result = getBlocksForDataValidation(dataRequest, cached, current);

    expect(result).toHaveLength(0);
  });

  it("should tolerate skip slots in cached and current", () => {
    const dataRequest = {startSlot: 0, count: 20};
    // Create sparse arrays with skip slots
    const cached = [blockInputs[1], blockInputs[3], blockInputs[5], blockInputs[7]];
    const current = [validatedBlocks[10], validatedBlocks[12], validatedBlocks[15], validatedBlocks[18]];

    const result = getBlocksForDataValidation(dataRequest, cached, current);

    expect(result).toHaveLength(cached.length + current.length);
    const slots = result.map(({block}) => block.message.slot);
    const expectedSlots = cached.map((b) => b.slot).concat(...current.map((b) => b.block.message.slot));
    expect(slots).toEqual(expectedSlots);

    // Verify ascending order is maintained despite skip slots
    for (let i = 1; i < slots.length; i++) {
      expect(slots[i]).toBeGreaterThan(slots[i - 1]);
    }
  });
});

// describe("Error handling", () => {
//   it("should build correct slot range string for blocks request");
//   it("should build correct slot range string for blobs request");
//   it("should build correct slot range string for columns request");
//   it("should handle missing request parameters in slot range string");
//   it("should create DownloadByRangeError with correct error codes");
//   it("should preserve error context in DownloadByRangeError");
//   it("should handle network errors appropriately");
//   it("should handle validation errors appropriately");
//   it("should handle cache errors appropriately");
// });

// describe("Integration scenarios", () => {
//   it("should handle full download and cache flow for blocks only");
//   it("should handle full download and cache flow for blocks with blobs");
//   it("should handle full download and cache flow for blocks with columns");
//   it("should handle partial responses within valid range");
//   it("should handle peer disconnection during download");
//   it("should handle fork transition during range download");
//   it("should handle reorg detection via parent root mismatch");
//   it("should handle maximum request size limits");
//   it("should handle minimum request size (count=1)");
//   it("should handle skip slots in epoch boundaries");
//   it("should handle genesis slot edge cases");
//   it("should handle far future slot requests");
// });
// });

describe("downloadByRange request errors", () => {
  const blocksRequest = {startSlot: 64, count: 32, step: 1};

  function networkRejectingWith(error: Error): INetwork {
    return {sendBeaconBlocksByRange: () => Promise.reject(error)} as Partial<INetwork> as INetwork;
  }

  async function downloadError(error: Error): Promise<unknown> {
    try {
      await downloadByRange({
        config,
        network: networkRejectingWith(error),
        logger: testLogger(),
        peerIdStr: "peer",
        blocksRequest,
      });
    } catch (e) {
      return e;
    }
    throw new Error("downloadByRange did not throw");
  }

  it("keeps rate limit metadata when the peer rate limits us", async () => {
    const rateLimitedUntilMs = Date.now() + 5_000;
    const err = await downloadError(new RequestError({code: RequestErrorCode.RESP_RATE_LIMITED, rateLimitedUntilMs}));
    expect(getRateLimitedUntilMs(err)).toBe(rateLimitedUntilMs);
  });

  it("keeps rate limit metadata when we rate limit ourselves", async () => {
    const rateLimitedUntilMs = Date.now() + 5_000;
    const err = await downloadError(
      new RequestError({code: RequestErrorCode.REQUEST_SELF_RATE_LIMITED, rateLimitedUntilMs})
    );
    expect(getRateLimitedUntilMs(err)).toBe(rateLimitedUntilMs);
  });

  it("wraps other request errors as REQ_RESP_ERROR", async () => {
    const err = await downloadError(new RequestError({code: RequestErrorCode.REQUEST_TIMEOUT}));
    expect(err).toBeInstanceOf(DownloadByRangeError);
    expect((err as DownloadByRangeError).type.code).toBe(DownloadByRangeErrorCode.REQ_RESP_ERROR);
    expect(getRateLimitedUntilMs(err)).toBeNull();
  });
});

describe("attester slashings", () => {
  const gloasConfig = createChainForkConfig({
    FULU_FORK_EPOCH: 0,
    GLOAS_FORK_EPOCH: 0,
    ATTESTER_SLASHINGS_DISABLED_EPOCH: 0,
  });

  it.each([
    {gloas: true, count: 0, enabled: true, accepted: true},
    {gloas: true, count: 1, enabled: true, accepted: false},
    {gloas: true, count: 1, enabled: false, accepted: true},
    {gloas: false, count: 1, enabled: true, accepted: true},
  ])(
    "range response with $count attester slashings, gloas=$gloas, flag=$enabled, accepted=$accepted",
    async ({gloas, count, enabled, accepted}) => {
      const block = (gloas ? ssz.gloas : ssz.phase0).SignedBeaconBlock.defaultValue();
      block.message.body.attesterSlashings = Array.from({length: count}, () =>
        ssz.gloas.AttesterSlashing.defaultValue()
      );
      const result = downloadByRange({
        config: gloas ? gloasConfig : config,
        rejectAttesterSlashings: enabled,
        network: {sendBeaconBlocksByRange: async () => [block]} as Partial<INetwork> as INetwork,
        logger: testLogger(),
        peerIdStr: "peer",
        blocksRequest: {startSlot: 0, count: 1, step: 1},
      });
      if (accepted) {
        expect((await result).result.responses.validatedBlocks?.[0].block).toBe(block);
      } else {
        await expect(result).rejects.toMatchObject({
          type: {code: DownloadByRangeErrorCode.ATTESTER_SLASHINGS_DISABLED, slot: 0},
        });
      }
    }
  );
});

describe("izar signature counts", () => {
  const izarConfig = createChainForkConfig({
    FULU_FORK_EPOCH: 0,
    GLOAS_FORK_EPOCH: 0,
    HEZE_FORK_EPOCH: 0,
    IZAR_FORK_EPOCH: 0,
  });

  it.each([
    {name: "one signature for each attester", attesters: 2, signatures: 2, code: null},
    {name: "one signature short", attesters: 2, signatures: 1, code: DownloadByRangeErrorCode.WRONG_SIGNATURE_COUNT},
    {name: "one signature extra", attesters: 2, signatures: 3, code: DownloadByRangeErrorCode.WRONG_SIGNATURE_COUNT},
    {
      name: "too many signatures",
      attesters: MAX_ATTESTATION_SIGNATURES_PER_BLOCK + 1,
      signatures: MAX_ATTESTATION_SIGNATURES_PER_BLOCK + 1,
      code: DownloadByRangeErrorCode.TOO_MANY_SIGNATURES,
    },
  ])("block with $name, code=$code", ({attesters, signatures, code}) => {
    const attestation = ssz.izar.Attestation.defaultValue();
    attestation.aggregationBits = BitArray.fromBoolArray(Array.from({length: attesters}, () => true));
    attestation.signature = Array.from({length: signatures}, () => ssz.izar.XMSSSignature.defaultValue());
    const block = ssz.izar.SignedBeaconBlock.defaultValue();
    block.message.body.attestations = [attestation];
    const validate = () => validateBlockByRangeResponse(izarConfig, {startSlot: 0, count: 1, step: 1}, [block]);

    if (code === null) {
      expect(validate().result).toHaveLength(1);
    } else {
      expect(validate).toThrowError(expect.objectContaining({type: {code, slot: 0}}));
    }
  });
});

describe("block commitment limit", () => {
  const forkConfig = createChainForkConfig({
    FULU_FORK_EPOCH: 0,
    BLOB_SCHEDULE: [
      {EPOCH: 0, MAX_BLOBS_PER_BLOCK: 1},
      {EPOCH: 1, MAX_BLOBS_PER_BLOCK: 2},
    ],
  });

  it("accepts a pre-Deneb block without consulting a blob schedule", () => {
    const block = ssz.phase0.SignedBeaconBlock.defaultValue();
    expect(validateBlockByRangeResponse(config, {startSlot: 0, count: 1, step: 1}, [block]).result).toHaveLength(1);
  });

  it("uses the bid commitments for a Gloas block", () => {
    const gloasConfig = createChainForkConfig({
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
      BLOB_SCHEDULE: [{EPOCH: 0, MAX_BLOBS_PER_BLOCK: 1}],
    });
    const block = ssz.gloas.SignedBeaconBlock.defaultValue();
    block.message.body.signedExecutionPayloadBid.message.blobKzgCommitments = [new Uint8Array(48), new Uint8Array(48)];
    expect(() => validateBlockByRangeResponse(gloasConfig, {startSlot: 0, count: 1, step: 1}, [block])).toThrowError(
      expect.objectContaining({
        type: {code: DownloadByRangeErrorCode.TOO_MANY_KZG_COMMITMENTS, slot: 0, count: 2, limit: 1},
      })
    );
  });

  it("applies the blob schedule at the block's own slot", () => {
    const block = ssz.fulu.SignedBeaconBlock.defaultValue();
    const request = {startSlot: 0, count: 1, step: 1};
    block.message.body.blobKzgCommitments.push(new Uint8Array(48));
    expect(validateBlockByRangeResponse(forkConfig, request, [block]).result).toHaveLength(1);

    block.message.body.blobKzgCommitments.push(new Uint8Array(48));
    expect(() => validateBlockByRangeResponse(forkConfig, request, [block])).toThrowError(
      expect.objectContaining({
        type: {code: DownloadByRangeErrorCode.TOO_MANY_KZG_COMMITMENTS, slot: 0, count: 2, limit: 1},
      })
    );

    block.message.slot = SLOTS_PER_EPOCH;
    expect(
      validateBlockByRangeResponse(forkConfig, {...request, startSlot: SLOTS_PER_EPOCH}, [block]).result
    ).toHaveLength(1);
  });
});

describe("0-block epoch", () => {
  const blocksRequest = {startSlot: 64, count: 32, step: 1};
  const columnsRequest = {startSlot: 64, count: 32, columns: [0, 1, 2, 3]};

  it("validateBlockByRangeResponse returns no blocks with a MISSING_BLOCKS_RESPONSE warning", () => {
    const {result, warnings} = validateBlockByRangeResponse(config, blocksRequest, []);
    expect(result).toEqual([]);
    expect(warnings?.map((w) => w.type.code)).toEqual([DownloadByRangeErrorCode.MISSING_BLOCKS_RESPONSE]);
  });

  it("validateResponses skips by-range column validation when the range has no blocks", async () => {
    const {result, warnings} = await validateResponses({
      config,
      blocksRequest,
      columnsRequest,
      blocks: [],
      columnSidecars: [],
    });
    expect(result.responses.validatedBlocks).toEqual([]);
    expect(result.responses.validatedColumnSidecars).toBeUndefined();
    expect(warnings?.map((w) => w.type.code)).toEqual([DownloadByRangeErrorCode.MISSING_BLOCKS_RESPONSE]);
  });

  it("validateResponses throws DATA_WITHOUT_BLOCKS for columns returned without blocks", async () => {
    await expect(
      validateResponses({
        config,
        blocksRequest,
        columnsRequest,
        blocks: [],
        columnSidecars: [ssz.fulu.DataColumnSidecar.defaultValue()],
      })
    ).rejects.toMatchObject({type: {code: DownloadByRangeErrorCode.DATA_WITHOUT_BLOCKS, columnSidecarCount: 1}});
  });

  it.each([
    {name: "with", withColumns: true},
    {name: "without", withColumns: false},
  ])(
    "validateResponses throws DATA_WITHOUT_BLOCKS for envelopes returned without blocks, $name columns request",
    async ({withColumns}) => {
      await expect(
        validateResponses({
          config,
          blocksRequest,
          columnsRequest: withColumns ? columnsRequest : undefined,
          envelopesRequest: {startSlot: blocksRequest.startSlot, count: blocksRequest.count},
          blocks: [],
          columnSidecars: [],
          payloadEnvelopes: [ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue()],
        })
      ).rejects.toMatchObject({type: {code: DownloadByRangeErrorCode.DATA_WITHOUT_BLOCKS, payloadEnvelopeCount: 1}});
    }
  );
});

describe("validateColumnsByRangeResponse", () => {
  it("warns about column indices out of order within a slot", async () => {
    const {block, blockRoot, columnSidecars} = generateBlockWithColumnSidecars({forkName: ForkName.fulu});
    const slot = block.message.slot;

    const {warnings} = await validateColumnsByRangeResponse(
      blocksAndDataConfig,
      {startSlot: slot, count: 1, columns: [0, 5]},
      [{blockRoot, block}],
      [columnSidecars[5], columnSidecars[0]]
    );

    expect(warnings?.map((w) => w.type.code)).toEqual([DownloadByRangeErrorCode.OUT_OF_ORDER_COLUMNS]);
  });
});

describe("downloadByRange dangling parent columns", () => {
  it("does not check the parent columns by root against the order of columns by range", async () => {
    const parent = generateBlockWithColumnSidecars({forkName: ForkName.gloas, slot: slots.gloas});
    const child = generateBlockWithColumnSidecars({
      forkName: ForkName.gloas,
      slot: slots.gloas + 1,
      parentRoot: parent.blockRoot,
    });
    const network = {
      sendBeaconBlocksByRange: async () => [child.block],
      sendDataColumnSidecarsByRange: async () => [child.columnSidecars[0]],
      sendDataColumnSidecarsByRoot: async () => [parent.columnSidecars[0]],
    } as Partial<INetwork> as INetwork;

    const {result, warnings} = await downloadByRange({
      config: blocksAndDataConfig,
      network,
      logger: testLogger(),
      peerIdStr: "peer",
      blocksRequest: {startSlot: child.block.message.slot, count: 1, step: 1},
      columnsRequest: {startSlot: child.block.message.slot, count: 1, columns: [0]},
      parentPayloadRequest: {blockRoot: parent.blockRoot, columns: [0]},
      parentPayload: {
        blockRoot: parent.blockRoot,
        blockRootHex: parent.rootHex,
        slot: parent.block.message.slot,
        proposerIndex: parent.block.message.proposerIndex,
        forkName: ForkName.gloas,
        bid: parent.block.message.body.signedExecutionPayloadBid.message,
      },
    });

    expect(warnings).toBeNull();
    expect(result.responses.validatedColumnSidecars?.map(({blockRoot}) => toRootHex(blockRoot))).toEqual([
      child.rootHex,
      parent.rootHex,
    ]);
  });
});

describe("validateEnvelopesByRangeResponse", () => {
  const blockHash = Buffer.alloc(32, 0x11);
  const block = ssz.gloas.SignedBeaconBlock.defaultValue();
  block.message.slot = 5;
  block.message.body.signedExecutionPayloadBid.message.blockHash = blockHash;
  const blockRoot = ssz.gloas.BeaconBlock.hashTreeRoot(block.message);
  const blockInput = BlockInputNoData.createFromBlock({
    block,
    blockRootHex: toRootHex(blockRoot),
    forkName: ForkName.gloas,
    daOutOfRange: false,
    source: BlockInputSource.byRange,
    seenTimestampSec: 0,
  });

  function envelope(payloadBlockHash: Uint8Array): gloas.SignedExecutionPayloadEnvelope {
    const signedEnvelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
    signedEnvelope.message.beaconBlockRoot = blockRoot;
    signedEnvelope.message.payload.slotNumber = block.message.slot;
    signedEnvelope.message.payload.blockHash = payloadBlockHash;
    return signedEnvelope;
  }

  const blockCases = [
    {name: "a block downloaded in this attempt", validated: true},
    {name: "a block cached from a previous attempt", validated: false},
  ];

  it.each(blockCases)("accepts an envelope whose payload block hash matches the bid of $name", ({validated}) => {
    const result = validateEnvelopesByRangeResponse(
      validated ? [{block, blockRoot}] : [],
      validated ? undefined : [blockInput],
      [envelope(blockHash)]
    );
    expect(result.get(block.message.slot)).toBeDefined();
  });

  it.each(blockCases)("rejects an envelope whose payload block hash does not match the bid of $name", ({validated}) => {
    expect(() =>
      validateEnvelopesByRangeResponse(validated ? [{block, blockRoot}] : [], validated ? undefined : [blockInput], [
        envelope(Buffer.alloc(32, 0xee)),
      ])
    ).toThrow(
      expect.objectContaining({
        type: expect.objectContaining({code: DownloadByRangeErrorCode.INVALID_ENVELOPE_BLOCK_HASH}),
      })
    );
  });

  describe("dangling parent envelope", () => {
    const parentPayload: ParentPayload = {
      blockRoot,
      blockRootHex: toRootHex(blockRoot),
      slot: block.message.slot,
      proposerIndex: block.message.proposerIndex,
      forkName: ForkName.gloas,
      bid: block.message.body.signedExecutionPayloadBid.message,
    };

    it("accepts an envelope whose slot and payload block hash match the parent bid", () => {
      const result = validateEnvelopesByRangeResponse([], undefined, [envelope(blockHash)], parentPayload);
      expect(result.get(block.message.slot)).toBeDefined();
    });

    it("rejects an envelope whose payload block hash does not match the parent bid", () => {
      expect(() =>
        validateEnvelopesByRangeResponse([], undefined, [envelope(Buffer.alloc(32, 0xee))], parentPayload)
      ).toThrow(
        expect.objectContaining({
          type: expect.objectContaining({code: DownloadByRangeErrorCode.INVALID_ENVELOPE_BLOCK_HASH}),
        })
      );
    });

    it("rejects an envelope whose slot does not match the parent", () => {
      const wrongSlot = envelope(blockHash);
      wrongSlot.message.payload.slotNumber = block.message.slot + 1;
      expect(() => validateEnvelopesByRangeResponse([], undefined, [wrongSlot], parentPayload)).toThrow(
        expect.objectContaining({
          type: expect.objectContaining({code: DownloadByRangeErrorCode.INVALID_ENVELOPE_SLOT}),
        })
      );
    });
  });
});

describe("cacheByRangeResponses", () => {
  const block = ssz.gloas.SignedBeaconBlock.defaultValue();
  block.message.slot = 5;
  block.message.body.signedExecutionPayloadBid.message.blockHash = Buffer.alloc(32, 0x11);
  const blockRoot = ssz.gloas.BeaconBlock.hashTreeRoot(block.message);
  const parentPayload: ParentPayload = {
    blockRoot,
    blockRootHex: toRootHex(blockRoot),
    slot: block.message.slot,
    proposerIndex: block.message.proposerIndex,
    forkName: ForkName.gloas,
    bid: block.message.body.signedExecutionPayloadBid.message,
  };
  const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
  envelope.message.beaconBlockRoot = blockRoot;
  envelope.message.payload.slotNumber = block.message.slot;
  envelope.message.payload.blockHash = parentPayload.bid.blockHash;

  function cacheParentEnvelope(entries: Map<RootHex, PayloadEnvelopeInput>): Map<number, PayloadEnvelopeInput> | null {
    const seenPayloadEnvelopeInputCache = {
      add: (): PayloadEnvelopeInput => {
        throw new Error("Not expected to add a block");
      },
      addFromBid: (props: Omit<CreateFromBidProps, "daOutOfRange">): PayloadEnvelopeInput => {
        let entry = entries.get(props.blockRootHex);
        if (entry === undefined) {
          entry = PayloadEnvelopeInput.createFromBid({...props, daOutOfRange: false});
          entries.set(props.blockRootHex, entry);
        }
        return entry;
      },
    };
    return cacheByRangeResponses({
      cache: {
        getByBlock: () => {
          throw new Error("Not expected to add a block");
        },
      },
      seenPayloadEnvelopeInputCache,
      peerIdStr: "peer",
      responses: {},
      batchBlocks: [],
      downloadedPayloadEnvelopes: new Map([[block.message.slot, envelope]]),
      existingPayloadEnvelopes: null,
      parentPayload,
      custodyConfig: {sampledColumns: [], custodyColumns: []},
      seenTimestampSec: 0,
    }).payloadEnvelopes;
  }

  it("recreates the dangling parent entry if it was evicted from the seen cache", () => {
    const entries = new Map<RootHex, PayloadEnvelopeInput>();
    const payloadEnvelopes = cacheParentEnvelope(entries);
    const entry = entries.get(parentPayload.blockRootHex);
    expect(entry?.getPayloadEnvelope()).toBe(envelope);
    expect(payloadEnvelopes?.get(block.message.slot)).toBe(entry);
  });

  it("adds the dangling parent envelope to the existing seen cache entry", () => {
    const existing = PayloadEnvelopeInput.createFromBid({
      ...parentPayload,
      sampledColumns: [],
      custodyColumns: [],
      seenTimestampSec: 0,
      source: PayloadEnvelopeInputSource.anchorState,
      daOutOfRange: false,
    });
    const entries = new Map([[parentPayload.blockRootHex, existing]]);
    const payloadEnvelopes = cacheParentEnvelope(entries);
    expect(entries.size).toBe(1);
    expect(existing.getPayloadEnvelope()).toBe(envelope);
    expect(payloadEnvelopes?.get(block.message.slot)).toBe(existing);
  });

  it("only adds fulu columns whose header signature matches the cached block", () => {
    const cachedBlock = ssz.fulu.SignedBeaconBlock.defaultValue();
    cachedBlock.message.slot = 5;
    cachedBlock.signature = Buffer.alloc(96, 0xaa);
    const fuluBlockRoot = ssz.fulu.BeaconBlock.hashTreeRoot(cachedBlock.message);
    const blockInput = BlockInputColumns.createFromBlock({
      block: cachedBlock,
      blockRootHex: toRootHex(fuluBlockRoot),
      forkName: ForkName.fulu,
      daOutOfRange: false,
      source: BlockInputSource.gossip,
      seenTimestampSec: 0,
      sampledColumns: [0],
      custodyColumns: [0],
    });
    const downloadedBlock = {...cachedBlock, signature: Buffer.alloc(96, 0xbb)};
    const columnSidecar = ssz.fulu.DataColumnSidecar.defaultValue();
    columnSidecar.signedBlockHeader.message.slot = cachedBlock.message.slot;
    columnSidecar.signedBlockHeader.signature = downloadedBlock.signature;

    function cacheColumns(): ReturnType<typeof cacheByRangeResponses> {
      return cacheByRangeResponses({
        cache: {getByBlock: () => blockInput},
        seenPayloadEnvelopeInputCache: {
          add: () => {
            throw new Error("Not expected to add a payload input");
          },
          addFromBid: () => {
            throw new Error("Not expected to add a payload input");
          },
        },
        peerIdStr: "peer",
        responses: {
          validatedBlocks: [{block: downloadedBlock, blockRoot: fuluBlockRoot}],
          validatedColumnSidecars: [{blockRoot: fuluBlockRoot, columnSidecars: [columnSidecar]}],
        },
        batchBlocks: [],
        downloadedPayloadEnvelopes: null,
        existingPayloadEnvelopes: null,
        custodyConfig: {sampledColumns: [0], custodyColumns: [0]},
        seenTimestampSec: 0,
      });
    }

    const {signatureMismatch} = cacheColumns();
    expect(signatureMismatch?.blockInput).toBe(blockInput);
    expect(signatureMismatch?.columnSidecar).toBe(columnSidecar);
    expect(blockInput.hasColumn(0)).toBe(false);

    columnSidecar.signedBlockHeader.signature = cachedBlock.signature;
    expect(cacheColumns().signatureMismatch).toBeNull();
    expect(blockInput.hasColumn(0)).toBe(true);
  });
});
