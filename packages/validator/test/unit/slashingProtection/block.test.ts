import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {LevelDbController} from "@lodestar/db/controller/level";
import {ssz} from "@lodestar/types";
import {defer, sleep, toHex} from "@lodestar/utils";
import {BlockBySlotRepository} from "../../../src/slashingProtection/block/index.js";
import {InvalidBlockErrorCode, SlashingProtection} from "../../../src/slashingProtection/index.js";
import {testLogger} from "../../utils/logger.js";

describe("SlashingProtection overlapping block proposal checks", () => {
  const pubkey = ssz.BLSPubkey.defaultValue();
  const block = {slot: 32, signingRoot: Buffer.alloc(32, 1)};
  const conflict = {slot: 32, signingRoot: Buffer.alloc(32, 2)};
  let dbLocation: string;
  let db: LevelDbController;
  let slashingProtection: SlashingProtection;
  let blocks: BlockBySlotRepository;

  beforeEach(async () => {
    dbLocation = fs.mkdtempSync(path.join(os.tmpdir(), "lodestar-block-slashing-protection-"));
    db = await LevelDbController.create({name: dbLocation}, {logger: testLogger()});
    slashingProtection = new SlashingProtection(db);
    blocks = new BlockBySlotRepository(db);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close();
    fs.rmSync(dbLocation, {recursive: true, force: true});
  });

  function importBlocks(slots: number[]): Promise<void> {
    const genesisValidatorsRoot = ssz.Root.defaultValue();
    return slashingProtection.importInterchange(
      {
        metadata: {interchange_format_version: "5", genesis_validators_root: toHex(genesisValidatorsRoot)},
        data: [
          {
            pubkey: toHex(pubkey),
            signed_blocks: slots.map((slot) => ({slot: String(slot), signing_root: toHex(block.signingRoot)})),
            signed_attestations: [],
          },
        ],
      },
      genesisValidatorsRoot
    );
  }

  function propose(slot: number): Promise<void> {
    return slashingProtection.checkAndInsertBlockProposal(pubkey, {...block, slot});
  }

  async function rejectsBelowLowerBound(slot: number, minSlot: number): Promise<void> {
    await expect(propose(slot)).rejects.toMatchObject({
      type: {code: InvalidBlockErrorCode.SLOT_LESS_THAN_LOWER_BOUND, minSlot},
    });
  }

  it("does not lower the lower bound when importing older blocks", async () => {
    await importBlocks([1_000]);
    await importBlocks([500]);

    await rejectsBelowLowerBound(600, 1_000);
    await expect(propose(1_001)).resolves.toBeUndefined();
  });

  it("does not lower the lower bound of recorded blocks when importing older blocks", async () => {
    await propose(100);
    await importBlocks([50]);

    await rejectsBelowLowerBound(75, 100);
    await expect(propose(101)).resolves.toBeUndefined();
  });

  it("raises the lower bound when importing newer blocks", async () => {
    await propose(100);
    await importBlocks([1_000]);

    await rejectsBelowLowerBound(600, 1_000);
    await expect(propose(1_001)).resolves.toBeUndefined();
  });

  it("rejects conflicting proposals when checks for the same public key bytes overlap", async () => {
    const results = await Promise.allSettled([
      slashingProtection.checkAndInsertBlockProposal(pubkey, block),
      slashingProtection.checkAndInsertBlockProposal(Uint8Array.from(pubkey), conflict),
    ]);

    expect(results).toMatchObject([
      {status: "fulfilled"},
      {status: "rejected", reason: {type: {code: InvalidBlockErrorCode.DOUBLE_BLOCK_PROPOSAL}}},
    ]);
    expect(await blocks.getAll(pubkey)).toEqual([block]);
  });

  it("accepts overlapping checks for the same block", async () => {
    await Promise.all([
      slashingProtection.checkAndInsertBlockProposal(pubkey, block),
      slashingProtection.checkAndInsertBlockProposal(pubkey, block),
    ]);

    expect(await blocks.getAll(pubkey)).toEqual([block]);
  });

  it("enforces the lower bound when checks for different slots overlap", async () => {
    const earlierBlock = {...block, slot: 31};
    const results = await Promise.allSettled([
      slashingProtection.checkAndInsertBlockProposal(pubkey, block),
      slashingProtection.checkAndInsertBlockProposal(pubkey, earlierBlock),
    ]);

    expect(results).toMatchObject([
      {status: "fulfilled"},
      {status: "rejected", reason: {type: {code: InvalidBlockErrorCode.SLOT_LESS_THAN_LOWER_BOUND}}},
    ]);
    expect(await blocks.getAll(pubkey)).toEqual([block]);
  });

  it("continues queued checks after a conflicting proposal is rejected", async () => {
    await slashingProtection.checkAndInsertBlockProposal(pubkey, block);
    const nextBlock = {...block, slot: 33};
    const results = await Promise.allSettled([
      slashingProtection.checkAndInsertBlockProposal(pubkey, conflict),
      slashingProtection.checkAndInsertBlockProposal(pubkey, nextBlock),
    ]);

    expect(results).toMatchObject([
      {status: "rejected", reason: {type: {code: InvalidBlockErrorCode.DOUBLE_BLOCK_PROPOSAL}}},
      {status: "fulfilled"},
    ]);
    expect(await blocks.getAll(pubkey)).toEqual([block, nextBlock]);
  });

  it("continues queued checks after a database write fails", async () => {
    const writeError = new Error("database write failed");
    vi.spyOn(db, "batchPut").mockRejectedValueOnce(writeError);
    const results = await Promise.allSettled([
      slashingProtection.checkAndInsertBlockProposal(pubkey, block),
      slashingProtection.checkAndInsertBlockProposal(pubkey, conflict),
    ]);

    expect(results).toEqual([
      {status: "rejected", reason: writeError},
      {status: "fulfilled", value: undefined},
    ]);
    expect(await blocks.getAll(pubkey)).toEqual([conflict]);
  });

  it("does not lose an imported block when an import overlaps a check for the same slot", async () => {
    const started = defer<void>();
    const release = defer<void>();
    const batchPut = db.batchPut.bind(db);
    vi.spyOn(db, "batchPut").mockImplementationOnce(async (...args) => {
      started.resolve();
      await release.promise;
      await batchPut(...args);
    });
    const pending = slashingProtection.checkAndInsertBlockProposal(pubkey, block);
    await started.promise;

    const genesisValidatorsRoot = ssz.Root.defaultValue();
    const imported = slashingProtection.importInterchange(
      {
        metadata: {interchange_format_version: "5", genesis_validators_root: toHex(genesisValidatorsRoot)},
        data: [
          {
            pubkey: toHex(pubkey),
            signed_blocks: [{slot: String(conflict.slot), signing_root: toHex(conflict.signingRoot)}],
            signed_attestations: [],
          },
        ],
      },
      genesisValidatorsRoot
    );
    // An import that does not wait for the pending check writes its block before the check does
    await Promise.race([imported, sleep(10)]);
    release.resolve();
    await Promise.all([pending, imported]);

    expect(await blocks.getAll(pubkey)).toEqual([{slot: block.slot, signingRoot: Buffer.alloc(32)}]);
    await expect(slashingProtection.checkAndInsertBlockProposal(pubkey, conflict)).rejects.toMatchObject({
      type: {code: InvalidBlockErrorCode.DOUBLE_BLOCK_PROPOSAL},
    });
  });

  it("defers checks until a running import has recorded every key", async () => {
    const started = defer<void>();
    const release = defer<void>();
    const batchPut = db.batchPut.bind(db);
    vi.spyOn(db, "batchPut").mockImplementationOnce(async (...args) => {
      started.resolve();
      await release.promise;
      await batchPut(...args);
    });

    const genesisValidatorsRoot = ssz.Root.defaultValue();
    const imported = slashingProtection.importInterchange(
      {
        metadata: {interchange_format_version: "5", genesis_validators_root: toHex(genesisValidatorsRoot)},
        data: [
          {
            pubkey: toHex(Buffer.alloc(48, 1)),
            signed_blocks: [{slot: "1", signing_root: toHex(Buffer.alloc(32, 1))}],
            signed_attestations: [],
          },
          {
            pubkey: toHex(pubkey),
            signed_blocks: [{slot: String(conflict.slot), signing_root: toHex(conflict.signingRoot)}],
            signed_attestations: [],
          },
        ],
      },
      genesisValidatorsRoot
    );
    await started.promise;

    // A check that does not wait for the import is approved before the conflicting block is recorded
    const pending = slashingProtection.checkAndInsertBlockProposal(pubkey, block);
    await Promise.race([pending, sleep(10)]);
    release.resolve();
    await imported;

    await expect(pending).rejects.toMatchObject({type: {code: InvalidBlockErrorCode.DOUBLE_BLOCK_PROPOSAL}});
    expect(await blocks.getAll(pubkey)).toEqual([conflict]);
  });

  it("does not block other validators while a write is pending", async () => {
    const started = defer<void>();
    const release = defer<void>();
    const batchPut = db.batchPut.bind(db);
    vi.spyOn(db, "batchPut").mockImplementationOnce(async (...args) => {
      started.resolve();
      await release.promise;
      await batchPut(...args);
    });
    const pending = slashingProtection.checkAndInsertBlockProposal(pubkey, block);

    try {
      await started.promise;
      const otherPubkey = Buffer.alloc(48, 1);
      await slashingProtection.checkAndInsertBlockProposal(otherPubkey, conflict);
      expect(await blocks.getAll(otherPubkey)).toEqual([conflict]);
    } finally {
      release.resolve();
      await pending;
    }
  });
});
