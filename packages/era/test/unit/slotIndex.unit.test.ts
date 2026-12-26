import {mkdtemp, open, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, assert, beforeEach, describe, expect, it} from "vitest";
import {
  E2STORE_HEADER_SIZE,
  EntryType,
  type SlotIndex,
  readSlotIndex,
  serializeSlotIndex,
  writeEntry,
} from "../../src/e2s.js";
import {readInt64, writeInt64} from "../../src/util.js";

function i64Bytes(v: bigint): number[] {
  const buf = Buffer.alloc(8);
  buf.writeBigInt64LE(v, 0);
  return [...buf];
}

function nimbusSlotIndexPayload(startSlot: number, offsets: number[]): Buffer {
  const count = offsets.length;
  const payload = Buffer.alloc(count * 8 + 16);
  payload.writeBigInt64LE(BigInt(startSlot), 0);
  for (let i = 0; i < count; i++) {
    payload.writeBigInt64LE(BigInt(offsets[i]), 8 + i * 8);
  }
  payload.writeBigInt64LE(BigInt(count), 8 + count * 8);
  return payload;
}

describe("writeInt64 / readInt64", () => {
  it.each([
    {name: "zero", value: 0},
    {name: "-1", value: -1},
    {name: "-9", value: -9},
    {name: "1", value: 1},
    {name: "positive offset", value: 100},
    {name: "MAX_SAFE_INTEGER", value: Number.MAX_SAFE_INTEGER},
    {name: "MIN_SAFE_INTEGER", value: Number.MIN_SAFE_INTEGER},
  ])("should round-trip $name as 8-byte little-endian two's complement", ({value}) => {
    const target = new Uint8Array(8);
    writeInt64(target, 0, value);
    assert.deepEqual([...target], i64Bytes(BigInt(value)));
    assert.equal(readInt64(target, 0), value);
    assert.equal(Buffer.from(target).readBigInt64LE(0), BigInt(value));
  });

  it("should sign-extend negative values into the upper two bytes", () => {
    const target = new Uint8Array(8);
    writeInt64(target, 0, -9);
    assert.equal(target[6], 0xff);
    assert.equal(target[7], 0xff);
    writeInt64(target, 0, -1);
    assert.deepEqual([...target], [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  });

  it("should reject non-integers and values outside the safe integer range", () => {
    const target = new Uint8Array(8);
    expect(() => writeInt64(target, 0, 1.5)).toThrow(/safe integer/);
    expect(() => writeInt64(target, 0, Number.NaN)).toThrow(/safe integer/);
    expect(() => writeInt64(target, 0, Number.POSITIVE_INFINITY)).toThrow(/safe integer/);

    const tooLarge = Buffer.alloc(8);
    tooLarge.writeBigInt64LE(1n << 60n, 0);
    expect(() => readInt64(tooLarge, 0)).toThrow(/safe integer range/);
  });
});

describe("SlotIndex 8-byte signed offsets", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "lodestar-era-"));
  });

  afterEach(async () => {
    await rm(tmpDir, {recursive: true, force: true});
  });

  it("should serialize negative offsets as full 8-byte little-endian two's complement", () => {
    const payload = serializeSlotIndex({
      type: EntryType.SlotIndex,
      startSlot: 0,
      offsets: [-9],
      recordStart: 17,
    });
    const buf = Buffer.from(payload);

    assert.equal(buf.readBigInt64LE(0), 0n);
    assert.equal(buf.readBigInt64LE(8), -9n);
    assert.equal(buf.readBigInt64LE(16), 1n);
    assert.deepEqual([...payload.subarray(8, 16)], [0xf7, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  });

  it("should serialize positive, zero, and negative offsets", () => {
    const offsets = [100, 0, -24, -1];
    const payload = serializeSlotIndex({
      type: EntryType.SlotIndex,
      startSlot: 8192,
      offsets,
      recordStart: 0,
    });
    const buf = Buffer.from(payload);

    assert.equal(buf.readBigInt64LE(0), 8192n);
    for (const [i, offset] of offsets.entries()) {
      assert.equal(buf.readBigInt64LE(8 + i * 8), BigInt(offset), `offset[${i}]`);
    }
    assert.equal(buf.readBigInt64LE(8 + offsets.length * 8), BigInt(offsets.length));
  });

  it("should read 8-byte negative offsets written with writeBigInt64LE (Nimbus/Grandine)", async () => {
    const offsets = [-9, -1, Number.MIN_SAFE_INTEGER];
    const payload = nimbusSlotIndexPayload(0, offsets);
    const path = join(tmpDir, "nimbus.e2s");
    const fh = await open(path, "w+");
    try {
      await writeEntry(fh, 0, EntryType.SlotIndex, payload);
      const index = await readSlotIndex(fh, E2STORE_HEADER_SIZE + payload.length);
      assert.equal(index.startSlot, 0);
      assert.deepEqual(index.offsets, offsets);
      assert.equal(index.recordStart, 0);
    } finally {
      await fh.close();
    }
  });

  it("should round-trip a multi-slot index including missing slots", async () => {
    const slotIndex: SlotIndex = {
      type: EntryType.SlotIndex,
      startSlot: 8192,
      offsets: [-100, 0, -24, 0, 50],
      recordStart: 0,
    };
    const payload = serializeSlotIndex(slotIndex);
    const path = join(tmpDir, "roundtrip.e2s");
    const fh = await open(path, "w+");
    try {
      await writeEntry(fh, 0, EntryType.SlotIndex, payload);
      const decoded = await readSlotIndex(fh, E2STORE_HEADER_SIZE + payload.length);
      assert.equal(decoded.startSlot, slotIndex.startSlot);
      assert.deepEqual(decoded.offsets, slotIndex.offsets);
    } finally {
      await fh.close();
    }
  });
});
