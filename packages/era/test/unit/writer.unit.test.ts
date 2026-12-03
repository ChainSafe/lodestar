import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, join} from "node:path";
import {afterEach, assert, beforeEach, describe, it} from "vitest";
import {config} from "@lodestar/config/default";
import {SLOTS_PER_HISTORICAL_ROOT} from "@lodestar/params";
import {EraReader, EraWriter} from "../../src/era/index.js";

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
});
