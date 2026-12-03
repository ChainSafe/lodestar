import {BLSPubkey, Slot} from "@lodestar/types";
import {defer, toPubkeyHex} from "@lodestar/utils";
import {SlashingProtectionBlock} from "../types.js";
import {ZERO_ROOT, isEqualNonZeroRoot, isEqualRoot} from "../utils.js";
import {BlockBySlotRepository} from "./blockBySlotRepository.js";
import {BlockLowerBoundRepository} from "./blockLowerBoundRepository.js";
import {InvalidBlockError, InvalidBlockErrorCode} from "./errors.js";

export {BlockBySlotRepository, BlockLowerBoundRepository, InvalidBlockError, InvalidBlockErrorCode};

enum SafeStatus {
  SAME_DATA = "SAFE_STATUS_SAME_DATA",
  OK = "SAFE_STATUS_OK",
}

export class SlashingProtectionBlockService {
  private blockBySlot: BlockBySlotRepository;
  private blockLowerBound: BlockLowerBoundRepository;
  private readonly pendingProposals = new Map<string, Promise<void>>();

  constructor(blockBySlot: BlockBySlotRepository, blockLowerBound: BlockLowerBoundRepository) {
    this.blockBySlot = blockBySlot;
    this.blockLowerBound = blockLowerBound;
  }

  /**
   * Check a block proposal for slash safety, and if it is safe, record it in the database.
   * This is the safe, externally-callable interface for checking block proposals.
   */
  async checkAndInsertBlockProposal(pubkey: BLSPubkey, block: SlashingProtectionBlock): Promise<void> {
    const pubkeyHex = toPubkeyHex(pubkey);
    const previous = this.pendingProposals.get(pubkeyHex);
    const {promise, resolve} = defer<void>();
    this.pendingProposals.set(pubkeyHex, promise);

    try {
      if (previous !== undefined) {
        await previous;
      }
      const safeStatus = await this.checkBlockProposal(pubkey, block);

      if (safeStatus !== SafeStatus.SAME_DATA) {
        await this.insertBlockProposal(pubkey, block);
      }
    } finally {
      resolve();
      if (this.pendingProposals.get(pubkeyHex) === promise) {
        this.pendingProposals.delete(pubkeyHex);
      }
    }

    // TODO: Implement safe clean-up of stored blocks
  }

  /**
   * Check a block proposal from `pubKey` for slash safety.
   */
  async checkBlockProposal(pubkey: BLSPubkey, block: SlashingProtectionBlock): Promise<SafeStatus> {
    // Double proposal
    const sameSlotBlock = await this.blockBySlot.get(pubkey, block.slot);
    if (sameSlotBlock && block.slot === sameSlotBlock.slot) {
      // Interchange format allows for blocks without signing_root, then assume root is equal
      if (isEqualNonZeroRoot(sameSlotBlock.signingRoot, block.signingRoot)) {
        return SafeStatus.SAME_DATA;
      }

      throw new InvalidBlockError({
        code: InvalidBlockErrorCode.DOUBLE_BLOCK_PROPOSAL,
        block,
        block2: sameSlotBlock,
      });
    }

    // Refuse to sign any block with slot <= min(b.slot for b in data.signed_blocks if b.pubkey == proposer_pubkey),
    // except if it is a repeat signing as determined by the signing_root.
    // (spec v4, Slashing Protection Database Interchange Format)
    const minSlot = await this.getMinSlot(pubkey);
    if (minSlot !== null && block.slot <= minSlot) {
      throw new InvalidBlockError({
        code: InvalidBlockErrorCode.SLOT_LESS_THAN_LOWER_BOUND,
        slot: block.slot,
        minSlot,
      });
    }

    return SafeStatus.OK;
  }

  /**
   * Insert a block proposal into the slashing database
   * This should *only* be called in the same (exclusive) transaction as `checkBlockProposal`
   * so that the check isn't invalidated by a concurrent mutation
   */
  async insertBlockProposal(pubkey: BLSPubkey, block: SlashingProtectionBlock): Promise<void> {
    await this.blockBySlot.set(pubkey, [block]);
  }

  /**
   * Interchange import / export functionality
   */
  async importBlocks(pubkey: BLSPubkey, blocks: SlashingProtectionBlock[]): Promise<void> {
    const pubkeyHex = toPubkeyHex(pubkey);
    const previous = this.pendingProposals.get(pubkeyHex);
    const {promise, resolve} = defer<void>();
    this.pendingProposals.set(pubkeyHex, promise);

    try {
      if (previous !== undefined) {
        await previous;
      }
      // Never lower the slot lower bound, an import must not allow slots that are already refused
      if (blocks.length > 0) {
        const minImportedSlot = blocks.reduce((slot, block) => Math.min(slot, block.slot), blocks[0].slot);
        const currentMinSlot = await this.getMinSlot(pubkey);
        await this.blockLowerBound.set(pubkey, Math.max(minImportedSlot, currentMinSlot ?? 0));
      }

      // Never replace a recorded block with a different signing root, a zero root refuses any block at that slot
      const blocksBySlot = new Map<Slot, SlashingProtectionBlock>();
      for (const block of blocks) {
        const prevBlock = blocksBySlot.get(block.slot) ?? (await this.blockBySlot.get(pubkey, block.slot));
        if (prevBlock === null || isEqualRoot(prevBlock.signingRoot, block.signingRoot)) {
          blocksBySlot.set(block.slot, block);
        } else {
          blocksBySlot.set(block.slot, {slot: block.slot, signingRoot: ZERO_ROOT});
        }
      }
      await this.blockBySlot.set(pubkey, Array.from(blocksBySlot.values()));
    } finally {
      resolve();
      if (this.pendingProposals.get(pubkeyHex) === promise) {
        this.pendingProposals.delete(pubkeyHex);
      }
    }
  }

  /**
   * Interchange import / export functionality
   */
  async exportBlocks(pubkey: BLSPubkey): Promise<SlashingProtectionBlock[]> {
    return this.blockBySlot.getAll(pubkey);
  }

  async listPubkeys(): Promise<BLSPubkey[]> {
    return this.blockBySlot.listPubkeys();
  }

  private async getMinSlot(pubkey: BLSPubkey): Promise<Slot | null> {
    const minBlock = await this.blockBySlot.getFirst(pubkey);
    const lowerBound = await this.blockLowerBound.get(pubkey);
    if (minBlock === null) return lowerBound;
    return lowerBound === null ? minBlock.slot : Math.max(minBlock.slot, lowerBound);
  }
}
