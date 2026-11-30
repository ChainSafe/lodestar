import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, assert, beforeEach, describe, it} from "vitest";
import {config} from "@lodestar/config/default";
import {SLOTS_PER_HISTORICAL_ROOT} from "@lodestar/params";
import {E2STORE_HEADER_SIZE, EntryType, parseEntryHeader, readVersion} from "../../src/e2s.js";
import {EraReader, EraWriter, computeStartBlockSlotFromEraNumber, getEraGroupStart} from "../../src/era/index.js";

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
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "era-reader-"));
  });

  afterEach(async () => {
    await rm(dir, {recursive: true, force: true});
  });

  it("should read all groups when the first slot of an era is empty", async () => {
    const path = join(dir, "test.era");
    const writer = await EraWriter.create(config, path, 2);

    for (const era of [2, 3]) {
      await writer.writeVersion();
      // leave the first slot of era 3 empty
      const slot = computeStartBlockSlotFromEraNumber(era) + (era === 3 ? 1 : 0);
      await writer.writeCompressedBlock(slot, Uint8Array.of(era));
      await writer.writeCompressedState(era * SLOTS_PER_HISTORICAL_ROOT, "00000000", Uint8Array.of(era));
    }

    const reader = await EraReader.open(config, await writer.finish());
    try {
      assert.deepEqual(
        reader.groups.map((group) => group.stateIndex.startSlot).sort((a, b) => a - b),
        [2 * SLOTS_PER_HISTORICAL_ROOT, 3 * SLOTS_PER_HISTORICAL_ROOT]
      );
      for (const group of reader.groups) {
        await readVersion(reader.fh, getEraGroupStart(group));
      }
    } finally {
      await reader.close();
    }
  });
});
