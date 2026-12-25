import {mkdtemp, open, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, assert, beforeEach, describe, expect, it} from "vitest";
import {config} from "@lodestar/config/default";
import {SLOTS_PER_HISTORICAL_ROOT} from "@lodestar/params";
import {E2STORE_HEADER_SIZE, EntryType, parseEntryHeader, readVersion} from "../../src/e2s.js";
import {
  EraReader,
  EraWriter,
  computeStartBlockSlotFromEraNumber,
  getEraGroupStart,
  readEraIndexes,
} from "../../src/era/index.js";

function header(type: EntryType, dataLen: number): Uint8Array {
  const h = new Uint8Array(8);
  h[0] = type;
  h[1] = type >> 8;
  // 4-byte LE length
  h[2] = dataLen & 0xff;
  h[3] = (dataLen >> 8) & 0xff;
  h[4] = (dataLen >> 16) & 0xff;
  h[5] = (dataLen >> 24) & 0xff;
  // reserved = 0x0000
  // h[6] = 0x00;
  // h[7] = 0x00;
  return h;
}

describe("e2Store utilities (unit)", () => {
  it("should read the type and data correctly", () => {
    const payload = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
    const ver = header(EntryType.Version, 0);
    const bytes = new Uint8Array([...ver, ...header(EntryType.Empty, payload.length), ...payload]);

    // Read the second entry (Empty with payload)
    const entry = parseEntryHeader(bytes.slice(E2STORE_HEADER_SIZE));
    assert.equal(entry.type, EntryType.Empty);
    assert.deepEqual(entry.length, payload.length);
  });

  it("should iterate and read multiple entries ", () => {
    const firstPayload = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
    const ver = header(EntryType.Version, 0);
    const first = new Uint8Array([...header(EntryType.Empty, firstPayload.length), ...firstPayload]);
    const second = header(EntryType.Empty, 0);
    const bytes = new Uint8Array([...ver, ...first, ...second]);

    const entries: Array<ReturnType<typeof parseEntryHeader>> = [];
    let p = 0;
    while (p + E2STORE_HEADER_SIZE <= bytes.length) {
      const e = parseEntryHeader(bytes.slice(p));
      entries.push(e);
      p += E2STORE_HEADER_SIZE + e.length;
    }

    assert.equal(entries.length, 3);
    assert.equal(entries[0].type, EntryType.Version);
    assert.equal(entries[0].length, 0);
    assert.equal(entries[1].type, EntryType.Empty);
    assert.equal(entries[2].type, EntryType.Empty);
  });
});

describe("EraReader (unit)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "lodestar-era-"));
  });

  afterEach(async () => {
    await rm(tmpDir, {recursive: true, force: true});
  });

  it.each(["file start", "literal zero"])("should read groups with empty slots encoded as %s", async (encoding) => {
    const firstEra = 2;
    const groups = [
      {era: firstEra, blockOffset: 0},
      {era: firstEra + 1, blockOffset: null},
      {era: firstEra + 2, blockOffset: 1},
    ];

    const writer = await EraWriter.create(config, join(tmpDir, "out.era"), firstEra);
    for (const {era, blockOffset} of groups) {
      await writer.writeVersion();
      if (blockOffset !== null) {
        await writer.writeCompressedBlock(computeStartBlockSlotFromEraNumber(era) + blockOffset, Uint8Array.of(era));
      }
      await writer.writeCompressedState(era * SLOTS_PER_HISTORICAL_ROOT, "00000000", Uint8Array.of(era));
    }
    const eraPath = await writer.finish();
    if (encoding === "literal zero") {
      const fh = await open(eraPath, "r+");
      try {
        const {blocksIndex} = await readEraIndexes(fh, (await fh.stat()).size);
        assert.exists(blocksIndex);
        const firstOffsetPosition = blocksIndex.recordStart + E2STORE_HEADER_SIZE + 8;
        await fh.write(new Uint8Array(8), 0, 8, firstOffsetPosition);
      } finally {
        await fh.close();
      }
    }

    const reader = await EraReader.open(config, eraPath);

    try {
      for (const {era, blockOffset} of groups) {
        assert.deepEqual(await reader.readCompressedState(era), Uint8Array.of(era), `wrong state for era ${era}`);
        assert.deepEqual(
          await reader.readCompressedBlock(computeStartBlockSlotFromEraNumber(era) + (blockOffset ?? 0)),
          blockOffset === null ? null : Uint8Array.of(era),
          `wrong block for era ${era}`
        );
        await readVersion(reader.fh, getEraGroupStart(reader.groups[era - firstEra]));
      }
      assert.isNull(await reader.readCompressedBlock(computeStartBlockSlotFromEraNumber(firstEra + 2)));
      assert.deepEqual(await reader.readCompressedState(), Uint8Array.of(firstEra));
      await expect(reader.readCompressedState(firstEra - 1)).rejects.toThrow();
    } finally {
      await reader.close();
    }
  });
});
