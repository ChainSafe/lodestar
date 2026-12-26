import {decodeSnappyFrames, encodeSnappy} from "@lodestar/reqresp/utils";

/** Read 64-bit signed integer (little-endian) at offset. */
export function readInt64(bytes: Uint8Array, offset: number): number {
  const v = Buffer.prototype.readBigInt64LE.call(bytes, offset);
  if (v < BigInt(Number.MIN_SAFE_INTEGER) || v > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`int64 value ${v} is outside the safe integer range`);
  }
  return Number(v);
}

/** Read 48-bit unsigned integer (little-endian) at offset. */
export function readUint48(bytes: Uint8Array, offset: number): number {
  return Buffer.prototype.readUintLE.call(bytes, offset, 6);
}

/** Read 16-bit unsigned integer (little-endian) at offset. */
export function readUint16(bytes: Uint8Array, offset: number): number {
  return Buffer.prototype.readUint16LE.call(bytes, offset);
}

/** Read 32-bit unsigned integer (little-endian) at offset. */
export function readUint32(bytes: Uint8Array, offset: number): number {
  return Buffer.prototype.readUint32LE.call(bytes, offset);
}

/** Write 64-bit signed integer (little-endian) into target at offset. */
export function writeInt64(target: Uint8Array, offset: number, v: number): void {
  if (!Number.isSafeInteger(v)) {
    throw new Error(`Value must be a safe integer, got ${v}`);
  }
  Buffer.prototype.writeBigInt64LE.call(target, BigInt(v), offset);
}

/** Write 16-bit unsigned integer (little-endian) into target at offset. */
export function writeUint16(target: Uint8Array, offset: number, v: number): void {
  Buffer.prototype.writeUint16LE.call(target, v, offset);
}

/** Write 32-bit unsigned integer (little-endian) into target at offset. */
export function writeUint32(target: Uint8Array, offset: number, v: number): void {
  Buffer.prototype.writeUint32LE.call(target, v, offset);
}

/** Decompress snappy-framed data  */
export function snappyUncompress(compressedData: Uint8Array): Uint8Array {
  return decodeSnappyFrames(compressedData).subarray();
}

/** Compress data using snappy framing */
export async function snappyCompress(data: Uint8Array): Promise<Uint8Array> {
  const buffers: Buffer[] = [];
  for await (const chunk of encodeSnappy(Buffer.from(data.buffer, data.byteOffset, data.byteLength))) {
    buffers.push(chunk);
  }
  return Buffer.concat(buffers);
}
