import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {SerializedList} from "@chainsafe/ssz";
import {createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataColumnSidecar, SignedBeaconBlock, gloas, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {BlockInputColumns} from "../../../src/chain/blocks/blockInput/index.js";
import {BlockInputSource} from "../../../src/chain/blocks/blockInput/types.js";
import {ChainEvent, ChainEventEmitter} from "../../../src/chain/emitter.js";
import {EnvelopeReconstructionError, EnvelopeReconstructionErrorCode} from "../../../src/chain/errors/index.js";
import {SeenDataColumnSidecars} from "../../../src/chain/seenCache/seenDataColumnSidecars.js";
import {BeaconDb} from "../../../src/db/beacon.js";
import {encodeArchivedHeaderEnvelope} from "../../../src/db/repositories/index.js";
import {ExecutionPayloadBodyV2} from "../../../src/execution/engine/types.js";
import {IExecutionEngine} from "../../../src/execution/index.js";
import {
  DataColumnEngineResult,
  getDataColumnSidecarsFromExecution,
  isRebuildMiss,
  reconstructExecutionPayloadEnvelopes,
  reconstructExecutionPayloadEnvelopesByRange,
} from "../../../src/util/execution.js";
import {toSignedHeaderEnvelope} from "../../../src/util/headerEnvelope.js";
import {config as columnsConfig, generateBlockWithColumnSidecars} from "../../utils/blocksAndData.js";
import {startIsolatedTmpBeaconDb} from "../../utils/db.js";
import {generateSignedExecutionPayloadEnvelope, payloadBodiesOf} from "../../utils/typeGenerator.js";

describe("reconstructExecutionPayloadEnvelopesByRange", () => {
  const config = createChainForkConfig({GLOAS_FORK_EPOCH: 0});
  const logger = testLogger();
  let db: BeaconDb;
  let closeDb: () => Promise<void>;
  let getPayloadBodiesByHashV2: ReturnType<typeof vi.fn>;
  let executionEngine: IExecutionEngine;

  beforeEach(async () => {
    ({db, close: closeDb} = await startIsolatedTmpBeaconDb(config, "lodestar-envelope-reconstruct-"));
    getPayloadBodiesByHashV2 = vi.fn();
    executionEngine = {getPayloadBodiesByHashV2} as unknown as IExecutionEngine;
  });

  afterEach(() => closeDb());

  const bodyOf = payloadBodiesOf;

  // Seed the archive with the header form (the write seam does this at hot→cold migration).
  async function seed(slot: number): Promise<gloas.SignedExecutionPayloadEnvelope> {
    const full = generateSignedExecutionPayloadEnvelope(slot);
    await db.executionPayloadEnvelopeArchive.putBinary(
      slot,
      encodeArchivedHeaderEnvelope(toSignedHeaderEnvelope(full))
    );
    return full;
  }

  // Mock the EL to return each seeded envelope's real bodies (incl. BAL), keyed by blockHash.
  function elServes(fulls: gloas.SignedExecutionPayloadEnvelope[]): void {
    const byHash = new Map(fulls.map((f) => [toRootHex(f.message.payload.blockHash), bodyOf(f)]));
    getPayloadBodiesByHashV2.mockImplementation(async (hashes: string[]) => hashes.map((h) => byHash.get(h) ?? null));
  }

  // Collect the range as deserialized envelopes (the generator yields serialized bytes, as served on the wire),
  // plus the slot the stream stopped short at, if any. Any other error propagates.
  async function rangeWith(
    start: number,
    end: number
  ): Promise<{out: {slot: number; envelope: gloas.SignedExecutionPayloadEnvelope}[]; unservableSlot: number | null}> {
    const out = [];
    try {
      for await (const {slot, envelopeBytes} of reconstructExecutionPayloadEnvelopesByRange(
        config,
        db,
        executionEngine,
        logger,
        null,
        start,
        end
      )) {
        out.push({slot, envelope: ssz.gloas.SignedExecutionPayloadEnvelope.deserialize(envelopeBytes)});
      }
    } catch (e) {
      if (
        e instanceof EnvelopeReconstructionError &&
        e.type.code === EnvelopeReconstructionErrorCode.RANGE_UNSERVABLE
      ) {
        return {out, unservableSlot: e.type.slot};
      }
      throw e;
    }
    return {out, unservableSlot: null};
  }

  async function range(
    start: number,
    end: number
  ): Promise<{slot: number; envelope: gloas.SignedExecutionPayloadEnvelope}[]> {
    return (await rangeWith(start, end)).out;
  }

  const rejection = async (p: Promise<unknown>): Promise<EnvelopeReconstructionError | null> =>
    p.then(
      () => null,
      (e) => e as EnvelopeReconstructionError
    );

  it("reconstructs a range byte-identically to the originals", async () => {
    const fulls = [await seed(10), await seed(11), await seed(12)];
    elServes(fulls);

    const out = await range(10, 13);

    expect(out.map((o) => o.slot)).toEqual([10, 11, 12]);
    for (const {slot, envelope} of out) {
      const original = fulls.find((f) => f.message.payload.slotNumber === slot);
      if (original === undefined) throw Error(`no seeded envelope for slot ${slot}`);
      expect(ssz.gloas.SignedExecutionPayloadEnvelope.equals(envelope, original)).toBe(true);
    }
    // all three slots fit in one batch → a single EL round-trip with all three hashes
    expect(getPayloadBodiesByHashV2).toHaveBeenCalledTimes(1);
    expect(getPayloadBodiesByHashV2).toHaveBeenCalledWith(
      fulls.map((f) => toRootHex(f.message.payload.blockHash)),
      ForkName.gloas
    );
  });

  it("chunks EL fetches at MAX_BODIES_PER_REQUEST (32), not one per slot", async () => {
    const fulls = [];
    for (let slot = 0; slot < 33; slot++) fulls.push(await seed(slot));
    elServes(fulls);

    const out = await range(0, 33);

    expect(out.length).toBe(33);
    // 33 slots → 32 + 1, i.e. two EL round-trips, not 33
    expect(getPayloadBodiesByHashV2).toHaveBeenCalledTimes(2);
    expect(getPayloadBodiesByHashV2.mock.calls[0][0]).toHaveLength(32);
    expect(getPayloadBodiesByHashV2.mock.calls[1][0]).toHaveLength(1);
  });

  // Seed a full entry (--chain.dedupePayloads=false) in the same archive.
  async function seedFull(slot: number): Promise<gloas.SignedExecutionPayloadEnvelope> {
    const full = generateSignedExecutionPayloadEnvelope(slot);
    await db.executionPayloadEnvelopeArchive.putBinary(slot, ssz.gloas.SignedExecutionPayloadEnvelope.serialize(full));
    return full;
  }

  it("interleaves full entries (dedupePayloads=false) in slot order without hitting the EL for them", async () => {
    const fulls = [await seed(10), await seed(12)];
    const archivedFull = await seedFull(11);
    elServes(fulls);

    const out = await range(10, 13);

    expect(out.map((o) => o.slot)).toEqual([10, 11, 12]);
    expect(ssz.gloas.SignedExecutionPayloadEnvelope.equals(out[1].envelope, archivedFull)).toBe(true);
    // only the two header entries go to the EL
    expect(getPayloadBodiesByHashV2).toHaveBeenCalledTimes(1);
    expect(getPayloadBodiesByHashV2.mock.calls[0][0]).toHaveLength(2);
    expect(getPayloadBodiesByHashV2.mock.calls[0][0]).not.toContain(toRootHex(archivedFull.message.payload.blockHash));
  });

  it("serves a full-only range without calling the EL", async () => {
    await seedFull(10);
    const out = await range(10, 11);
    expect(out.map((o) => o.slot)).toEqual([10]);
    expect(getPayloadBodiesByHashV2).not.toHaveBeenCalled();
  });

  it("respects the [gte, lt) bounds", async () => {
    elServes([await seed(10), await seed(11), await seed(12)]);
    const out = await range(11, 12);
    expect(out.map((o) => o.slot)).toEqual([11]);
  });

  it("ends the stream at the first slot the EL cannot serve instead of leaving a hole", async () => {
    const fulls = [await seed(10), await seed(11), await seed(12)];
    elServes([fulls[0], fulls[2]]); // EL knows 10 and 12 but not 11
    const {out, unservableSlot} = await rangeWith(10, 13);
    // 12 is servable but a response [10, 12] would look like a hole to a peer that knows 11 is FULL
    expect(out.map((o) => o.slot)).toEqual([10]);
    expect(unservableSlot).toBe(11);
  });

  it("ends the stream on a pre-capella body shape (null withdrawals)", async () => {
    const full = await seed(10);
    getPayloadBodiesByHashV2.mockResolvedValue([{...bodyOf(full), withdrawals: null}]);
    const {out, unservableSlot} = await rangeWith(10, 11);
    expect(out).toEqual([]);
    expect(unservableSlot).toBe(10);
  });

  it.each<[string, Uint8Array | null]>([
    ["null", null],
    ["zero-length", new Uint8Array(0)],
  ])("ends the stream when the EL returns a %s block access list", async (_label, blockAccessList) => {
    const fulls = [await seed(10), await seed(11)];
    getPayloadBodiesByHashV2.mockResolvedValue([bodyOf(fulls[0]), {...bodyOf(fulls[1]), blockAccessList}]);
    const {out, unservableSlot} = await rangeWith(10, 12);
    expect(out.map((o) => o.slot)).toEqual([10]);
    expect(unservableSlot).toBe(11);
  });

  it("reports no unservable slot when the range is simply empty", async () => {
    const {out, unservableSlot} = await rangeWith(10, 12);
    expect(out).toEqual([]);
    expect(unservableSlot).toBeNull();
    expect(getPayloadBodiesByHashV2).not.toHaveBeenCalled();
  });

  it("wraps an EL transport error as ENGINE_UNAVAILABLE (transient)", async () => {
    await seed(10);
    getPayloadBodiesByHashV2.mockRejectedValue(new Error("ECONNREFUSED"));
    const err = await rejection(range(10, 11));
    expect(err).toBeInstanceOf(EnvelopeReconstructionError);
    expect(err?.type.code).toBe(EnvelopeReconstructionErrorCode.ENGINE_UNAVAILABLE);
  });

  it("yields the first batch before an EL failure on the second batch surfaces", async () => {
    const fulls = [];
    for (let slot = 0; slot < 33; slot++) fulls.push(await seed(slot));
    const byHash = new Map(fulls.map((f) => [toRootHex(f.message.payload.blockHash), bodyOf(f)]));
    // First round-trip (32 hashes) succeeds, second (1 hash) fails, the real-world partial-response shape
    getPayloadBodiesByHashV2
      .mockImplementationOnce(async (hashes: string[]) => hashes.map((h) => byHash.get(h) ?? null))
      .mockRejectedValueOnce(new Error("EL went away"));

    const yielded: number[] = [];
    let err: unknown = null;
    try {
      for await (const {slot} of reconstructExecutionPayloadEnvelopesByRange(
        config,
        db,
        executionEngine,
        logger,
        null,
        0,
        33
      )) {
        yielded.push(slot);
      }
    } catch (e) {
      err = e;
    }

    expect(yielded).toHaveLength(32);
    expect(err).toBeInstanceOf(EnvelopeReconstructionError);
    expect((err as EnvelopeReconstructionError).type.code).toBe(EnvelopeReconstructionErrorCode.ENGINE_UNAVAILABLE);
  });

  it.each<[string, Partial<ExecutionPayloadBodyV2>]>([
    ["transactions", {transactions: SerializedList.fromArray([Uint8Array.from([0xff])])}],
    ["withdrawals", {withdrawals: [{index: 99, validatorIndex: 99, address: new Uint8Array(20), amount: 1n}]}],
    ["blockAccessList", {blockAccessList: Uint8Array.from([0xff])}],
  ])("ends the range (no throw) when the EL returns %s that don't match the archived root", async (_f, override) => {
    const fulls = [await seed(10), await seed(11)];
    // 10 mismatches: a local inconsistency, but on the p2p path the peer just sees a short response
    getPayloadBodiesByHashV2.mockResolvedValue([{...bodyOf(fulls[0]), ...override}, bodyOf(fulls[1])]);
    const {out, unservableSlot} = await rangeWith(10, 12);
    expect(out).toEqual([]);
    expect(unservableSlot).toBe(10);
  });

  it("reports a mismatch as a miss carrying BODY_ROOT_MISMATCH on the batch getter path", async () => {
    const full = await seed(10);
    getPayloadBodiesByHashV2.mockResolvedValue([
      {...bodyOf(full), transactions: SerializedList.fromArray([Uint8Array.from([0xff])])},
    ]);
    const [result] = await reconstructExecutionPayloadEnvelopes(config, executionEngine, null, [
      toSignedHeaderEnvelope(full),
    ]);
    if (!isRebuildMiss(result) || result.reason !== "mismatch") throw Error("expected a mismatch miss");
    expect(result.slot).toBe(10);
    expect(result.error.type.code).toBe(EnvelopeReconstructionErrorCode.BODY_ROOT_MISMATCH);
  });

  it("reports an unavailable miss carrying BODY_UNAVAILABLE on the batch getter path when the EL cannot serve the bodies", async () => {
    const full = await seed(10);
    getPayloadBodiesByHashV2.mockResolvedValue([null]);
    const [result] = await reconstructExecutionPayloadEnvelopes(config, executionEngine, null, [
      toSignedHeaderEnvelope(full),
    ]);
    if (!isRebuildMiss(result) || result.reason !== "unavailable") throw Error("expected an unavailable miss");
    expect(result.slot).toBe(10);
    expect(result.error.type.code).toBe(EnvelopeReconstructionErrorCode.BODY_UNAVAILABLE);
  });

  it("requests the bodies of each fork separately and keeps the input order", async () => {
    const hezeConfig = createChainForkConfig({GLOAS_FORK_EPOCH: 0, HEZE_FORK_EPOCH: 1});
    const slots = [SLOTS_PER_EPOCH - 1, SLOTS_PER_EPOCH, SLOTS_PER_EPOCH - 2, SLOTS_PER_EPOCH + 1];
    const fulls = slots.map((slot) => generateSignedExecutionPayloadEnvelope(slot));
    const hashOf = (full: gloas.SignedExecutionPayloadEnvelope): string => toRootHex(full.message.payload.blockHash);
    elServes(fulls);

    const rebuilt = await reconstructExecutionPayloadEnvelopes(
      hezeConfig,
      executionEngine,
      null,
      fulls.map((full) => toSignedHeaderEnvelope(full))
    );

    expect(getPayloadBodiesByHashV2.mock.calls).toEqual([
      [[hashOf(fulls[0]), hashOf(fulls[2])], ForkName.gloas],
      [[hashOf(fulls[1]), hashOf(fulls[3])], ForkName.heze],
    ]);
    for (const [i, result] of rebuilt.entries()) {
      if (isRebuildMiss(result)) throw Error(`unexpected miss at slot ${slots[i]}`);
      expect(
        ssz.gloas.SignedExecutionPayloadEnvelope.equals(result as gloas.SignedExecutionPayloadEnvelope, fulls[i])
      ).toBe(true);
    }
  });
});

describe("getDataColumnSidecarsFromExecution", () => {
  const config = createChainForkConfig({
    ...defaultChainConfig,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
  });
  const cell = (blob: number, column: number): Uint8Array => new Uint8Array(2048).fill(blob * 100 + column);
  const proof = (blob: number, column: number): Uint8Array => new Uint8Array(48).fill(blob * 100 + column);

  function createBlockInput(): BlockInputColumns {
    const block = ssz.fulu.SignedBeaconBlock.defaultValue();
    block.message.slot = 1;
    block.message.body.blobKzgCommitments = [new Uint8Array(48), new Uint8Array(48).fill(1)];
    return BlockInputColumns.createFromBlock({
      block: block as SignedBeaconBlock<typeof ForkName.fulu>,
      blockRootHex: toRootHex(ssz.fulu.BeaconBlock.hashTreeRoot(block.message)),
      forkName: ForkName.fulu,
      daOutOfRange: false,
      seenTimestampSec: 0,
      source: BlockInputSource.gossip,
      sampledColumns: [70, 3],
      custodyColumns: [70, 3],
    });
  }

  function cellsOf(columns: number[], missing?: {blob: number; column: number}) {
    return [0, 1].map((blob) => ({
      cells: columns.map((column) => (missing?.blob === blob && missing.column === column ? null : cell(blob, column))),
      proofs: columns.map((column) =>
        missing?.blob === blob && missing.column === column ? null : proof(blob, column)
      ),
    }));
  }

  it("builds the missing sampled columns from getBlobsV4 cells", async () => {
    const getBlobs = vi.fn();
    const getBlobsV4 = vi.fn(async (_hashes: Uint8Array[], columns: number[]) => cellsOf(columns));
    const executionEngine = {getBlobs, getBlobsV4, supportsGetBlobsV4: () => true} as unknown as IExecutionEngine;
    const emitter = new ChainEventEmitter();
    const published: DataColumnSidecar[] = [];
    emitter.on(ChainEvent.publishDataColumns, (sidecars) => published.push(...sidecars));
    const input = createBlockInput();

    const result = await getDataColumnSidecarsFromExecution(
      config,
      executionEngine,
      emitter,
      new SeenDataColumnSidecars(),
      input,
      null
    );

    expect(result).toBe(DataColumnEngineResult.SuccessResolved);
    expect(getBlobs).not.toHaveBeenCalled();
    expect(getBlobsV4).toHaveBeenCalledWith(input.getVersionedHashes(), [3, 70]);
    expect(published.map((sidecar) => sidecar.index)).toEqual([3, 70]);
    expect(input.hasAllData()).toBe(true);
    for (const column of [3, 70]) {
      const sidecar = input.getColumn(column);
      expect(sidecar?.column).toEqual([cell(0, column), cell(1, column)]);
      expect(sidecar?.kzgProofs).toEqual([proof(0, column), proof(1, column)]);
    }
  });

  it("treats a missing cell as a miss", async () => {
    const getBlobsV4 = vi.fn(async (_hashes: Uint8Array[], columns: number[]) =>
      cellsOf(columns, {blob: 1, column: 70})
    );
    const executionEngine = {getBlobsV4, supportsGetBlobsV4: () => true} as unknown as IExecutionEngine;
    const input = createBlockInput();

    const result = await getDataColumnSidecarsFromExecution(
      config,
      executionEngine,
      new ChainEventEmitter(),
      new SeenDataColumnSidecars(),
      input,
      null
    );

    expect(result).toBe(DataColumnEngineResult.NullResponse);
    expect(input.hasColumn(3)).toBe(false);
  });

  it("records the columns of a fulu block for the repeat proposal check", async () => {
    const {block, blobs, columnSidecars, rootHex} = generateBlockWithColumnSidecars({
      forkName: ForkName.fulu,
      returnBlobs: true,
    });
    if (blobs === undefined) {
      throw Error("Missing generated blobs");
    }
    const sampledColumns = [0, 5];
    const input = BlockInputColumns.createFromBlock({
      forkName: ForkName.fulu,
      block,
      blockRootHex: rootHex,
      source: BlockInputSource.gossip,
      seenTimestampSec: 0,
      daOutOfRange: false,
      sampledColumns,
      custodyColumns: sampledColumns,
    });
    const blobsAndProofs = blobs.map((blob, rowIndex) => ({
      blob,
      proofs: columnSidecars.map((columnSidecar) => columnSidecar.kzgProofs[rowIndex]),
    }));
    const seenDataColumnSidecars = new SeenDataColumnSidecars();

    const result = await getDataColumnSidecarsFromExecution(
      columnsConfig,
      {getBlobs: async () => blobsAndProofs, supportsGetBlobsV4: () => false} as unknown as IExecutionEngine,
      new ChainEventEmitter(),
      seenDataColumnSidecars,
      input,
      null
    );

    expect(result).toBe(DataColumnEngineResult.SuccessResolved);
    const {slot, proposerIndex} = block.message;
    for (const columnIndex of sampledColumns) {
      expect(
        seenDataColumnSidecars.isRepeatProposal(slot, proposerIndex, columnIndex, toRootHex(Buffer.alloc(32, 0xab))),
        `column ${columnIndex}`
      ).toBe(true);
    }
  });

  it("does not publish a column of a fulu block if another block root was seen for its tuple", async () => {
    const {block, blobs, columnSidecars, rootHex} = generateBlockWithColumnSidecars({
      forkName: ForkName.fulu,
      returnBlobs: true,
    });
    if (blobs === undefined) {
      throw Error("Missing generated blobs");
    }
    const sampledColumns = [0, 5];
    const input = BlockInputColumns.createFromBlock({
      forkName: ForkName.fulu,
      block,
      blockRootHex: rootHex,
      source: BlockInputSource.gossip,
      seenTimestampSec: 0,
      daOutOfRange: false,
      sampledColumns,
      custodyColumns: sampledColumns,
    });
    const blobsAndProofs = blobs.map((blob, rowIndex) => ({
      blob,
      proofs: columnSidecars.map((columnSidecar) => columnSidecar.kzgProofs[rowIndex]),
    }));
    const {slot, proposerIndex} = block.message;
    const seenDataColumnSidecars = new SeenDataColumnSidecars();
    seenDataColumnSidecars.add(slot, proposerIndex, 5, toRootHex(Buffer.alloc(32, 0xab)));
    const emitter = new ChainEventEmitter();
    const publishedColumns: number[] = [];
    emitter.on(ChainEvent.publishDataColumns, (sidecars) => {
      publishedColumns.push(...sidecars.map((sidecar) => sidecar.index));
    });

    const result = await getDataColumnSidecarsFromExecution(
      columnsConfig,
      {getBlobs: async () => blobsAndProofs, supportsGetBlobsV4: () => false} as unknown as IExecutionEngine,
      emitter,
      seenDataColumnSidecars,
      input,
      null
    );

    expect(result).toBe(DataColumnEngineResult.SuccessResolved);
    expect(publishedColumns).toEqual([0]);
    expect(input.hasColumn(5)).toBe(true);
  });

  it("does not publish or record the columns of a third block root of the same slot and proposer", async () => {
    const {block, blobs, columnSidecars, rootHex} = generateBlockWithColumnSidecars({
      forkName: ForkName.fulu,
      returnBlobs: true,
    });
    if (blobs === undefined) {
      throw Error("Missing generated blobs");
    }
    const sampledColumns = [0, 5];
    const input = BlockInputColumns.createFromBlock({
      forkName: ForkName.fulu,
      block,
      blockRootHex: rootHex,
      source: BlockInputSource.gossip,
      seenTimestampSec: 0,
      daOutOfRange: false,
      sampledColumns,
      custodyColumns: sampledColumns,
    });
    const blobsAndProofs = blobs.map((blob, rowIndex) => ({
      blob,
      proofs: columnSidecars.map((columnSidecar) => columnSidecar.kzgProofs[rowIndex]),
    }));
    const {slot, proposerIndex} = block.message;
    const seenDataColumnSidecars = new SeenDataColumnSidecars();
    seenDataColumnSidecars.add(slot, proposerIndex, 1, toRootHex(Buffer.alloc(32, 0xab)));
    seenDataColumnSidecars.add(slot, proposerIndex, 2, toRootHex(Buffer.alloc(32, 0xcd)));
    const emitter = new ChainEventEmitter();
    const publishedColumns: number[] = [];
    emitter.on(ChainEvent.publishDataColumns, (sidecars) => {
      publishedColumns.push(...sidecars.map((sidecar) => sidecar.index));
    });

    const result = await getDataColumnSidecarsFromExecution(
      columnsConfig,
      {getBlobs: async () => blobsAndProofs, supportsGetBlobsV4: () => false} as unknown as IExecutionEngine,
      emitter,
      seenDataColumnSidecars,
      input,
      null
    );

    expect(result).toBe(DataColumnEngineResult.SuccessResolved);
    expect(publishedColumns).toEqual([]);
    for (const columnIndex of sampledColumns) {
      expect(input.hasColumn(columnIndex), `column ${columnIndex} in block input`).toBe(true);
      expect(seenDataColumnSidecars.isKnown(slot, proposerIndex, columnIndex, rootHex), `column ${columnIndex}`).toBe(
        false
      );
    }
  });
});
