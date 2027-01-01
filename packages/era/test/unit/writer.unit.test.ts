import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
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

  it("should write era 1 blocks after the genesis era", async () => {
    const writer = await EraWriter.create(config, join(tmpDir, "out.era"), 0);
    await writer.writeCompressedState(0, "00000000", Uint8Array.of(0));
    await writer.writeVersion();
    await writer.writeCompressedBlock(0, Uint8Array.of(1));
    await writer.writeCompressedState(SLOTS_PER_HISTORICAL_ROOT, "00000000", Uint8Array.of(1));

    assert.equal(basename(await writer.finish()), `${config.CONFIG_NAME}-00000-00000000.era`);
  });

  it("reads an era file whose index offsets were written with 6 bytes by earlier versions", async () => {
    const writer = await EraWriter.create(config, join(tmpDir, "out.era"), 1);
    await writer.writeCompressedBlock(2, Uint8Array.of(7));
    await writer.writeCompressedState(SLOTS_PER_HISTORICAL_ROOT, "00000000", Uint8Array.of(9));
    const eraPath = await writer.finish();

    // Rewrite every negative index offset the way earlier versions did, with its two high bytes zero
    const file = await readFile(eraPath);
    const reader = await EraReader.open(config, eraPath);
    const {stateIndex, blocksIndex} = reader.groups[0];
    await reader.close();
    assert.exists(blocksIndex);
    for (const index of [stateIndex, blocksIndex]) {
      for (let i = 0; i < index.offsets.length; i++) {
        if (index.offsets[i] < 0) {
          const pos = index.recordStart + 8 + 8 + 8 * i;
          file.fill(0, pos + 6, pos + 8);
        }
      }
    }
    await writeFile(eraPath, file);

    const legacyReader = await EraReader.open(config, eraPath);
    try {
      assert.deepEqual(await legacyReader.readCompressedState(), Uint8Array.of(9));
      assert.isNull(await legacyReader.readCompressedBlock(1));
      assert.deepEqual(await legacyReader.readCompressedBlock(2), Uint8Array.of(7));
    } finally {
      await legacyReader.close();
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
