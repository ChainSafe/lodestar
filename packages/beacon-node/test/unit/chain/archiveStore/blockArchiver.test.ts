import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {fromHexString, toHexString} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {PayloadStatus} from "@lodestar/fork-choice";
import {testLogger} from "@lodestar/logger/test-utils";
import {computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {LogLevel} from "@lodestar/utils";
import {
  LateCanonicalBlockReason,
  MAX_PRUNE_DATA_COLUMN_SLOTS_PER_RUN,
  archiveBlocks,
  deleteOrphanedBlocks,
  sweepUnknownHotBlocks,
} from "../../../../src/chain/archiveStore/utils/archiveBlocks.js";
import {ZERO_HASH_HEX} from "../../../../src/constants/index.js";
import type {Metrics} from "../../../../src/metrics/metrics.js";
import {MockedBeaconChain, getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";
import {MockedBeaconDb, getMockedBeaconDb} from "../../../mocks/mockedBeaconDb.js";
import {generateProtoBlock} from "../../../utils/typeGenerator.js";

const toHotKey = (root: Uint8Array): Uint8Array => Buffer.concat([Buffer.from([0xff]), root]);

function toAsyncIterable<T>(items: T[]): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const item of items) yield item;
    },
  };
}

describe("block archiver task", () => {
  const logger = testLogger();

  let dbStub: MockedBeaconDb;
  let forkChoiceStub: MockedBeaconChain["forkChoice"];
  let lightclientServer: MockedBeaconChain["lightClientServer"];

  beforeEach(() => {
    const chain = getMockedBeaconChain();
    dbStub = getMockedBeaconDb();
    forkChoiceStub = chain.forkChoice;
    lightclientServer = chain.lightClientServer;

    vi.spyOn(dbStub.blockArchive, "batchArchiveAndDeleteHot");
    vi.spyOn(dbStub.block, "batchDelete");
    vi.spyOn(dbStub.block, "encodeKey").mockImplementation(toHotKey);
    vi.spyOn(dbStub.dataColumnSidecarArchive, "putManyBinary");
    vi.spyOn(dbStub.dataColumnSidecar, "deleteMany");
    vi.spyOn(dbStub.blobSidecarsArchive, "keys").mockResolvedValue([]);
    vi.spyOn(dbStub.dataColumnSidecarArchive, "keys").mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("migrates canonical hot blocks missed by archiving and deletes the unknown rest", async () => {
    const root = (n: number): Uint8Array<ArrayBuffer> => new Uint8Array(32).fill(n);
    const blockAtSlot = (slot: number, parentRoot: Uint8Array): Uint8Array => {
      const block = ssz.phase0.SignedBeaconBlock.defaultValue();
      block.message.slot = slot;
      block.message.parentRoot = parentRoot;
      return ssz.phase0.SignedBeaconBlock.serialize(block);
    };
    const envelopeAtSlot = (slot: number): Uint8Array => {
      const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
      envelope.message.payload.slotNumber = slot;
      return ssz.gloas.SignedExecutionPayloadEnvelope.serialize(envelope);
    };
    const config = createChainForkConfig({...defaultConfig, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 0});
    // Canonical chain: 5 <- 6 (hot, write landed after its archive run) <- 7 (archived) <- finalized block.
    // 8 and 9 are orphans, 3 is above the finalized slot, 1 is known to fork choice.
    const hotBlocks = new Map([
      [toHexString(root(1)), blockAtSlot(10, root(0))],
      [toHexString(root(3)), blockAtSlot(40, root(0))],
      [toHexString(root(5)), blockAtSlot(18, root(4))],
      [toHexString(root(6)), blockAtSlot(20, root(5))],
      [toHexString(root(8)), blockAtSlot(19, root(5))],
      [toHexString(root(9)), blockAtSlot(21, root(8))],
    ]);
    const hotEnvelopes = new Map([
      [toHexString(root(1)), envelopeAtSlot(10)],
      [toHexString(root(6)), envelopeAtSlot(20)],
      [toHexString(root(9)), envelopeAtSlot(21)],
    ]);
    // Repositories share prototype methods, so stub each instance separately
    dbStub.block.keys = vi.fn(async () => [...hotBlocks.keys()].map((hex) => fromHexString(hex)));
    dbStub.block.getBinary = vi.fn(async (key: Uint8Array) => hotBlocks.get(toHexString(key)) ?? null);
    dbStub.block.batchDelete = vi.fn(async (keys: Uint8Array[]) => {
      for (const key of keys) hotBlocks.delete(toHexString(key));
    });
    dbStub.executionPayloadEnvelope.keys = vi.fn(async () => [...hotEnvelopes.keys()].map((hex) => fromHexString(hex)));
    dbStub.executionPayloadEnvelope.getBinary = vi.fn(
      async (key: Uint8Array) => hotEnvelopes.get(toHexString(key)) ?? null
    );
    dbStub.blockArchive.getSlotByParentRoot = vi.fn(async (key: Uint8Array) =>
      toHexString(key) === toHexString(root(6)) ? 22 : null
    );
    dbStub.blockArchive.getSlotByRoot = vi.fn(async () => null);
    dbStub.executionPayloadEnvelope.batchDelete = vi.fn(async (keys: Uint8Array[]) => {
      for (const key of keys) hotEnvelopes.delete(toHexString(key));
    });
    vi.mocked(dbStub.blockArchive.batchArchiveAndDeleteHot).mockImplementation(async (items) => {
      for (const {blockRoot} of items) hotBlocks.delete(toHexString(blockRoot));
    });
    const known = toHexString(root(1));
    forkChoiceStub.hasBlockHexUnsafe = vi.fn((blockRoot: string) => blockRoot === known);
    forkChoiceStub.hasPayloadHexUnsafe = vi.fn((blockRoot: string) => blockRoot === known);
    const finalizedBlock = generateProtoBlock({slot: 32, parentRoot: toHexString(root(7))});
    const unknownHotEntries = {blocks: new Map(), payloadEnvelopes: new Map(), keptPayloadEnvelopes: new Set<string>()};

    await sweepUnknownHotBlocks(config, dbStub, forkChoiceStub, logger, finalizedBlock, unknownHotEntries);

    expect(dbStub.blockArchive.batchArchiveAndDeleteHot).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({slot: 18}), expect.objectContaining({slot: 20})])
    );
    expect(dbStub.block.batchDelete).toHaveBeenLastCalledWith([root(9), root(8)]);
    expect(dbStub.executionPayloadEnvelope.batchDelete).toHaveBeenCalledWith([root(9), root(8)]);
    expect(dbStub.dataColumns.deleteMany).toHaveBeenCalledWith([
      {slot: 21, blockRoot: toHexString(root(9))},
      {slot: 19, blockRoot: toHexString(root(8))},
    ]);

    // The block above the finalized slot and the envelope kept for the canonical block are not read again
    vi.mocked(dbStub.block.getBinary).mockClear();
    vi.mocked(dbStub.executionPayloadEnvelope.getBinary).mockClear();
    await sweepUnknownHotBlocks(config, dbStub, forkChoiceStub, logger, finalizedBlock, unknownHotEntries);
    expect(dbStub.block.getBinary).not.toHaveBeenCalled();
    expect(dbStub.executionPayloadEnvelope.getBinary).not.toHaveBeenCalled();
  });

  it("should archive finalized blocks", async () => {
    const config = defaultConfig;
    const blockBytes = ssz.phase0.SignedBeaconBlock.serialize(ssz.phase0.SignedBeaconBlock.defaultValue());
    vi.spyOn(dbStub.block, "getBinary").mockResolvedValue(Buffer.from(blockBytes));
    // block i has slot i+1
    const blocks = Array.from({length: 5}, (_, i) =>
      generateProtoBlock({
        slot: i + 1,
        blockRoot: toHexString(Buffer.alloc(32, i + 1)),
        payloadStatus: PayloadStatus.FULL,
      })
    );
    const canonicalBlocks = [blocks[4], blocks[3], blocks[1], blocks[0]];
    const nonCanonicalBlocks = [blocks[2]];
    const currentEpoch = 8;
    vi.spyOn(forkChoiceStub, "getAllAncestorAndNonAncestorBlocksDefaultStatus").mockReturnValue({
      ancestors: canonicalBlocks,
      nonAncestors: nonCanonicalBlocks,
    });
    await archiveBlocksAndDeleteOrphans(
      config,
      dbStub,
      forkChoiceStub,
      lightclientServer,
      logger,
      {epoch: 5, root: fromHexString(ZERO_HASH_HEX), rootHex: ZERO_HASH_HEX},
      currentEpoch,
      null,
      false
    );

    const expectedData = canonicalBlocks
      .map((summary) => ({
        key: summary.slot,
        value: blockBytes,
        slot: summary.slot,
        blockRoot: fromHexString(summary.blockRoot),
        parentRoot: fromHexString(summary.parentRoot),
        hotKey: toHotKey(fromHexString(summary.blockRoot)),
      }))
      .map((data) => ({
        ...data,
        value: Buffer.from(data.value),
        parentRoot: Buffer.from(data.parentRoot),
      }));

    expect(dbStub.blockArchive.batchArchiveAndDeleteHot).toHaveBeenNthCalledWith(1, expectedData);
    // delete non canonical blocks
    expect(dbStub.block.batchDelete).toHaveBeenCalledOnce();
    expect(dbStub.block.batchDelete).toBeCalledWith([blocks[2]].map((summary) => fromHexString(summary.blockRoot)));
    expect(dbStub.dataColumns.deleteMany).not.toHaveBeenCalled();
  });

  it.each(["fulu", "gloas"] as const)("archives %s blocks without legacy columns", async (fork) => {
    const config = createChainForkConfig({
      ...defaultConfig,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: fork === "gloas" ? 0 : Infinity,
      GAS_LIMIT_SCHEDULE: [],
      MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS: 2,
    });
    const blockType = config.getForkTypes(0).SignedBeaconBlock;
    const block = blockType.defaultValue();
    const blockBytes = blockType.serialize(block);
    vi.spyOn(dbStub.executionPayloadEnvelope, "getBinary").mockResolvedValue(null);
    const dataColumn = ssz.fulu.DataColumnSidecar.defaultValue();
    const dataColumnBytes = ssz.fulu.DataColumnSidecar.serialize(dataColumn);

    vi.spyOn(dbStub.block, "getBinary").mockResolvedValue(blockBytes);
    vi.spyOn(dbStub.dataColumnSidecar, "valuesStreamBinary").mockReturnValue(
      toAsyncIterable([{id: dataColumn.index, prefix: block.message.stateRoot, value: dataColumnBytes}])
    );

    const blocks = Array.from({length: 5}, (_, i) =>
      generateProtoBlock({
        slot: i + 1,
        blockRoot: toHexString(Buffer.alloc(32, i + 1)),
        payloadStatus: PayloadStatus.FULL,
      })
    );
    const canonicalBlocks = [blocks[4], blocks[3], blocks[1], blocks[0]];
    vi.spyOn(forkChoiceStub, "getAllAncestorAndNonAncestorBlocksDefaultStatus").mockReturnValue({
      ancestors: canonicalBlocks,
      nonAncestors: [],
    });

    await archiveBlocksAndDeleteOrphans(
      config,
      dbStub,
      forkChoiceStub,
      lightclientServer,
      logger,
      {epoch: 1, root: fromHexString(ZERO_HASH_HEX), rootHex: ZERO_HASH_HEX},
      2,
      null,
      false
    );

    expect(dbStub.blockArchive.batchArchiveAndDeleteHot).toHaveBeenCalledTimes(1);
    expect(vi.mocked(dbStub.blockArchive.batchArchiveAndDeleteHot).mock.calls[0][0].map(({slot}) => slot)).toEqual(
      canonicalBlocks.map(({slot}) => slot)
    );
    expect(dbStub.dataColumnSidecar.valuesStreamBinary).not.toHaveBeenCalled();
    expect(dbStub.dataColumnSidecar.deleteMany).not.toHaveBeenCalled();
    expect(dbStub.dataColumnSidecarArchive.putManyBinary).not.toHaveBeenCalled();
  });

  it.each(["fulu", "gloas"] as const)("skips legacy columns for the archived %s boundary", async (fork) => {
    const config = createChainForkConfig({
      ...defaultConfig,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: fork === "gloas" ? 0 : Infinity,
      GAS_LIMIT_SCHEDULE: [],
      MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS: 4,
    });
    const blockType = config.getForkTypes(0).SignedBeaconBlock;
    const block = blockType.defaultValue();
    const blockBytes = blockType.serialize(block);
    vi.spyOn(dbStub.executionPayloadEnvelope, "getBinary").mockResolvedValue(null);
    const dataColumn = ssz.fulu.DataColumnSidecar.defaultValue();
    const dataColumnBytes = ssz.fulu.DataColumnSidecar.serialize(dataColumn);
    const newAncestor = generateProtoBlock({
      slot: 4,
      blockRoot: toHexString(Buffer.alloc(32, 4)),
      payloadStatus: PayloadStatus.FULL,
    });
    const boundary = generateProtoBlock({
      slot: 2,
      blockRoot: toHexString(Buffer.alloc(32, 2)),
      payloadStatus: PayloadStatus.FULL,
    });

    vi.spyOn(dbStub.block, "getBinary").mockImplementation(async (root: Uint8Array) =>
      toHexString(root) === newAncestor.blockRoot ? Buffer.from(blockBytes) : null
    );
    vi.spyOn(dbStub.dataColumnSidecar, "valuesStreamBinary").mockReturnValue(
      toAsyncIterable([{id: dataColumn.index, prefix: block.message.stateRoot, value: dataColumnBytes}])
    );
    vi.spyOn(forkChoiceStub, "getAllAncestorAndNonAncestorBlocksDefaultStatus").mockReturnValue({
      ancestors: [newAncestor, boundary],
      nonAncestors: [],
    });

    await archiveBlocksAndDeleteOrphans(
      config,
      dbStub,
      forkChoiceStub,
      lightclientServer,
      logger,
      {epoch: 1, root: fromHexString(ZERO_HASH_HEX), rootHex: ZERO_HASH_HEX},
      1,
      null,
      false
    );

    expect(dbStub.blockArchive.batchArchiveAndDeleteHot).toHaveBeenCalledTimes(1);
    expect(vi.mocked(dbStub.blockArchive.batchArchiveAndDeleteHot).mock.calls[0][0]).toHaveLength(1);
    expect(vi.mocked(dbStub.blockArchive.batchArchiveAndDeleteHot).mock.calls[0][0][0].slot).toBe(newAncestor.slot);
    expect(dbStub.dataColumnSidecar.valuesStreamBinary).not.toHaveBeenCalled();
    expect(dbStub.dataColumnSidecar.deleteMany).not.toHaveBeenCalled();
    expect(dbStub.dataColumnSidecarArchive.putManyBinary).not.toHaveBeenCalled();
  });

  it("does not treat sibling payload variants of canonical blocks as non-canonical", async () => {
    // Post-gloas a block has three fork choice nodes (PENDING/EMPTY/FULL) sharing one blockRoot. Fork choice drops
    // PENDING from nonAncestors, and only one of EMPTY/FULL is on the ancestor walk, so the other sibling shows up in
    // nonAncestors. Block-level data (block, light client witness/header) must not be pruned for it, while
    // payload-level data (sidecars, execution payload envelopes) of the losing variant must still be pruned.
    const config = createChainForkConfig({
      ...defaultConfig,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
      MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS: 2,
    });
    const blockBytes = ssz.gloas.SignedBeaconBlock.serialize(ssz.gloas.SignedBeaconBlock.defaultValue());
    vi.spyOn(dbStub.block, "getBinary").mockResolvedValue(blockBytes);
    vi.spyOn(dbStub.dataColumnSidecar, "valuesStreamBinary").mockReturnValue(toAsyncIterable([]));
    vi.spyOn(dbStub.dataColumnSidecarArchive, "keys").mockResolvedValue([]);
    vi.spyOn(dbStub.executionPayloadEnvelope, "batchDelete");
    const pruneSpy = vi.spyOn(lightclientServer, "pruneNonCheckpointData").mockResolvedValue(undefined);

    const root = (i: number): string => toHexString(Buffer.alloc(32, i));
    // The finalized checkpoint at slot 64 builds on the EMPTY variant at slot 32 after skipped slots.
    // This finalizes the EMPTY payload choice while slot 32 remains a checkpoint block.
    const finalizedPending = generateProtoBlock({
      slot: 64,
      blockRoot: root(4),
      parentRoot: root(1),
      parentBlockHash: ZERO_HASH_HEX,
      payloadStatus: PayloadStatus.PENDING,
    });
    const boundaryEmpty = generateProtoBlock({
      slot: 32,
      blockRoot: root(1),
      parentRoot: root(2),
      parentBlockHash: ZERO_HASH_HEX,
      payloadStatus: PayloadStatus.EMPTY,
    });
    const boundaryFull = generateProtoBlock({
      slot: 32,
      blockRoot: root(1),
      parentRoot: root(2),
      parentBlockHash: ZERO_HASH_HEX,
      payloadStatus: PayloadStatus.FULL,
    });
    const parentFull = generateProtoBlock({
      slot: 31,
      blockRoot: root(2),
      parentBlockHash: ZERO_HASH_HEX,
      payloadStatus: PayloadStatus.FULL,
    });
    const parentEmpty = {...parentFull, payloadStatus: PayloadStatus.EMPTY};
    const orphan = generateProtoBlock({
      slot: 30,
      blockRoot: root(3),
      parentBlockHash: ZERO_HASH_HEX,
      payloadStatus: PayloadStatus.FULL,
    });
    const orphanEmpty = {...orphan, payloadStatus: PayloadStatus.EMPTY};
    const canonicalBlocks = [finalizedPending, boundaryEmpty, parentFull];
    const nonCanonicalBlocks = [boundaryFull, parentEmpty, orphan, orphanEmpty];

    vi.spyOn(forkChoiceStub, "getAllAncestorAndNonAncestorBlocksDefaultStatus").mockReturnValue({
      ancestors: canonicalBlocks,
      nonAncestors: nonCanonicalBlocks,
    });

    await archiveBlocksAndDeleteOrphans(
      config,
      dbStub,
      forkChoiceStub,
      lightclientServer,
      logger,
      {epoch: 2, root: fromHexString(finalizedPending.blockRoot), rootHex: finalizedPending.blockRoot},
      3,
      null,
      false
    );

    // Block-level: delete only the orphan as non-canonical
    expect(dbStub.block.batchDelete).toBeCalledWith([fromHexString(root(3))]);
    for (const [i, [roots]] of vi.mocked(dbStub.block.batchDelete).mock.calls.entries()) {
      const hexes = roots.map((r) => toHexString(r));
      if (hexes.includes(root(3))) {
        expect(hexes, `block.batchDelete call ${i} deletes more than the orphan`).toEqual([root(3)]);
      }
    }

    // Payload-level: the losing FULL payload of the EMPTY-finalized block and the orphan are pruned
    expect(dbStub.dataColumns.deleteMany).toHaveBeenCalledWith([
      {slot: boundaryFull.slot, blockRoot: boundaryFull.blockRoot},
      {slot: orphan.slot, blockRoot: orphan.blockRoot},
    ]);
    // root(1) is EMPTY-finalized, so its losing FULL envelope is deleted.
    // Only root(2), the canonical FULL parent, is eligible for envelope migration to cold storage.
    expect(dbStub.executionPayloadEnvelope.batchDelete).toHaveBeenCalledTimes(1);
    expect(dbStub.executionPayloadEnvelope.batchDelete).toBeCalledWith([
      fromHexString(boundaryFull.blockRoot),
      fromHexString(orphan.blockRoot),
    ]);

    // Keep light client data of canonical blocks, prune the orphan and the canonical non-checkpoint block
    expect(pruneSpy).toHaveBeenCalledTimes(1);
    const pruned = pruneSpy.mock.calls[0][0].map((r) => toHexString(r));
    expect(pruned).toContain(root(3)); // orphan
    expect(pruned).toContain(root(2)); // canonical but not an epoch boundary block
    expect(pruned).not.toContain(root(1)); // canonical epoch boundary block
  });

  it("prunes a dangling Gloas FULL payload without pruning its block or light client data", async () => {
    const config = createChainForkConfig({
      ...defaultConfig,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
    });
    // An earlier archive run handled this root's block data and pruned its PENDING/EMPTY nodes.
    const danglingFull = generateProtoBlock({
      slot: 32,
      blockRoot: toHexString(Buffer.alloc(32, 1)),
      parentBlockHash: ZERO_HASH_HEX,
      payloadStatus: PayloadStatus.FULL,
    });
    const previousFinalized = generateProtoBlock({
      slot: 64,
      blockRoot: toHexString(Buffer.alloc(32, 2)),
      parentBlockHash: ZERO_HASH_HEX,
      payloadStatus: PayloadStatus.EMPTY,
    });
    const finalizedPending = generateProtoBlock({
      slot: 96,
      blockRoot: toHexString(Buffer.alloc(32, 3)),
      parentRoot: previousFinalized.blockRoot,
      parentBlockHash: ZERO_HASH_HEX,
      payloadStatus: PayloadStatus.PENDING,
    });
    vi.spyOn(dbStub.block, "getBinary").mockResolvedValue(null);
    vi.spyOn(dbStub.executionPayloadEnvelope, "batchDelete");
    const pruneSpy = vi.spyOn(lightclientServer, "pruneNonCheckpointData").mockResolvedValue(undefined);
    vi.spyOn(forkChoiceStub, "getAllAncestorAndNonAncestorBlocksDefaultStatus").mockReturnValue({
      ancestors: [finalizedPending, previousFinalized],
      nonAncestors: [danglingFull],
    });

    await archiveBlocksAndDeleteOrphans(
      config,
      dbStub,
      forkChoiceStub,
      lightclientServer,
      logger,
      {epoch: 3, root: fromHexString(finalizedPending.blockRoot), rootHex: finalizedPending.blockRoot},
      4,
      null,
      false,
      undefined,
      true
    );

    expect(dbStub.dataColumns.deleteMany).toHaveBeenCalledWith([
      {slot: danglingFull.slot, blockRoot: danglingFull.blockRoot},
    ]);
    expect(dbStub.executionPayloadEnvelope.batchDelete).toHaveBeenCalledWith([fromHexString(danglingFull.blockRoot)]);
    expect(dbStub.block.batchDelete).not.toHaveBeenCalled();
    expect(dbStub.block.getBinary).not.toHaveBeenCalledWith(fromHexString(danglingFull.blockRoot));
    expect(pruneSpy).toHaveBeenCalledExactlyOnceWith([]);
  });

  it("deletes the envelope of an orphaned Gloas payload when the finalized checkpoint is before Gloas", async () => {
    const config = createChainForkConfig({
      ...defaultConfig,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 4,
    });
    const finalized = generateProtoBlock({
      slot: computeStartSlotAtEpoch(3),
      blockRoot: toHexString(Buffer.alloc(32, 1)),
    });
    const fuluOrphan = generateProtoBlock({
      slot: computeStartSlotAtEpoch(4) - 1,
      blockRoot: toHexString(Buffer.alloc(32, 2)),
      payloadStatus: PayloadStatus.FULL,
    });
    const gloasOrphan = generateProtoBlock({
      slot: computeStartSlotAtEpoch(4),
      blockRoot: toHexString(Buffer.alloc(32, 3)),
      parentBlockHash: ZERO_HASH_HEX,
      payloadStatus: PayloadStatus.FULL,
    });
    vi.spyOn(dbStub.block, "getBinary").mockResolvedValue(null);
    vi.spyOn(dbStub.executionPayloadEnvelope, "batchDelete");
    vi.spyOn(forkChoiceStub, "getAllAncestorAndNonAncestorBlocksDefaultStatus").mockReturnValue({
      ancestors: [finalized],
      nonAncestors: [fuluOrphan, gloasOrphan],
    });

    await archiveBlocksAndDeleteOrphans(
      config,
      dbStub,
      forkChoiceStub,
      undefined,
      logger,
      {epoch: 3, root: fromHexString(finalized.blockRoot), rootHex: finalized.blockRoot},
      5,
      null,
      false
    );

    expect(dbStub.executionPayloadEnvelope.batchDelete).toHaveBeenCalledExactlyOnceWith([
      fromHexString(gloasOrphan.blockRoot),
    ]);
  });

  it("should delete sidecars only for non-canonical FULL payload variants", async () => {
    const config = createChainForkConfig({
      ...defaultConfig,
      DENEB_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
    });
    const fullRoot = toHexString(Buffer.alloc(32, 1));
    const emptyRoot = toHexString(Buffer.alloc(32, 2));
    const canonicalFull = generateProtoBlock({slot: 3, blockRoot: fullRoot, payloadStatus: PayloadStatus.FULL});
    const nonCanonicalEmpty = generateProtoBlock({slot: 3, blockRoot: fullRoot, payloadStatus: PayloadStatus.EMPTY});
    const canonicalEmpty = generateProtoBlock({slot: 4, blockRoot: emptyRoot, payloadStatus: PayloadStatus.EMPTY});
    const nonCanonicalFull = generateProtoBlock({slot: 4, blockRoot: emptyRoot, payloadStatus: PayloadStatus.FULL});
    vi.spyOn(forkChoiceStub, "getAllAncestorAndNonAncestorBlocksDefaultStatus").mockReturnValue({
      ancestors: [canonicalFull, canonicalEmpty],
      nonAncestors: [nonCanonicalEmpty, nonCanonicalFull],
    });

    await archiveBlocksAndDeleteOrphans(
      config,
      dbStub,
      forkChoiceStub,
      lightclientServer,
      logger,
      {epoch: 5, root: fromHexString(ZERO_HASH_HEX), rootHex: ZERO_HASH_HEX},
      8,
      null,
      false
    );

    expect(dbStub.dataColumns.deleteMany).toHaveBeenCalledWith([
      {slot: nonCanonicalFull.slot, blockRoot: nonCanonicalFull.blockRoot},
    ]);
  });

  it("is a no-op when ancestors and non-ancestors are empty", async () => {
    const config = createChainForkConfig({
      ...defaultConfig,
      FULU_FORK_EPOCH: 0,
      MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS: 4,
    });

    vi.spyOn(forkChoiceStub, "getAllAncestorAndNonAncestorBlocksDefaultStatus").mockReturnValue({
      ancestors: [],
      nonAncestors: [],
    });
    await archiveBlocksAndDeleteOrphans(
      config,
      dbStub,
      forkChoiceStub,
      lightclientServer,
      logger,
      {epoch: 1, root: fromHexString(ZERO_HASH_HEX), rootHex: ZERO_HASH_HEX},
      1,
      null,
      false
    );

    expect(dbStub.blockArchive.batchArchiveAndDeleteHot).not.toHaveBeenCalled();
  });

  it("should retain non-canonical blocks when flat file cleanup fails", async () => {
    const config = createChainForkConfig({...defaultConfig, FULU_FORK_EPOCH: 0});
    const block = generateProtoBlock({
      slot: 3,
      blockRoot: toHexString(Buffer.alloc(32, 3)),
      payloadStatus: PayloadStatus.FULL,
    });
    vi.spyOn(forkChoiceStub, "getAllAncestorAndNonAncestorBlocksDefaultStatus").mockReturnValue({
      ancestors: [],
      nonAncestors: [block],
    });
    const deleteError = new Error("flat file cleanup failed");
    vi.mocked(dbStub.dataColumns.deleteMany).mockRejectedValueOnce(deleteError);

    await expect(
      archiveBlocksAndDeleteOrphans(
        config,
        dbStub,
        forkChoiceStub,
        lightclientServer,
        logger,
        {epoch: 5, root: fromHexString(ZERO_HASH_HEX), rootHex: ZERO_HASH_HEX},
        8,
        null,
        false
      )
    ).rejects.toBe(deleteError);

    expect(dbStub.dataColumns.deleteMany).toHaveBeenCalledWith([{slot: block.slot, blockRoot: block.blockRoot}]);
    expect(dbStub.block.batchDelete).not.toHaveBeenCalled();
  });

  it.each([{prunedSlots: []}, {prunedSlots: [96, 98, 99]}])(
    "should report pruned column slots $prunedSlots for the retained window",
    async ({prunedSlots}) => {
      const config = createChainForkConfig({
        ...defaultConfig,
        DENEB_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
        MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS: 2,
      });

      const block = ssz.fulu.SignedBeaconBlock.defaultValue();
      const blockBytes = ssz.fulu.SignedBeaconBlock.serialize(block);
      vi.spyOn(dbStub.block, "getBinary").mockResolvedValue(blockBytes);

      const blocks = Array.from({length: 3}, (_, i) =>
        generateProtoBlock({
          slot: 100 + i,
          blockRoot: toHexString(Buffer.alloc(32, i + 1)),
          payloadStatus: PayloadStatus.FULL,
        })
      );
      const canonicalBlocks = [blocks[2], blocks[1], blocks[0]];

      vi.spyOn(forkChoiceStub, "getAllAncestorAndNonAncestorBlocksDefaultStatus").mockReturnValue({
        ancestors: canonicalBlocks,
        nonAncestors: [],
      });

      const currentEpoch = 10;
      const verbose = vi.spyOn(logger, LogLevel.verbose);
      vi.mocked(dbStub.dataColumns.pruneBefore).mockResolvedValue(prunedSlots);
      await archiveBlocksAndDeleteOrphans(
        config,
        dbStub,
        forkChoiceStub,
        lightclientServer,
        logger,
        {
          epoch: currentEpoch,
          root: fromHexString(ZERO_HASH_HEX),
          rootHex: ZERO_HASH_HEX,
        },
        currentEpoch,
        null,
        false
      );

      const columnsPruneSlot = computeStartSlotAtEpoch(
        currentEpoch - config.MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS
      );
      expect(dbStub.dataColumns.pruneBefore).toHaveBeenCalledWith(
        columnsPruneSlot,
        MAX_PRUNE_DATA_COLUMN_SLOTS_PER_RUN
      );
      if (prunedSlots.length > 0) {
        expect(verbose).toHaveBeenCalledWith(
          "dataColumnSidecars prune",
          expect.objectContaining({slotRange: "[96, 98-99]", numOfSlots: 3})
        );
      } else {
        expect(verbose).toHaveBeenCalledWith(
          "dataColumnSidecars prune: no entries before slot",
          expect.objectContaining({slot: columnsPruneSlot})
        );
      }
    }
  );

  describe("audit late-imported-but-canonical blocks", () => {
    // newest -> oldest; last element is the previous-finalized boundary (excluded). Late =
    // importedTimely === false. Invariant: timeliness === false implies importedTimely === false.
    //   slot 10: late import, received late     => late_receive
    //   slot  9: imported on time               => not late
    //   slot  8: late import, received on time   => slow_import
    //   slot  7: boundary, excluded
    function getCanonicalBlocksWithLateImports() {
      return [
        generateProtoBlock({
          slot: 10,
          blockRoot: toHexString(Buffer.alloc(32, 10)),
          importedTimely: false,
          timeliness: false,
        }),
        generateProtoBlock({
          slot: 9,
          blockRoot: toHexString(Buffer.alloc(32, 9)),
          importedTimely: true,
          timeliness: true,
        }),
        generateProtoBlock({
          slot: 8,
          blockRoot: toHexString(Buffer.alloc(32, 8)),
          importedTimely: false,
          timeliness: true,
        }),
        generateProtoBlock({
          slot: 7,
          blockRoot: toHexString(Buffer.alloc(32, 7)),
          importedTimely: false,
          timeliness: false,
        }),
      ];
    }

    function getMetricsWithIncSpy() {
      const inc = vi.fn();
      const metrics = {importBlock: {lateCanonicalBlock: {inc}}} as unknown as Metrics;
      return {metrics, inc};
    }

    it("counts non-boundary late-imported canonical blocks by reason when synced", async () => {
      vi.spyOn(forkChoiceStub, "getAllAncestorAndNonAncestorBlocksDefaultStatus").mockReturnValue({
        ancestors: getCanonicalBlocksWithLateImports(),
        nonAncestors: [],
      });
      const {metrics, inc} = getMetricsWithIncSpy();

      await archiveBlocksAndDeleteOrphans(
        defaultConfig,
        dbStub,
        forkChoiceStub,
        lightclientServer,
        logger,
        {epoch: 5, root: fromHexString(ZERO_HASH_HEX), rootHex: ZERO_HASH_HEX},
        8,
        metrics,
        true // isNodeSynced
      );

      // one inc per late non-boundary block: slot 10 (late_receive), slot 8 (slow_import)
      expect(inc).toHaveBeenCalledTimes(2);
      expect(inc).toHaveBeenCalledWith({reason: LateCanonicalBlockReason.LateReceive});
      expect(inc).toHaveBeenCalledWith({reason: LateCanonicalBlockReason.SlowImport});
    });

    it("does not count late-imported blocks when not synced", async () => {
      vi.spyOn(forkChoiceStub, "getAllAncestorAndNonAncestorBlocksDefaultStatus").mockReturnValue({
        ancestors: getCanonicalBlocksWithLateImports(),
        nonAncestors: [],
      });
      const {metrics, inc} = getMetricsWithIncSpy();

      await archiveBlocksAndDeleteOrphans(
        defaultConfig,
        dbStub,
        forkChoiceStub,
        lightclientServer,
        logger,
        {epoch: 5, root: fromHexString(ZERO_HASH_HEX), rootHex: ZERO_HASH_HEX},
        8,
        metrics,
        false // isNodeSynced
      );

      expect(inc).not.toHaveBeenCalled();
    });
  });
});

/** Archive, then delete orphans as the archive store does once fork choice is pruned */
async function archiveBlocksAndDeleteOrphans(...args: Parameters<typeof archiveBlocks>): Promise<void> {
  const orphans = await archiveBlocks(...args);
  const [config, db, , , logger] = args;
  await deleteOrphanedBlocks(config, db, logger, orphans, {});
}
