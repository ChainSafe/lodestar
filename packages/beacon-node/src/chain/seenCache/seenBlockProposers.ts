import {ForkAll} from "@lodestar/params";
import {computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Epoch, RootHex, SignedBeaconBlockHeader, Slot, ValidatorIndex} from "@lodestar/types";
import {MapDef, byteArrayEquals} from "@lodestar/utils";

/** Two distinct block roots signed by the same proposer for the same slot are sufficient to establish an equivocation */
export const MIN_EQUIVOCATION_BLOCK_ROOTS_PER_PROPOSAL = 2;

/**
 * Keeps a cache to filter block proposals from the same validator in the same slot.
 *
 * Block roots with a signature verified against the block's proposer index are tracked separately from proposals
 * accepted by gossip validation or block import. A root from a block signed by its declared proposer is potential
 * equivocation evidence, but the block may still fail other validation. Such a block must not mark the proposal as
 * known, since that would cause a later valid block for the same slot and proposer to be ignored as a repeat proposal.
 *
 * The signed block header of each observed root is kept so a proposer slashing can be produced from the two
 * conflicting headers once an equivocation is established.
 *
 * The cache is pruned on finalization and bounds the number of roots stored per proposer and slot
 */
export class SeenBlockProposers {
  private readonly proposerIndexesBySlot = new MapDef<Slot, Map<ValidatorIndex, RootHex>>(
    () => new Map<ValidatorIndex, RootHex>()
  );
  private readonly signedBlockHeadersBySlot = new MapDef<
    Slot,
    MapDef<ValidatorIndex, Map<RootHex, SignedBeaconBlockHeader<ForkAll>>>
  >(() => new MapDef<ValidatorIndex, Map<RootHex, SignedBeaconBlockHeader<ForkAll>>>(() => new Map()));
  private finalizedSlot: Slot = 0;

  isKnown(blockSlot: Slot, proposerIndex: ValidatorIndex): boolean {
    return this.proposerIndexesBySlot.get(blockSlot)?.has(proposerIndex) === true;
  }

  /**
   * The block proposer is known at slot with a different root.
   */
  isRepeatProposal(blockSlot: Slot, proposerIndex: ValidatorIndex, blockRoot: RootHex): boolean {
    const knownRoot = this.proposerIndexesBySlot.get(blockSlot)?.get(proposerIndex);
    return knownRoot !== undefined && knownRoot !== blockRoot;
  }

  hasBlockRoot(blockSlot: Slot, proposerIndex: ValidatorIndex, blockRoot: RootHex): boolean {
    return this.signedBlockHeadersBySlot.get(blockSlot)?.get(proposerIndex)?.has(blockRoot) === true;
  }

  hasBlockSignature(
    blockSlot: Slot,
    proposerIndex: ValidatorIndex,
    blockRoot: RootHex,
    signature: Uint8Array
  ): boolean {
    const signedBlockHeader = this.signedBlockHeadersBySlot.get(blockSlot)?.get(proposerIndex)?.get(blockRoot);
    return signedBlockHeader !== undefined && byteArrayEquals(signedBlockHeader.signature, signature);
  }

  isEquivocating(blockSlot: Slot, proposerIndex: ValidatorIndex): boolean {
    return (
      (this.signedBlockHeadersBySlot.get(blockSlot)?.get(proposerIndex)?.size ?? 0) >=
      MIN_EQUIVOCATION_BLOCK_ROOTS_PER_PROPOSAL
    );
  }

  getConflictingBlockRoots(blockSlot: Slot, proposerIndex: ValidatorIndex, blockRoot: RootHex): RootHex[] {
    const signedBlockHeaderByRoot = this.signedBlockHeadersBySlot.get(blockSlot)?.get(proposerIndex);
    return signedBlockHeaderByRoot === undefined
      ? []
      : Array.from(signedBlockHeaderByRoot.keys()).filter((root) => root !== blockRoot);
  }

  /** Return the two signed block headers that establish an equivocation, or null if there is none */
  getEquivocationHeaders(
    blockSlot: Slot,
    proposerIndex: ValidatorIndex
  ): [SignedBeaconBlockHeader<ForkAll>, SignedBeaconBlockHeader<ForkAll>] | null {
    const signedBlockHeaderByRoot = this.signedBlockHeadersBySlot.get(blockSlot)?.get(proposerIndex);
    if (
      signedBlockHeaderByRoot === undefined ||
      signedBlockHeaderByRoot.size < MIN_EQUIVOCATION_BLOCK_ROOTS_PER_PROPOSAL
    ) {
      return null;
    }
    const [signedHeader1, signedHeader2] = signedBlockHeaderByRoot.values();
    return [signedHeader1, signedHeader2];
  }

  /** Record a block only after its proposer signature has been verified */
  observeBlockRoot(
    blockSlot: Slot,
    proposerIndex: ValidatorIndex,
    blockRoot: RootHex,
    signedBlockHeader: SignedBeaconBlockHeader<ForkAll>
  ): void {
    if (blockSlot < this.finalizedSlot) {
      throw Error(`blockSlot ${blockSlot} < finalizedSlot ${this.finalizedSlot}`);
    }

    const signedBlockHeaderByRoot = this.signedBlockHeadersBySlot.getOrDefault(blockSlot).getOrDefault(proposerIndex);
    if (
      signedBlockHeaderByRoot.size < MIN_EQUIVOCATION_BLOCK_ROOTS_PER_PROPOSAL &&
      !signedBlockHeaderByRoot.has(blockRoot)
    ) {
      signedBlockHeaderByRoot.set(blockRoot, signedBlockHeader);
    }
  }

  /** Mark a block as known from gossip or another block import path */
  add(blockSlot: Slot, proposerIndex: ValidatorIndex, blockRoot: RootHex): void {
    if (blockSlot < this.finalizedSlot) {
      throw Error(`blockSlot ${blockSlot} < finalizedSlot ${this.finalizedSlot}`);
    }

    this.proposerIndexesBySlot.getOrDefault(blockSlot).set(proposerIndex, blockRoot);
  }

  prune(finalizedSlot: Slot): void {
    this.finalizedSlot = finalizedSlot;
    for (const slot of this.proposerIndexesBySlot.keys()) {
      if (slot < finalizedSlot) {
        this.proposerIndexesBySlot.delete(slot);
      }
    }
    for (const slot of this.signedBlockHeadersBySlot.keys()) {
      if (slot < finalizedSlot) {
        this.signedBlockHeadersBySlot.delete(slot);
      }
    }
  }

  seenAtEpoch(epoch: Epoch, index: ValidatorIndex): boolean {
    const fromSlot = computeStartSlotAtEpoch(epoch);
    const toSlot = computeStartSlotAtEpoch(epoch + 1);

    for (let slot = fromSlot; slot < toSlot; slot++) {
      if (this.proposerIndexesBySlot.get(slot)?.has(index) === true) {
        return true;
      }
    }

    return false;
  }
}
