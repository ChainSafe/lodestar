import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, join} from "node:path";
import {afterEach, assert, beforeEach, describe, it} from "vitest";
import {config} from "@lodestar/config/default";
import {SLOTS_PER_EPOCH, SLOTS_PER_HISTORICAL_ROOT} from "@lodestar/params";
import {capella, ssz} from "@lodestar/types";
import {EraReader, EraWriter} from "../../src/era/index.js";
import {getShortEraRoot} from "../../src/era/util.js";

describe("EraWriter (unit)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "lodestar-era-"));
  });

  afterEach(async () => {
    await rm(tmpDir, {recursive: true, force: true});
  });

  it("should write the genesis era", async () => {
    const writer = await EraWriter.create(config, join(tmpDir, "out.era"), 0);
    await writer.writeCompressedState(0, "00000000", Uint8Array.of(0));
    const reader = await EraReader.open(config, await writer.finish());

    try {
      assert.deepEqual(await reader.readCompressedState(), Uint8Array.of(0));
    } finally {
      await reader.close();
    }
  });

  it("should write slot index offsets as 8-byte little-endian two's complement", async () => {
    const writer = await EraWriter.create(config, join(tmpDir, "out.era"), 0);
    await writer.writeCompressedState(0, "00000000", Uint8Array.of(0));
    const eraPath = await writer.finish();
    const file = await readFile(eraPath);

    // Version (8) + CompressedBeaconState header+1 byte (9) + SlotIndex header (8) + payload (24)
    // Last 8 bytes are count; the 8 bytes before that are the sole state offset (-9).
    assert.equal(file.readBigInt64LE(file.length - 16), -9n);
    assert.deepEqual(
      [...file.subarray(file.length - 16, file.length - 8)],
      [0xf7, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]
    );
  });

  it("should write era 1 blocks after the genesis era", async () => {
    const writer = await EraWriter.create(config, join(tmpDir, "out.era"), 0);
    await writer.writeCompressedState(0, "00000000", Uint8Array.of(0));
    await writer.writeVersion();
    await writer.writeCompressedBlock(0, Uint8Array.of(1));
    await writer.writeCompressedState(SLOTS_PER_HISTORICAL_ROOT, "00000000", Uint8Array.of(1));

    assert.equal(basename(await writer.finish()), `${config.CONFIG_NAME}-00000-00000000.era`);
  });

  it("should sign-extend empty-slot offsets and round-trip era 1 blocks", async () => {
    const writer = await EraWriter.create(config, join(tmpDir, "out.era"), 1);
    await writer.writeCompressedBlock(2, Uint8Array.of(7));
    await writer.writeCompressedState(SLOTS_PER_HISTORICAL_ROOT, "00000000", Uint8Array.of(9));
    const eraPath = await writer.finish();
    const file = await readFile(eraPath);

    const stateCount = file.readBigInt64LE(file.length - 8);
    assert.equal(stateCount, 1n);
    const stateOffset = file.readBigInt64LE(file.length - 16);
    assert.ok(stateOffset < 0n);
    assert.equal(file.at(-10), 0xff);
    assert.equal(file.at(-9), 0xff);

    const reader = await EraReader.open(config, eraPath);
    try {
      assert.deepEqual(await reader.readCompressedState(), Uint8Array.of(9));
      assert.isNull(await reader.readCompressedBlock(0));
      assert.isNull(await reader.readCompressedBlock(1));
      assert.deepEqual(await reader.readCompressedBlock(2), Uint8Array.of(7));
      const blocksIndex = reader.groups[0].blocksIndex;
      assert.exists(blocksIndex);
      assert.equal(blocksIndex.offsets.length, SLOTS_PER_HISTORICAL_ROOT);
      assert.equal(blocksIndex.offsets[0], -blocksIndex.recordStart);
      assert.equal(blocksIndex.offsets[1], -blocksIndex.recordStart);
      assert.ok(blocksIndex.offsets[2] < 0);
      assert.notEqual(blocksIndex.offsets[2], -blocksIndex.recordStart);
    } finally {
      await reader.close();
    }
  });
});

describe("getShortEraRoot", () => {
  // The mainnet Capella fork starts at slot 6209536, where era 758 ends
  const capellaEra = (config.CAPELLA_FORK_EPOCH * SLOTS_PER_EPOCH) / SLOTS_PER_HISTORICAL_ROOT;

  function capellaState(eraNumber: number, summaryCount: number): capella.BeaconState {
    const state = ssz.capella.BeaconState.defaultValue();
    state.slot = eraNumber * SLOTS_PER_HISTORICAL_ROOT;
    state.historicalRoots = Array.from({length: capellaEra}, (_, i) => new Uint8Array(32).fill(i % 256));
    state.historicalSummaries = Array.from({length: summaryCount}, (_, i) => ({
      blockSummaryRoot: new Uint8Array(32).fill(1 + i),
      stateSummaryRoot: new Uint8Array(32).fill(2 + i),
    }));
    return state;
  }

  it("should name the era that ends at the Capella fork by its historical root", () => {
    const state = capellaState(capellaEra, 0);
    assert.equal(
      getShortEraRoot(state),
      Buffer.from(state.historicalRoots[capellaEra - 1])
        .subarray(0, 4)
        .toString("hex")
    );
  });

  it("should name the next era by its historical summary", () => {
    const state = capellaState(capellaEra + 1, 1);
    assert.equal(
      getShortEraRoot(state),
      Buffer.from(ssz.capella.HistoricalSummary.hashTreeRoot(state.historicalSummaries[0]))
        .subarray(0, 4)
        .toString("hex")
    );
  });
});
