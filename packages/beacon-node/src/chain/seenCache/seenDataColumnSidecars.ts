import {ColumnIndex, RootHex, Slot, ValidatorIndex} from "@lodestar/types";
import {MapDef} from "@lodestar/utils";
import {MIN_EQUIVOCATION_BLOCK_ROOTS_PER_PROPOSAL} from "./seenBlockProposers.js";

/**
 * Tracks the column indices of valid gossip data column sidecars per slot, proposer and block root,
 * to ignore sidecars of a repeated proposal. Sidecars are accepted for at most two block roots per slot and
 * proposer, same as blocks. Pruned on finalization.
 */
export class SeenDataColumnSidecars {
  private readonly columnIndicesBySlot = new MapDef<Slot, MapDef<ValidatorIndex, MapDef<RootHex, Set<ColumnIndex>>>>(
    () => new MapDef(() => new MapDef(() => new Set()))
  );
  private readonly evidenceChecksBySlot = new MapDef<Slot, Set<ValidatorIndex>>(() => new Set());
  private finalizedSlot: Slot = 0;

  isRepeatProposal(slot: Slot, proposerIndex: ValidatorIndex, columnIndex: ColumnIndex, blockRoot: RootHex): boolean {
    const columnIndicesByRoot = this.columnIndicesBySlot.get(slot)?.get(proposerIndex);
    if (columnIndicesByRoot === undefined) {
      return false;
    }
    if (!columnIndicesByRoot.has(blockRoot) && columnIndicesByRoot.size >= MIN_EQUIVOCATION_BLOCK_ROOTS_PER_PROPOSAL) {
      return true;
    }
    for (const [root, columnIndices] of columnIndicesByRoot) {
      if (root !== blockRoot && columnIndices.has(columnIndex)) {
        return true;
      }
    }
    return false;
  }

  isKnown(slot: Slot, proposerIndex: ValidatorIndex, columnIndex: ColumnIndex, blockRoot: RootHex): boolean {
    return this.columnIndicesBySlot.get(slot)?.get(proposerIndex)?.get(blockRoot)?.has(columnIndex) === true;
  }

  add(slot: Slot, proposerIndex: ValidatorIndex, columnIndex: ColumnIndex, blockRoot: RootHex): void {
    if (slot < this.finalizedSlot || this.isRepeatProposal(slot, proposerIndex, columnIndex, blockRoot)) {
      return;
    }
    this.columnIndicesBySlot.getOrDefault(slot).getOrDefault(proposerIndex).getOrDefault(blockRoot).add(columnIndex);
  }

  markEvidenceCheck(slot: Slot, proposerIndex: ValidatorIndex): boolean {
    if (slot < this.finalizedSlot) {
      return false;
    }
    const proposers = this.evidenceChecksBySlot.getOrDefault(slot);
    if (proposers.has(proposerIndex)) {
      return false;
    }
    proposers.add(proposerIndex);
    return true;
  }

  prune(finalizedSlot: Slot): void {
    this.finalizedSlot = finalizedSlot;
    for (const slot of this.columnIndicesBySlot.keys()) {
      if (slot < finalizedSlot) {
        this.columnIndicesBySlot.delete(slot);
      }
    }
    for (const slot of this.evidenceChecksBySlot.keys()) {
      if (slot < finalizedSlot) {
        this.evidenceChecksBySlot.delete(slot);
      }
    }
  }
}
