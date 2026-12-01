import {ColumnIndex, RootHex, Slot, ValidatorIndex} from "@lodestar/types";
import {MapDef} from "@lodestar/utils";

/**
 * Tracks the column indices of valid gossip data column sidecars per slot, proposer and block root,
 * to ignore sidecars of a repeated proposal. Pruned on finalization.
 */
export class SeenDataColumnSidecars {
  private readonly columnIndicesBySlot = new MapDef<Slot, MapDef<ValidatorIndex, MapDef<RootHex, Set<ColumnIndex>>>>(
    () => new MapDef(() => new MapDef(() => new Set()))
  );
  private finalizedSlot: Slot = 0;

  isRepeatProposal(slot: Slot, proposerIndex: ValidatorIndex, columnIndex: ColumnIndex, blockRoot: RootHex): boolean {
    const columnIndicesByRoot = this.columnIndicesBySlot.get(slot)?.get(proposerIndex);
    if (columnIndicesByRoot === undefined) {
      return false;
    }
    for (const [root, columnIndices] of columnIndicesByRoot) {
      if (root !== blockRoot && columnIndices.has(columnIndex)) {
        return true;
      }
    }
    return false;
  }

  add(slot: Slot, proposerIndex: ValidatorIndex, columnIndex: ColumnIndex, blockRoot: RootHex): void {
    if (slot < this.finalizedSlot || this.isRepeatProposal(slot, proposerIndex, columnIndex, blockRoot)) {
      return;
    }
    this.columnIndicesBySlot.getOrDefault(slot).getOrDefault(proposerIndex).getOrDefault(blockRoot).add(columnIndex);
  }

  prune(finalizedSlot: Slot): void {
    this.finalizedSlot = finalizedSlot;
    for (const slot of this.columnIndicesBySlot.keys()) {
      if (slot < finalizedSlot) {
        this.columnIndicesBySlot.delete(slot);
      }
    }
  }
}
