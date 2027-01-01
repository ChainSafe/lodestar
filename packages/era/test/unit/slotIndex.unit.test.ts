import {mkdtemp, open, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {E2STORE_HEADER_SIZE, EntryType, readSlotIndex, serializeSlotIndex, writeEntry} from "../../src/e2s.js";
import {E2StoreErrorCode} from "../../src/errors.js";
import {readInt64, writeInt64} from "../../src/util.js";

describe("readInt64 / writeInt64", () => {
  it.each([0, 1, -1, -9, 100, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER])("round-trips %d", (value) => {
    const bytes = new Uint8Array(8);
    writeInt64(bytes, 0, value);
    expect(Buffer.from(bytes).readBigInt64LE(0)).toBe(BigInt(value));
    expect(readInt64(bytes, 0)).toBe(value);
  });

  it("rejects a value that is not a safe integer", () => {
    for (const value of [1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => writeInt64(new Uint8Array(8), 0, value), `value ${value}`).toThrow(
        expect.objectContaining({type: expect.objectContaining({code: E2StoreErrorCode.INT64_OUT_OF_RANGE})})
      );
    }
    const bytes = Buffer.alloc(8);
    bytes.writeBigInt64LE(1n << 60n, 0);
    expect(() => readInt64(bytes, 0)).toThrow(
      expect.objectContaining({type: expect.objectContaining({code: E2StoreErrorCode.INT64_OUT_OF_RANGE})})
    );
  });
});

describe("SlotIndex offsets", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "lodestar-era-"));
  });

  afterEach(async () => {
    await rm(tmpDir, {recursive: true, force: true});
  });

  async function readIndexPayload(payload: Uint8Array): Promise<number[]> {
    const fh = await open(join(tmpDir, "index.e2s"), "w+");
    try {
      await writeEntry(fh, 0, EntryType.SlotIndex, payload);
      return (await readSlotIndex(fh, E2STORE_HEADER_SIZE + payload.length)).offsets;
    } finally {
      await fh.close();
    }
  }

  it("writes a negative offset with all 8 bytes", () => {
    const payload = serializeSlotIndex({type: EntryType.SlotIndex, startSlot: 0, offsets: [-9], recordStart: 17});
    expect([...payload.subarray(8, 16)]).toEqual([0xf7, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  });

  it("reads offsets written with 8 bytes", async () => {
    const offsets = [-100, 0, -24, -1];
    const payload = serializeSlotIndex({type: EntryType.SlotIndex, startSlot: 8192, offsets, recordStart: 0});
    expect(await readIndexPayload(payload)).toEqual(offsets);
  });

  it("reads negative offsets written with 6 bytes by earlier versions", async () => {
    const offsets = [-100, 0, -24, -1];
    const payload = serializeSlotIndex({type: EntryType.SlotIndex, startSlot: 8192, offsets, recordStart: 0});
    for (let i = 0; i < offsets.length; i++) {
      // The earlier writer left the two high bytes of each offset zero
      payload.fill(0, 8 + 8 * i + 6, 8 + 8 * i + 8);
    }
    expect(await readIndexPayload(payload)).toEqual(offsets);
  });
});
