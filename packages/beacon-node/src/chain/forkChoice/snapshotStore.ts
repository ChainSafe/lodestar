import {createHash} from "node:crypto";
import {readFile, readdir, rm, stat} from "node:fs/promises";
import path from "node:path";
import {promisify} from "node:util";
import zlib from "node:zlib";
import {Epoch, RootHex, Slot} from "@lodestar/types";
import {LodestarError, fromHex, toRootHex} from "@lodestar/utils";
import {atomicWrite} from "../../db/flatFileStore/atomicWrite.js";

const zstdCompress = promisify(zlib.zstdCompress);
const zstdDecompress = promisify(zlib.zstdDecompress);

const FOLDER = "fork_choice";
const MAGIC = Buffer.from("LDFC", "ascii");
const CONTAINER_VERSION = 1;
/** Engine and profile let a Zig fork choice or a diagnostic capture share the container later */
const ENGINE_TS = 0;
const PROFILE_RESTART = 0;
/** 0 is kept for uncompressed payloads */
const COMPRESSION_ZSTD = 1;
/** Far above a mainnet snapshot (~15 MB uncompressed), bounds the allocation for a corrupt length */
const MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
/** Seed state epoch, block root and sha256 of its file */
const SEED_REF_BYTES = 8 + 32 + 32;

/** Checkpoint state kept on disk to rebuild the head state of a restored fork choice */
export type SeedStateRef = {
  epoch: Epoch;
  root: RootHex;
  /** sha256 of the seed state file, checked before the state is loaded */
  bytesHash: RootHex;
};

export type ForkChoiceSnapshotMeta = {
  /** Increases with every write, the loader picks the highest valid one */
  generation: number;
  createdAtSlot: Slot;
  genesisValidatorsRoot: RootHex;
  preset: string;
  seedState: SeedStateRef | null;
};

export enum ForkChoiceSnapshotFileErrorCode {
  MALFORMED = "FORK_CHOICE_SNAPSHOT_FILE_ERROR_MALFORMED",
  UNSUPPORTED = "FORK_CHOICE_SNAPSHOT_FILE_ERROR_UNSUPPORTED",
}

export class ForkChoiceSnapshotFileError extends LodestarError<{
  code: ForkChoiceSnapshotFileErrorCode;
  reason: string;
}> {}

/**
 * Two slot files written alternately, so a crash during a write leaves the previous generation intact. Each file is
 * self-describing and checksummed:
 *
 * ```
 * magic "LDFC" | crc32 of the rest u32 | containerVersion u16 | engine u8 | profile u8 | compression u8 |
 * generation u64 | createdAtSlot u64 | genesisValidatorsRoot 32 | preset len u8 + ascii |
 * hasSeed u8 [seed epoch u64 | seed root 32 | seed state root 32] | uncompressedLen u32 | payload
 * ```
 */
export class ForkChoiceSnapshotStore {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, FOLDER);
  }

  async write(meta: ForkChoiceSnapshotMeta, snapshotBytes: Uint8Array): Promise<number> {
    const payload = await zstdCompress(snapshotBytes);
    const file = encodeFile(meta, snapshotBytes.length, payload);
    await atomicWrite(this.slotPath(meta.generation % 2), file);
    return file.length;
  }

  /** Readable snapshots, newest generation first, and why the other slot files could not be read */
  async readAll(): Promise<{snapshots: {meta: ForkChoiceSnapshotMeta; snapshotBytes: Uint8Array}[]; errors: Error[]}> {
    const snapshots: {meta: ForkChoiceSnapshotMeta; snapshotBytes: Uint8Array}[] = [];
    const errors: Error[] = [];
    for (const slot of [0, 1]) {
      try {
        const file = await readFile(this.slotPath(slot));
        const {meta, uncompressedLength, payload} = decodeFile(file);
        const snapshotBytes = await zstdDecompress(payload, {maxOutputLength: uncompressedLength});
        if (snapshotBytes.length !== uncompressedLength) malformed("uncompressed length mismatch");
        snapshots.push({meta, snapshotBytes: new Uint8Array(snapshotBytes)});
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") errors.push(e as Error);
      }
    }
    snapshots.sort((a, b) => b.meta.generation - a.meta.generation);
    return {snapshots, errors};
  }

  async hasSeedState(seed: Pick<SeedStateRef, "epoch" | "root">): Promise<boolean> {
    return stat(path.join(this.dir, seedFileName(seed))).then(
      () => true,
      () => false
    );
  }

  async writeSeedState(seed: Pick<SeedStateRef, "epoch" | "root">, stateBytes: Uint8Array): Promise<void> {
    await atomicWrite(path.join(this.dir, seedFileName(seed)), stateBytes);
  }

  async readSeedState(seed: SeedStateRef): Promise<Uint8Array> {
    return new Uint8Array(await readFile(path.join(this.dir, seedFileName(seed))));
  }

  /** Delete seed state files that no kept snapshot references, and temp files left by an interrupted write */
  async pruneSeedStates(keep: SeedStateRef[]): Promise<void> {
    const keepNames = new Set(keep.map(seedFileName));
    const names = await readdir(this.dir).catch(() => [] as string[]);
    for (const name of names) {
      const isStaleSeed = name.startsWith(SEED_FILE_PREFIX) && !keepNames.has(name);
      if (isStaleSeed || name.includes(".part-")) await rm(path.join(this.dir, name), {force: true});
    }
  }

  private slotPath(slot: number): string {
    return path.join(this.dir, `slot_${slot}.ldfc`);
  }
}

const SEED_FILE_PREFIX = "seed_state_";

function seedFileName(seed: Pick<SeedStateRef, "epoch" | "root">): string {
  return `${SEED_FILE_PREFIX}${seed.epoch}_${seed.root}.ssz`;
}

function encodeFile(meta: ForkChoiceSnapshotMeta, uncompressedLength: number, payload: Uint8Array): Uint8Array {
  const preset = Buffer.from(meta.preset, "ascii");
  const headerSize = 2 + 3 + 8 + 8 + 32 + 1 + preset.length + 1 + (meta.seedState ? SEED_REF_BYTES : 0) + 4;
  const file = new Uint8Array(MAGIC.length + 4 + headerSize + payload.length);
  const view = new DataView(file.buffer);
  file.set(MAGIC, 0);
  let offset = MAGIC.length + 4;
  view.setUint16(offset, CONTAINER_VERSION, true);
  view.setUint8(offset + 2, ENGINE_TS);
  view.setUint8(offset + 3, PROFILE_RESTART);
  view.setUint8(offset + 4, COMPRESSION_ZSTD);
  offset += 5;
  setU64(view, offset, meta.generation);
  setU64(view, offset + 8, meta.createdAtSlot);
  offset += 16;
  file.set(fromHex(meta.genesisValidatorsRoot), offset);
  offset += 32;
  view.setUint8(offset, preset.length);
  file.set(preset, offset + 1);
  offset += 1 + preset.length;
  view.setUint8(offset, meta.seedState ? 1 : 0);
  offset += 1;
  if (meta.seedState) {
    setU64(view, offset, meta.seedState.epoch);
    file.set(fromHex(meta.seedState.root), offset + 8);
    file.set(fromHex(meta.seedState.bytesHash), offset + 40);
    offset += SEED_REF_BYTES;
  }
  view.setUint32(offset, uncompressedLength, true);
  offset += 4;
  file.set(payload, offset);
  view.setUint32(MAGIC.length, zlib.crc32(file.subarray(MAGIC.length + 4)), true);
  return file;
}

function decodeFile(file: Uint8Array): {meta: ForkChoiceSnapshotMeta; uncompressedLength: number; payload: Uint8Array} {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let offset = 0;
  const need = (size: number): void => {
    if (offset + size > file.length) malformed("unexpected end of file");
  };

  need(MAGIC.length + 4);
  if (!Buffer.from(file.subarray(0, MAGIC.length)).equals(MAGIC)) malformed("bad magic");
  if (view.getUint32(MAGIC.length, true) !== zlib.crc32(file.subarray(MAGIC.length + 4))) malformed("crc mismatch");
  offset = MAGIC.length + 4;

  need(5 + 16 + 32 + 1);
  const version = view.getUint16(offset, true);
  const engine = view.getUint8(offset + 2);
  const profile = view.getUint8(offset + 3);
  const compression = view.getUint8(offset + 4);
  if (version !== CONTAINER_VERSION || engine !== ENGINE_TS || profile !== PROFILE_RESTART) {
    throw new ForkChoiceSnapshotFileError({
      code: ForkChoiceSnapshotFileErrorCode.UNSUPPORTED,
      reason: `version ${version} engine ${engine} profile ${profile}`,
    });
  }
  if (compression !== COMPRESSION_ZSTD) malformed(`compression ${compression}`);
  offset += 5;
  const generation = getU64(view, offset);
  const createdAtSlot = getU64(view, offset + 8);
  offset += 16;
  const genesisValidatorsRoot = toRootHex(file.subarray(offset, offset + 32));
  offset += 32;
  const presetLength = view.getUint8(offset);
  offset += 1;
  need(presetLength + 1);
  const preset = Buffer.from(file.subarray(offset, offset + presetLength)).toString("ascii");
  offset += presetLength;
  const hasSeed = view.getUint8(offset);
  offset += 1;
  let seedState: SeedStateRef | null = null;
  if (hasSeed === 1) {
    need(SEED_REF_BYTES);
    seedState = {
      epoch: getU64(view, offset),
      root: toRootHex(file.subarray(offset + 8, offset + 40)),
      bytesHash: toRootHex(file.subarray(offset + 40, offset + 72)),
    };
    offset += SEED_REF_BYTES;
  } else if (hasSeed !== 0) {
    malformed(`seed flag ${hasSeed}`);
  }
  need(4);
  const uncompressedLength = view.getUint32(offset, true);
  offset += 4;
  if (uncompressedLength > MAX_UNCOMPRESSED_BYTES) malformed(`uncompressed length ${uncompressedLength}`);

  return {
    meta: {generation, createdAtSlot, genesisValidatorsRoot, preset, seedState},
    uncompressedLength,
    payload: file.subarray(offset),
  };
}

function setU64(view: DataView, offset: number, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw Error(`Not a u64: ${value}`);
  view.setUint32(offset, value % 2 ** 32, true);
  view.setUint32(offset + 4, Math.floor(value / 2 ** 32), true);
}

function getU64(view: DataView, offset: number): number {
  const hi = view.getUint32(offset + 4, true);
  if (hi >= 2 ** 21) malformed("u64 above the safe integer range");
  return hi * 2 ** 32 + view.getUint32(offset, true);
}

function malformed(reason: string): never {
  throw new ForkChoiceSnapshotFileError({code: ForkChoiceSnapshotFileErrorCode.MALFORMED, reason});
}

export function hashSeedStateBytes(bytes: Uint8Array): RootHex {
  return `0x${createHash("sha256").update(bytes).digest("hex")}`;
}
