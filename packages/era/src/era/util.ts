import type {FileHandle} from "node:fs/promises";
import {ChainForkConfig} from "@lodestar/config";
import {SLOTS_PER_HISTORICAL_ROOT} from "@lodestar/params";
import {BeaconState, Slot, capella, ssz} from "@lodestar/types";
import {E2STORE_HEADER_SIZE, SlotIndex, readSlotIndex} from "../e2s.js";
import {readUint48} from "../util.js";

/**
 * Parsed components of an .era file name.
 * Format: <config-name>-<era-number>-<short-era-root>.era
 */
export interface EraFileName {
  /** CONFIG_NAME field of runtime config (mainnet, sepolia, hoodi, etc.) */
  configName: string;
  /** Number of the first era stored in file, 5-digit zero-padded (00000, 00001, etc.) */
  eraNumber: number;
  /** First 4 bytes of last era root, lower-case hex-encoded (8 chars) */
  shortEraRoot: string;
}

export interface EraIndices {
  stateIndex: SlotIndex;
  blocksIndex?: SlotIndex;
}

/** Return true if `slot` is within the era range */
export function isSlotInRange(slot: Slot, eraNumber: number): boolean {
  return computeEraNumberFromBlockSlot(slot) === eraNumber;
}

export function isValidEraStateSlot(slot: Slot, eraNumber: number): boolean {
  return slot % SLOTS_PER_HISTORICAL_ROOT === 0 && slot / SLOTS_PER_HISTORICAL_ROOT === eraNumber;
}

export function computeEraNumberFromBlockSlot(slot: Slot): number {
  return Math.floor(slot / SLOTS_PER_HISTORICAL_ROOT) + 1;
}

export function computeStartBlockSlotFromEraNumber(eraNumber: number): Slot {
  if (eraNumber === 0) {
    throw new Error("Genesis era (era 0) does not contain blocks");
  }
  return (eraNumber - 1) * SLOTS_PER_HISTORICAL_ROOT;
}

/**
 * Parse era filename.
 *
 * Format: `<config-name>-<era-number>-<short-era-root>.era`
 */
export function parseEraName(filename: string): {configName: string; eraNumber: number; shortEraRoot: string} {
  const match = filename.match(/^(.*)-(\d{5})-([0-9a-f]{8})\.era$/);
  if (!match) {
    throw new Error(`Invalid era filename format: ${filename}`);
  }
  return {
    configName: match[1],
    eraNumber: parseInt(match[2], 10),
    shortEraRoot: match[3],
  };
}

/** Empty block slots store zero or a relative offset pointing to byte zero. */
export function isEmptyBlockOffset(offset: number, recordStart: number): boolean {
  return offset === 0 || offset === -recordStart;
}

/**
 * Return the offset of the group's Version entry.
 */
export function getEraGroupStart(index: EraIndices): number {
  if (index.blocksIndex) {
    const {offsets, recordStart} = index.blocksIndex;
    for (const offset of offsets) {
      if (!isEmptyBlockOffset(offset, recordStart)) {
        return recordStart + offset - E2STORE_HEADER_SIZE;
      }
    }
  }
  return index.stateIndex.recordStart + index.stateIndex.offsets[0] - E2STORE_HEADER_SIZE;
}

/**
 * Read all indices from an era file, ordered oldest group first.
 */
export async function readAllEraIndices(fh: FileHandle): Promise<EraIndices[]> {
  let end = (await fh.stat()).size;

  const indices: EraIndices[] = [];
  while (end > E2STORE_HEADER_SIZE) {
    const index = await readEraIndexes(fh, end);
    indices.push(index);
    end = getEraGroupStart(index);
  }
  return indices.reverse();
}

/**
 * Read state and block SlotIndex entries from an era file and validate alignment.
 */
export async function readEraIndexes(fh: FileHandle, end: number): Promise<EraIndices> {
  const stateIndex = await readSlotIndex(fh, end);
  if (stateIndex.offsets.length !== 1) {
    throw new Error(`State SlotIndex must have exactly one offset, got ${stateIndex.offsets.length}`);
  }

  // Read block index if not genesis era (era 0)
  let blocksIndex: SlotIndex | undefined;
  if (stateIndex.startSlot > 0) {
    blocksIndex = await readSlotIndex(fh, stateIndex.recordStart);
    if (blocksIndex.offsets.length !== SLOTS_PER_HISTORICAL_ROOT) {
      throw new Error(
        `Block SlotIndex must have exactly ${SLOTS_PER_HISTORICAL_ROOT} offsets, got ${blocksIndex.offsets.length}`
      );
    }

    // Validate block and state indices are properly aligned
    const expectedBlockStartSlot = stateIndex.startSlot - SLOTS_PER_HISTORICAL_ROOT;
    if (blocksIndex.startSlot !== expectedBlockStartSlot) {
      throw new Error(
        `Block index alignment error: expected startSlot=${expectedBlockStartSlot}, ` +
          `got startSlot=${blocksIndex.startSlot} (should be exactly one era before state)`
      );
    }
  }

  return {stateIndex, blocksIndex};
}

export function readSlotFromBeaconStateBytes(beaconStateBytes: Uint8Array): Slot {
  // not technically a Uint48, but for practical purposes fits within 6 bytes
  return readUint48(
    beaconStateBytes,
    // slot is at offset 40: 8 (genesisTime) + 32 (genesisValidatorsRoot)
    40
  );
}

export function getShortEraRoot(_config: ChainForkConfig, state: BeaconState): string {
  const eraNumber = Math.floor(state.slot / SLOTS_PER_HISTORICAL_ROOT);
  const historicalRootsCount = state.historicalRoots.length;
  let eraRoot: Uint8Array;
  if (state.slot === 0) {
    eraRoot = state.genesisValidatorsRoot;
  } else if (eraNumber <= historicalRootsCount) {
    // Eras up to the Capella fork, including the era that ends at the fork slot, are in historical_roots
    eraRoot = state.historicalRoots[eraNumber - 1];
  } else {
    // Later eras are in historical_summaries, whose root is the historical batch root of the era
    eraRoot = ssz.capella.HistoricalSummary.hashTreeRoot(
      (state as capella.BeaconState).historicalSummaries[eraNumber - 1 - historicalRootsCount]
    );
  }
  return Buffer.from(eraRoot).subarray(0, 4).toString("hex");
}
