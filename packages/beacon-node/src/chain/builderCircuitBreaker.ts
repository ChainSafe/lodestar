import {ChainForkConfig} from "@lodestar/config";
import {IForkChoice, ProtoBlock} from "@lodestar/fork-choice";
import {
  BUILDER_INDEX_SELF_BUILD,
  BUILDER_PAYMENT_THRESHOLD_DENOMINATOR,
  BUILDER_PAYMENT_THRESHOLD_NUMERATOR,
  EFFECTIVE_BALANCE_INCREMENT,
  SLOTS_PER_EPOCH,
} from "@lodestar/params";
import {BuilderIndex, RootHex, Slot} from "@lodestar/types";
import {Logger} from "@lodestar/utils";
import {getFaultInspectionParams} from "../execution/builder/http.js";
import {Metrics} from "../metrics/index.js";
import {IClock} from "../util/clock.js";
import {PayloadEnvelopeInputSource} from "./blocks/payloadEnvelopeInput/index.js";
import {ExecutionPayloadBidPool} from "./opPools/executionPayloadBidPool.js";
import {OpPool} from "./opPools/opPool.js";
import {SeenBlockProposers} from "./seenCache/seenBlockProposers.js";
import {SeenExecutionPayloadBids} from "./seenCache/seenExecutionPayloadBids.js";
import {SeenPayloadEnvelopeInput} from "./seenCache/seenPayloadEnvelopeInput.js";

export type BuilderCircuitBreakerOpts = {
  faultInspectionWindow?: number;
  allowedFaults?: number;
  /** Length in slots of a builder's first ban, 0 disables builder bans */
  builderBanSlots?: number;
};

export type BuilderCircuitBreakerModules = {
  config: ChainForkConfig;
  clock: IClock;
  forkChoice: IForkChoice;
  seenPayloadEnvelopeInputCache: SeenPayloadEnvelopeInput;
  executionPayloadBidPool: ExecutionPayloadBidPool;
  seenExecutionPayloadBids: SeenExecutionPayloadBids;
  seenBlockProposers: SeenBlockProposers;
  opPool: OpPool;
  logger: Logger;
  metrics: Metrics | null;
};

export enum BuilderBanReason {
  missedReveal = "missed_reveal",
  blobDataUnavailable = "blob_data_unavailable",
  invalidPayload = "invalid_payload",
}

/** Outcome of checking whether the builder of the previous slot's block delivered its payload */
export enum PayloadCheckResult {
  delivered = "delivered",
  noPayloadInput = "no_payload_input",
  lateBlock = "late_block",
  proposerEquivocation = "proposer_equivocation",
  ptcNotAbsent = "ptc_not_absent",
  belowQuorum = "below_quorum",
  charged = "charged",
}

type BuilderBan = {
  /** Offenses counted towards the ban length */
  offenses: number;
  /** First slot at which the builder is no longer banned */
  bannedUntilSlot: Slot;
  lastOffenseSlot: Slot;
};

/** Four observations is the minimum useful recovery sample for the default ~25% fault budget */
const MIN_BLOCKS_TO_DEACTIVATE = 4;

/**
 * Post-gloas circuit breaker for builder bids. The beacon block is produced by the proposer
 * regardless of bid source, so missed blocks are not a useful builder health signal. Instead
 * count canonical blocks selected as EMPTY. Activate when the proportion of EMPTY blocks exceeds
 * the fault budget, and resume selecting builder bids only when the observed blocks are within
 * budget and meet the minimum recovery sample size.
 *
 * In addition, a builder is banned if it did not deliver its payload and blob data on time for a timely block
 * whose attestations of its own slot reached the builder payment quorum, or if it delivered an invalid payload.
 * Its bids are ignored on gossip and not selected for block production until the ban expires. Each offense
 * doubles the ban length. A timely delivery that was imported and that the PTC voted present with its blob data
 * resets the offense count without lifting the current ban.
 */
export class BuilderCircuitBreaker {
  readonly faultInspectionWindow: number;
  readonly allowedFaults: number;
  readonly banSlots: number;
  /**
   * Bans are capped at half of `MIN_BUILDER_WITHDRAWABILITY_DELAY`, and offenses only count together if less than
   * the cap after the previous ban ended. A builder index can only be reused by a new builder once the previous one
   * exited and the delay passed, so neither a ban nor the offense count ever applies to another builder.
   */
  readonly maxBanSlots: number;

  private active = false;
  private lastUpdatedSlot = -1;
  private readonly bans = new Map<BuilderIndex, BuilderBan>();
  /** Offending block roots and their slots, a block is only charged once */
  private readonly chargedRoots = new Map<RootHex, Slot>();
  private lastCountedCheck: {blockRoot: RootHex; result: PayloadCheckResult} | null = null;

  constructor(
    opts: BuilderCircuitBreakerOpts,
    private readonly modules: BuilderCircuitBreakerModules
  ) {
    const {faultInspectionWindow, allowedFaults} = getFaultInspectionParams(opts);
    this.faultInspectionWindow = faultInspectionWindow;
    this.allowedFaults = allowedFaults;
    this.maxBanSlots = Math.floor(modules.config.MIN_BUILDER_WITHDRAWABILITY_DELAY / 2) * SLOTS_PER_EPOCH;
    this.banSlots = Math.min(opts.builderBanSlots ?? SLOTS_PER_EPOCH, this.maxBanSlots);
    this.modules.logger.info("Builder circuit breaker initialized", {
      faultInspectionWindow,
      allowedFaults,
      banSlots: this.banSlots,
      maxBanSlots: this.maxBanSlots,
    });
  }

  /** State as of the last update, unlike `isActive` this does not update it */
  isCurrentlyActive(): boolean {
    return this.active;
  }

  /** Whether builder bids must be ignored for a block produced at clockSlot */
  isActive(clockSlot: Slot, head: ProtoBlock): boolean {
    this.update(clockSlot, head);
    return this.active;
  }

  update(clockSlot: Slot, head: ProtoBlock): void {
    if (clockSlot <= this.lastUpdatedSlot) {
      return;
    }
    this.lastUpdatedSlot = clockSlot;

    // Exclude clockSlot itself, its payload status may still be unresolved
    const {full, empty} = this.modules.forkChoice.getCanonicalPayloadCounts(
      Math.max(clockSlot - this.faultInspectionWindow, 0),
      clockSlot - 1,
      head
    );
    const canonicalBlocks = full + empty;

    const wasActive = this.active;
    // Scale the fault budget by canonical blocks so sparse windows still trigger on high EMPTY rates
    const exceedsFaultBudget = empty * this.faultInspectionWindow > this.allowedFaults * canonicalBlocks;
    if (exceedsFaultBudget) {
      this.active = true;
    } else if (canonicalBlocks >= MIN_BLOCKS_TO_DEACTIVATE) {
      // Require a minimum sample within the fault budget before accepting builder bids again
      this.active = false;
    }

    this.modules.metrics?.builderCircuitBreaker.active.set(this.active ? 1 : 0);
    this.modules.metrics?.builderCircuitBreaker.canonicalBlocks.set(canonicalBlocks);
    this.modules.metrics?.builderCircuitBreaker.fullBlocks.set(full);
    this.modules.metrics?.builderCircuitBreaker.emptyBlocks.set(empty);

    const logCtx = {
      clockSlot,
      canonicalBlocks,
      full,
      empty,
      faultInspectionWindow: this.faultInspectionWindow,
      allowedFaults: this.allowedFaults,
    };
    if (this.active !== wasActive) {
      if (this.active) {
        this.modules.logger.warn("Builder circuit breaker activated, ignoring builder bids", logCtx);
      } else {
        this.modules.logger.info("Builder circuit breaker deactivated", logCtx);
      }
    } else {
      this.modules.logger.verbose("Builder circuit breaker status", {active: this.active, ...logCtx});
    }
  }

  /** Whether bids of the builder must be ignored for a block at slot */
  isBuilderBanned(builderIndex: BuilderIndex, slot: Slot): boolean {
    const ban = this.bans.get(builderIndex);
    return ban !== undefined && slot < ban.bannedUntilSlot;
  }

  /**
   * Check whether the builder of the canonical block at `clockSlot - 1` delivered its payload. Must be called
   * after the head was recomputed during clockSlot: votes of the block's slot are applied by then, while votes
   * of clockSlot are still queued, so the block's attestation score only holds the support of its own slot.
   */
  updateBans(clockSlot: Slot): void {
    if (this.banSlots === 0) {
      return;
    }
    this.prune(clockSlot);

    const {config, clock, forkChoice, seenPayloadEnvelopeInputCache, seenBlockProposers, opPool, logger} = this.modules;
    if (forkChoice.getTime() !== clockSlot) {
      return;
    }

    const slot = clockSlot - 1;
    const block = forkChoice.getCanonicalBlockClosestLteSlot(slot);
    if (block === null || block.slot !== slot || this.chargedRoots.has(block.blockRoot)) {
      return;
    }
    const payloadInput = seenPayloadEnvelopeInputCache.get(block.blockRoot);
    if (payloadInput === undefined) {
      this.countPayloadCheck(block.blockRoot, PayloadCheckResult.noPayloadInput);
      logger.debug("Builder not checked, payload input of block is not cached", {slot, blockRoot: block.blockRoot});
      return;
    }
    const builderIndex = payloadInput.getBuilderIndex();
    if (builderIndex === BUILDER_INDEX_SELF_BUILD) {
      return;
    }

    const logCtx = {slot, blockRoot: block.blockRoot, builderIndex};
    const ptcQuorum = forkChoice.getPtcQuorum(block.blockRoot);
    // Without its blob data the payload cannot be imported, the slot ends EMPTY as if it was withheld
    const dataWithheld = ptcQuorum?.blobDataAvailable === false;
    if (payloadInput.hasPayloadEnvelope() && !dataWithheld) {
      const {source, seenTimestampSec} = payloadInput.getPayloadEnvelopeSource();
      // Same cutoff as the payload attestation of this node
      const payloadDueSec = config.getPayloadDueMs(config.getForkName(slot)) / 1000;
      const seenSec = clock.secFromSlot(slot, seenTimestampSec);
      // Only gossip and API record when the envelope arrived. An envelope a peer served on request does not show
      // that the builder broadcast it, the PTC decides below
      const arrivalKnown = source === PayloadEnvelopeInputSource.gossip || source === PayloadEnvelopeInputSource.api;
      if (arrivalKnown && seenSec < payloadDueSec) {
        // An invalid payload is charged within its slot, so a later offense may be recorded already. The count is
        // only reset for a payload that was imported and that a PTC majority voted present with its blob data, else
        // it may still turn out invalid or did not reach the network in time
        const ban = this.bans.get(builderIndex);
        if (
          ban !== undefined &&
          slot > ban.lastOffenseSlot &&
          forkChoice.hasPayloadHexUnsafe(block.blockRoot) &&
          ptcQuorum?.payloadPresent === true &&
          ptcQuorum.blobDataAvailable === true
        ) {
          ban.offenses = 0;
        }
        this.countPayloadCheck(block.blockRoot, PayloadCheckResult.delivered);
        logger.debug("Builder delivered payload on time", {...logCtx, seenSec});
        return;
      }
    }

    // An honest builder may withhold the payload of a block that was late or not the head
    if (!block.timeliness || !block.importedTimely) {
      this.countPayloadCheck(block.blockRoot, PayloadCheckResult.lateBlock);
      logger.debug("Builder not charged for missing payload, block was late", {
        ...logCtx,
        timeliness: block.timeliness,
        importedTimely: block.importedTimely,
      });
      return;
    }
    // A conflicting block that is not in fork choice is still a reason to withhold, the beacon node refuses to
    // publish the envelope
    if (
      forkChoice.isProposerEquivocation(block) ||
      seenBlockProposers.isEquivocating(slot, block.proposerIndex) ||
      opPool.hasSeenProposerSlashing(block.proposerIndex)
    ) {
      this.countPayloadCheck(block.blockRoot, PayloadCheckResult.proposerEquivocation);
      logger.debug("Builder not charged for missing payload, proposer equivocated", {
        ...logCtx,
        proposerIndex: block.proposerIndex,
      });
      return;
    }
    if (ptcQuorum?.payloadPresent !== false && !dataWithheld) {
      this.countPayloadCheck(block.blockRoot, PayloadCheckResult.ptcNotAbsent);
      logger.debug(
        "Builder not charged, no PTC majority voted its payload absent or its blob data unavailable",
        logCtx
      );
      return;
    }
    const {attestationScore} = forkChoice.getAncestor(block.blockRoot, slot);
    const quorum = this.getBuilderPaymentQuorum();
    if (attestationScore < quorum) {
      this.countPayloadCheck(block.blockRoot, PayloadCheckResult.belowQuorum);
      logger.debug("Builder not charged for missing payload, block below payment quorum", {
        ...logCtx,
        attestationScore,
        quorum,
      });
      return;
    }

    this.countPayloadCheck(block.blockRoot, PayloadCheckResult.charged);
    const reason =
      ptcQuorum?.payloadPresent === false ? BuilderBanReason.missedReveal : BuilderBanReason.blobDataUnavailable;
    this.banBuilder(builderIndex, slot, block.blockRoot, reason, {attestationScore, quorum});
  }

  /** A block is checked again after producing a block in the same slot, only count it twice if the result changed */
  private countPayloadCheck(blockRoot: RootHex, result: PayloadCheckResult): void {
    if (this.lastCountedCheck?.blockRoot === blockRoot && this.lastCountedCheck.result === result) {
      return;
    }
    this.lastCountedCheck = {blockRoot, result};
    this.modules.metrics?.builderCircuitBreaker.payloadChecks.inc({result});
  }

  /**
   * Ban a builder for the block at `slot`. The ban is counted from the offending slot and doubles with each offense
   * up to `maxBanSlots`, its bids are removed from the pool.
   */
  banBuilder(
    builderIndex: BuilderIndex,
    slot: Slot,
    blockRoot: RootHex,
    reason: BuilderBanReason,
    logCtx: Record<string, bigint> = {}
  ): void {
    if (this.banSlots === 0 || builderIndex === BUILDER_INDEX_SELF_BUILD || this.chargedRoots.has(blockRoot)) {
      return;
    }
    const {clock, executionPayloadBidPool, seenExecutionPayloadBids, logger, metrics} = this.modules;
    // An invalid payload is charged within its slot, a delivery in the previous slot must reset the count first
    if (reason === BuilderBanReason.invalidPayload && slot === clock.currentSlot) {
      this.updateBans(slot);
    }

    const ban = this.bans.get(builderIndex);
    const offenses = ban !== undefined && slot - ban.bannedUntilSlot < this.maxBanSlots ? ban.offenses + 1 : 1;
    const banLength = Math.min(this.banSlots * 2 ** (offenses - 1), this.maxBanSlots);
    const bannedUntilSlot = Math.max(ban?.bannedUntilSlot ?? 0, slot + banLength);
    if (bannedUntilSlot <= clock.currentSlot) {
      return;
    }

    this.chargedRoots.set(blockRoot, slot);
    this.bans.set(builderIndex, {
      offenses,
      bannedUntilSlot,
      lastOffenseSlot: Math.max(ban?.lastOffenseSlot ?? slot, slot),
    });

    // Drop the bids of the builder and lower the highest bid value, other bids can then be accepted again
    for (const branch of executionPayloadBidPool.removeBuilderBids(builderIndex)) {
      const {slot: bidSlot, parentBlockHash, parentBlockRoot} = branch;
      const bestBid = executionPayloadBidPool.getBestBid(bidSlot, parentBlockHash, parentBlockRoot);
      seenExecutionPayloadBids.setHighestValue(
        bidSlot,
        parentBlockHash,
        parentBlockRoot,
        bestBid?.signedBid.message.value
      );
    }

    metrics?.builderCircuitBreaker.bans.inc({reason});
    metrics?.builderCircuitBreaker.bannedBuilders.set(this.countBannedBuilders(clock.currentSlot));
    logger.warn("Builder banned", {builderIndex, slot, blockRoot, reason, offenses, bannedUntilSlot, ...logCtx});
  }

  private getBuilderPaymentQuorum(): bigint {
    const perSlotBalance =
      (BigInt(this.modules.forkChoice.getJustifiedTotalBalanceIncrements()) * BigInt(EFFECTIVE_BALANCE_INCREMENT)) /
      BigInt(SLOTS_PER_EPOCH);
    return (
      (perSlotBalance * BigInt(BUILDER_PAYMENT_THRESHOLD_NUMERATOR)) / BigInt(BUILDER_PAYMENT_THRESHOLD_DENOMINATOR)
    );
  }

  private prune(clockSlot: Slot): void {
    for (const [builderIndex, ban] of this.bans) {
      // Keep an expired ban while a new offense would still continue its offense count. One slot longer than
      // maxBanSlots, as the offense of the previous slot is only charged after this prune
      if (
        ban.bannedUntilSlot <= clockSlot &&
        (ban.offenses === 0 || clockSlot - ban.bannedUntilSlot > this.maxBanSlots)
      ) {
        this.bans.delete(builderIndex);
      }
    }
    for (const [blockRoot, slot] of this.chargedRoots) {
      if (clockSlot - slot >= this.maxBanSlots) {
        this.chargedRoots.delete(blockRoot);
      }
    }
    this.modules.metrics?.builderCircuitBreaker.bannedBuilders.set(this.countBannedBuilders(clockSlot));
  }

  private countBannedBuilders(slot: Slot): number {
    let count = 0;
    for (const ban of this.bans.values()) {
      if (slot < ban.bannedUntilSlot) count++;
    }
    return count;
  }
}
