import {describe, expect, it} from "vitest";
import {
  bytesToInt,
  formatBytes,
  fromHex,
  fromHexInto,
  intToBytes,
  isRootHex,
  toHex,
  toPubkeyHex,
  toRootHex,
} from "../../src/index.js";

describe("intToBytes", () => {
  const zeroedArray = (length: number): number[] => Array.from({length}, () => 0);
  const testCases: {input: [bigint | number, number]; output: Buffer}[] = [
    {input: [255, 1], output: Buffer.from([255])},
    {input: [1, 4], output: Buffer.from([1, 0, 0, 0])},
    {input: [BigInt(255), 1], output: Buffer.from([255])},
    {input: [65535, 2], output: Buffer.from([255, 255])},
    {input: [BigInt(65535), 2], output: Buffer.from([255, 255])},
    {input: [16777215, 3], output: Buffer.from([255, 255, 255])},
    {input: [BigInt(16777215), 3], output: Buffer.from([255, 255, 255])},
    {input: [4294967295, 4], output: Buffer.from([255, 255, 255, 255])},
    {input: [BigInt(4294967295), 4], output: Buffer.from([255, 255, 255, 255])},
    {input: [65535, 8], output: Buffer.from([255, 255, ...zeroedArray(8 - 2)])},
    {input: [BigInt(65535), 8], output: Buffer.from([255, 255, ...zeroedArray(8 - 2)])},
    {input: [65535, 32], output: Buffer.from([255, 255, ...zeroedArray(32 - 2)])},
    {input: [BigInt(65535), 32], output: Buffer.from([255, 255, ...zeroedArray(32 - 2)])},
    {input: [65535, 48], output: Buffer.from([255, 255, ...zeroedArray(48 - 2)])},
    {input: [BigInt(65535), 48], output: Buffer.from([255, 255, ...zeroedArray(48 - 2)])},
    {input: [65535, 96], output: Buffer.from([255, 255, ...zeroedArray(96 - 2)])},
    {input: [BigInt(65535), 96], output: Buffer.from([255, 255, ...zeroedArray(96 - 2)])},
  ];
  for (const {input, output} of testCases) {
    const type = typeof input;
    const length = input[1];
    it(`should correctly serialize ${type} to bytes length ${length}`, () => {
      expect(toHex(intToBytes(input[0], input[1]))).toEqual(toHex(output));
    });
  }
});

describe("bytesToInt", () => {
  const testCases: {input: Buffer; output: number}[] = [
    {input: Buffer.from([3]), output: 3},
    {input: Buffer.from([20, 0]), output: 20},
    {input: Buffer.from([3, 20]), output: 5123},
    {input: Buffer.from([255, 255]), output: 65535},
    {input: Buffer.from([255, 255, 255]), output: 16777215},
    {input: Buffer.from([255, 255, 255, 255]), output: 4294967295},
  ];
  for (const {input, output} of testCases) {
    it(`should produce ${output}`, () => {
      expect(bytesToInt(input)).toBe(output);
    });
  }
});

describe("toHex", () => {
  const testCases: {input: Uint8Array; output: string}[] = [
    {input: Buffer.from("Hello, World!", "utf-8"), output: "0x48656c6c6f2c20576f726c6421"},
    {input: new Uint8Array([72, 101, 108, 108, 111]), output: "0x48656c6c6f"},
    {input: Buffer.from([72, 101, 108, 108, 111]), output: "0x48656c6c6f"},
    {input: Buffer.from([]), output: "0x"},
  ];
  for (const {input, output} of testCases) {
    it(`should convert Uint8Array to hex string ${output}`, () => {
      expect(toHex(input)).toBe(output);
    });
  }

  it("should convert a blob-sized Uint8Array", () => {
    const size = 131072;
    expect(toHex(new Uint8Array(size).fill(0xab))).toBe("0x" + "ab".repeat(size));
  });
});

describe("toRootHex", () => {
  const testCases: {input: Uint8Array; output: string}[] = [
    {
      input: new Uint8Array(Array.from({length: 32}, (_, i) => i)),
      output: "0x000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
    },
    {
      input: new Uint8Array(Array.from({length: 32}, () => 0)),
      output: "0x0000000000000000000000000000000000000000000000000000000000000000",
    },
  ];

  for (const {input, output} of testCases) {
    it(`should convert root to hex string ${output}`, () => {
      expect(toRootHex(input)).toBe(output);
    });
  }
});

describe("isRootHex", () => {
  it.each([
    ["lowercase", `0x${"00".repeat(32)}`],
    ["uppercase", `0x${"AB".repeat(32)}`],
    ["mixed case", `0x${"0123456789abcdef".repeat(2)}${"0123456789ABCDEF".repeat(2)}`],
  ])("should accept valid root hex (%s)", (_label, input) => {
    expect(isRootHex(input)).toBe(true);
  });

  it.each([
    ["empty", ""],
    ["prefix only", "0x"],
    ["too short", `0x${"ab".repeat(31)}`],
    ["too long", `0x${"ab".repeat(33)}`],
    ["missing 0x prefix", "ab".repeat(32)],
    ["uppercase 0X prefix", `0X${"ab".repeat(32)}`],
    ["non-hex characters", `0x${"zz".repeat(32)}`],
  ])("should reject invalid root hex (%s)", (_label, input) => {
    expect(isRootHex(input)).toBe(false);
  });
});

describe("toPubkeyHex", () => {
  const testCases: {input: Uint8Array; output: string}[] = [
    {
      input: new Uint8Array(Array.from({length: 48}, (_, i) => i)),
      output: "0x000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f",
    },
    {
      input: new Uint8Array(Array.from({length: 48}, () => 0)),
      output: "0x000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
    },
  ];

  for (const {input, output} of testCases) {
    it(`should convert root to hex string ${output}`, () => {
      expect(toPubkeyHex(input)).toBe(output);
    });
  }
});

describe("fromHex and fromHexInto", () => {
  const testCases: {input: string; output: Buffer | Uint8Array}[] = [
    {
      input: "0x48656c6c6f2c20576f726c6421",
      output: new Uint8Array([72, 101, 108, 108, 111, 44, 32, 87, 111, 114, 108, 100, 33]),
    },
    {
      // same but with upper case
      input: "0x48656C6C6F2C20576F726C6421",
      output: new Uint8Array([72, 101, 108, 108, 111, 44, 32, 87, 111, 114, 108, 100, 33]),
    },
    {
      input: "48656c6c6f2c20576f726c6421",
      output: new Uint8Array([72, 101, 108, 108, 111, 44, 32, 87, 111, 114, 108, 100, 33]),
    },
    {
      // same but with upper case
      input: "48656C6C6F2C20576F726C6421",
      output: new Uint8Array([72, 101, 108, 108, 111, 44, 32, 87, 111, 114, 108, 100, 33]),
    },
    {input: "0x", output: new Uint8Array([])},
  ];

  for (const {input, output} of testCases) {
    it(`should convert hex string ${input} to Uint8Array`, () => {
      expect(fromHex(input)).toEqual(output);
    });
  }

  for (const {input, output} of testCases) {
    it(`should convert hex string ${input} into provided buffer`, () => {
      const buffer = new Uint8Array(output.length);
      fromHexInto(input, buffer);
      expect(toHex(buffer)).toBe(toHex(output));
    });
  }

  it.each(["0xzzzz", "0x0011zz2233", "0xgg", "0x00-1", "zzzz"])(
    "should reject hex string %s with invalid characters",
    (input) => {
      expect(() => fromHex(input)).toThrow();
      const buffer = new Uint8Array(input.replace(/^0x/, "").length / 2);
      expect(() => fromHexInto(input, buffer)).toThrow();
    }
  );

  it("should reject hex string with a length not matching the buffer", () => {
    expect(() => fromHexInto("0x0011", new Uint8Array(1))).toThrow();
    expect(() => fromHexInto("0x0011", new Uint8Array(3))).toThrow();
  });
});

describe("formatBytes", () => {
  const testCases: {input: number; output: string}[] = [
    {input: 0, output: "0 Bytes"},
    {input: 1, output: "1.00 Bytes"},
    {input: 1024, output: "1.00 KB"},
    {input: 1024 + 0.12 * 1024, output: "1.12 KB"},
    {input: 1024 * 1024, output: "1.00 MB"},
    {input: 1024 * 1024 + 0.12 * (1024 * 1024), output: "1.12 MB"},
    {input: 1024 * 1024 * 1024, output: "1.00 GB"},
    {input: 1024 * 1024 * 1024 + 0.12 * 1024 * 1024 * 1024, output: "1.12 GB"},
    // too big
    {input: 1024 * 1024 * 1024 * 1024, output: "1024.00 GB"},
  ];

  for (const {input, output} of testCases) {
    it(`should format ${input} bytes as ${output}`, () => {
      expect(formatBytes(input)).toBe(output);
    });
  }
});
