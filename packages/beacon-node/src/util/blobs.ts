import type {CellsAndProofs} from "@crate-crypto/node-eth-kzg";
import {digest as sha256Digest} from "@chainsafe/as-sha256";
import {Tree} from "@chainsafe/persistent-merkle-tree";
import {
  BYTES_PER_CELL,
  BYTES_PER_FIELD_ELEMENT,
  CELLS_PER_EXT_BLOB,
  FIELD_ELEMENTS_PER_BLOB,
  ForkAll,
  ForkName,
  KZG_COMMITMENT_GINDEX0,
  NUMBER_OF_COLUMNS,
  VERSIONED_HASH_VERSION_KZG,
} from "@lodestar/params";
import {
  BeaconBlockBody,
  DataColumnSidecar,
  SSZTypesFor,
  deneb,
  fulu,
  gloas,
  isGloasDataColumnSidecar,
  ssz,
} from "@lodestar/types";
import {kzg} from "./kzg.js";

type VersionHash = Uint8Array;

export function kzgCommitmentToVersionedHash(kzgCommitment: deneb.KZGCommitment): VersionHash {
  const hash = sha256Digest(kzgCommitment);
  // Equivalent to `VERSIONED_HASH_VERSION_KZG + hash(kzg_commitment)[1:]`
  hash[0] = VERSIONED_HASH_VERSION_KZG;
  return hash;
}

export function computePreFuluKzgCommitmentsInclusionProof(
  fork: ForkName,
  body: BeaconBlockBody,
  index: number
): deneb.KzgCommitmentInclusionProof {
  const bodyView = (ssz[fork].BeaconBlockBody as SSZTypesFor<ForkAll, "BeaconBlockBody">).toView(body);
  const commitmentGindex = KZG_COMMITMENT_GINDEX0 + index;
  return new Tree(bodyView.node).getSingleProof(BigInt(commitmentGindex));
}

/**
 * If the node obtains 50%+ of all the columns, it SHOULD reconstruct the full data matrix via the recover_matrix helper
 * See https://github.com/ethereum/consensus-specs/blob/v1.6.0-alpha.4/specs/fulu/das-core.md#recover_matrix
 */
export async function dataColumnMatrixRecovery(
  partialSidecars: Map<number, DataColumnSidecar>
): Promise<DataColumnSidecar[] | null> {
  const columnCount = partialSidecars.size;
  if (columnCount < NUMBER_OF_COLUMNS / 2) {
    // We don't have enough columns to recover
    return null;
  }

  if (columnCount === NUMBER_OF_COLUMNS) {
    // full columns, no need to recover
    return Array.from(partialSidecars.values());
  }

  // Sort data columns by index in ascending order before passing for kzg operations
  const partialSidecarsSorted = Array.from(partialSidecars.values()).sort((a, b) => a.index - b.index);

  const firstDataColumn = partialSidecarsSorted[0];
  if (firstDataColumn == null) {
    // should not happen because we check the size of the cache before this
    throw new Error("No data column found in cache to recover from");
  }
  const blobCount = firstDataColumn.column.length;

  const fullColumns: Array<Uint8Array[]> = Array.from(
    {length: NUMBER_OF_COLUMNS},
    () => new Array<Uint8Array>(blobCount)
  );
  const blobProofs: Array<Uint8Array[]> = Array.from({length: blobCount});
  // https://github.com/ethereum/consensus-specs/blob/v1.6.0-alpha.4/specs/fulu/das-core.md#recover_matrix
  // Recover one blob at a time: in node-eth-kzg each async recovery occupies a worker of its shared N-API runtime while
  // the native recovery runs, so submitting every row together can saturate that runtime and delay gossip column
  // verification. Each row is still recovered in parallel internally
  const cellIndices = partialSidecarsSorted.map((dataColumn) => dataColumn.index);
  const cellsAndProofs: CellsAndProofs[] = [];
  for (let blobIndex = 0; blobIndex < blobCount; blobIndex++) {
    const cells = partialSidecarsSorted.map((dataColumn) => dataColumn.column[blobIndex]);
    // recovered cells and proofs are of the same row/blob, their length should be NUMBER_OF_COLUMNS
    cellsAndProofs.push(await kzg.asyncRecoverCellsAndKzgProofs(cellIndices, cells));
  }

  for (let blobIndex = 0; blobIndex < blobCount; blobIndex++) {
    const recoveredCells = cellsAndProofs[blobIndex].cells;
    blobProofs[blobIndex] = cellsAndProofs[blobIndex].proofs;
    for (let columnIndex = 0; columnIndex < NUMBER_OF_COLUMNS; columnIndex++) {
      fullColumns[columnIndex][blobIndex] = recoveredCells[columnIndex];
    }
  }

  const result: DataColumnSidecar[] = new Array(NUMBER_OF_COLUMNS);

  for (let columnIndex = 0; columnIndex < NUMBER_OF_COLUMNS; columnIndex++) {
    let sidecar = partialSidecars.get(columnIndex);
    if (sidecar) {
      // We already have this column
      result[columnIndex] = sidecar;
      continue;
    }

    if (isGloasDataColumnSidecar(firstDataColumn)) {
      sidecar = {
        index: columnIndex,
        column: fullColumns[columnIndex],
        kzgProofs: Array.from({length: blobCount}, (_, rowIndex) => blobProofs[rowIndex][columnIndex]),
        slot: firstDataColumn.slot,
        beaconBlockRoot: firstDataColumn.beaconBlockRoot,
      } satisfies gloas.DataColumnSidecar;
    } else {
      sidecar = {
        index: columnIndex,
        column: fullColumns[columnIndex],
        kzgCommitments: firstDataColumn.kzgCommitments,
        kzgProofs: Array.from({length: blobCount}, (_, rowIndex) => blobProofs[rowIndex][columnIndex]),
        signedBlockHeader: firstDataColumn.signedBlockHeader,
        kzgCommitmentsInclusionProof: firstDataColumn.kzgCommitmentsInclusionProof,
      } satisfies fulu.DataColumnSidecar;
    }
    result[columnIndex] = sidecar;
  }

  return result;
}

/**
 * Reconstruct blobs from a set of data columns, at least 50%+ of all the columns
 * must be provided to allow to reconstruct the full data matrix
 */
export async function reconstructBlobs(sidecars: DataColumnSidecar[], indices?: number[]): Promise<deneb.Blobs> {
  if (sidecars.length < NUMBER_OF_COLUMNS / 2) {
    throw Error(
      `Expected at least ${NUMBER_OF_COLUMNS / 2} data columns to reconstruct blobs, received ${sidecars.length}`
    );
  }
  const blobCount = sidecars[0].column.length;

  for (const index of indices ?? []) {
    if (index < 0 || index >= blobCount) {
      throw Error(`Invalid blob index ${index}, must be between 0 and ${blobCount - 1}`);
    }
  }
  const indicesToReconstruct = indices ?? Array.from({length: blobCount}, (_, i) => i);

  const recoveredCells = await recoverBlobCells(sidecars, indicesToReconstruct);
  if (recoveredCells === null) {
    // Should not happen because we check the column count above
    throw Error("Failed to recover cells to reconstruct blobs");
  }

  const blobs: deneb.Blobs = new Array(indicesToReconstruct.length);

  for (let i = 0; i < indicesToReconstruct.length; i++) {
    const blobIndex = indicesToReconstruct[i];
    const cells = recoveredCells.get(blobIndex);
    if (!cells) {
      throw Error(`Failed to get recovered cells for blob index ${blobIndex}`);
    }
    blobs[i] = cellsToBlob(cells);
  }

  return blobs;
}

/**
 * Recover cells for specific blob indices from a set of data columns
 */
async function recoverBlobCells(
  partialSidecars: DataColumnSidecar[],
  blobIndices: number[]
): Promise<Map<number, fulu.Cell[]> | null> {
  const columnCount = partialSidecars.length;
  if (columnCount < NUMBER_OF_COLUMNS / 2) {
    // We don't have enough columns to recover
    return null;
  }

  const recoveredCells = new Map<number, fulu.Cell[]>();
  // Sort data columns by index in ascending order
  const partialSidecarsSorted = partialSidecars.slice().sort((a, b) => a.index - b.index);

  if (columnCount === NUMBER_OF_COLUMNS) {
    // Full columns, no need to recover
    for (const blobIndex of blobIndices) {
      // 128 cells that make up one "extended blob" row
      const cells = partialSidecarsSorted.map((col) => col.column[blobIndex]);
      recoveredCells.set(blobIndex, cells);
    }
    return recoveredCells;
  }

  // One blob at a time, see dataColumnMatrixRecovery
  const cellIndices = partialSidecarsSorted.map((dataColumn) => dataColumn.index);
  for (const blobIndex of blobIndices) {
    const cells: fulu.Cell[] = partialSidecarsSorted.map((dataColumn) => dataColumn.column[blobIndex]);
    // Recover cells for this specific blob row
    const recovered = await kzg.asyncRecoverCellsAndKzgProofs(cellIndices, cells);
    recoveredCells.set(blobIndex, recovered.cells);
  }

  return recoveredCells;
}

/**
 * Concatenate the systematic half (columns 0‑63) of a row of cells into
 * the original 131072 byte blob. The parity half (64‑127) is ignored as
 * it is only needed for erasure‑coding recovery when columns are missing.
 */
function cellsToBlob(cells: fulu.Cell[]): deneb.Blob {
  if (cells.length !== CELLS_PER_EXT_BLOB) {
    throw Error(`Expected ${CELLS_PER_EXT_BLOB} cells to reconstruct blob, received ${cells.length}`);
  }

  const blob = new Uint8Array(BYTES_PER_FIELD_ELEMENT * FIELD_ELEMENTS_PER_BLOB);

  // Only the first 64 cells hold the original bytes
  for (let i = 0; i < CELLS_PER_EXT_BLOB / 2; i++) {
    const cell = cells[i];
    if (cell.length !== BYTES_PER_CELL) {
      throw Error(`Cell ${i} has incorrect byte size ${cell.length} != ${BYTES_PER_CELL}`);
    }

    blob.set(cell, i * BYTES_PER_CELL);
  }

  return blob;
}
