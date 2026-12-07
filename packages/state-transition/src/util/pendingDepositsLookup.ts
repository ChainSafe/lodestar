import {BeaconConfig} from "@lodestar/config";
import {PubkeyHex, electra} from "@lodestar/types";
import {isValidDepositSignature} from "../block/processDeposit.js";
import {BuilderDepositSignatureCache} from "../cache/builderDepositSignatureCache.js";

type PendingDepositsValidation = {
  hasValidSignature: boolean;
  validatedCount: number;
};

/**
 * Tracks deposits retained during the Fulu-to-Gloas upgrade. Builder onboarding consults
 * this lookup when an invalid builder deposit could still top up a pending validator.
 */
export class PendingDepositsLookup {
  private signaturesFromCache = 0;
  private signaturesVerified = 0;

  private constructor(
    private readonly depositsByPubkey: Map<PubkeyHex, electra.PendingDeposit[]>,
    private readonly validationCache: Map<PubkeyHex, PendingDepositsValidation>
  ) {}

  /** Build an empty lookup for a sequence that will be populated incrementally. */
  static buildEmpty(): PendingDepositsLookup {
    return new PendingDepositsLookup(new Map(), new Map());
  }

  /**
   * Append a pending deposit to the represented sequence, keyed by its (precomputed) `pubkeyHex`.
   */
  add(pendingDeposit: electra.PendingDeposit, pubkeyHex: PubkeyHex): void {
    const existing = this.depositsByPubkey.get(pubkeyHex);
    if (existing) {
      existing.push(pendingDeposit);
    } else {
      this.depositsByPubkey.set(pubkeyHex, [pendingDeposit]);
    }
  }

  /**
   * Gloas builder onboarding includes these checks on earlier deposits with the same pubkey
   * in its signature totals. Cache misses require BLS verification during the fork transition.
   */
  get signatureChecks(): {fromCache: number; verified: number} {
    return {fromCache: this.signaturesFromCache, verified: this.signaturesVerified};
  }

  /**
   * Returns true once a retained deposit for this pubkey has a valid signature.
   * After a miss, the next call checks only deposits added since the last lookup.
   */
  hasPendingValidator(config: BeaconConfig, pubkeyHex: PubkeyHex, cache: BuilderDepositSignatureCache): boolean {
    const validation = this.validationCache.get(pubkeyHex);
    if (validation?.hasValidSignature === true) {
      return true;
    }

    const deposits = this.depositsByPubkey.get(pubkeyHex);
    if (deposits === undefined) {
      return false;
    }

    // hasValidSignature is false or undefined; resume from the last validatedCount so
    // previously-checked invalid deposits are not re-verified.
    const startIndex = validation?.validatedCount ?? 0;
    if (startIndex === deposits.length) {
      // Nothing new to check; the cached false result still holds.
      return false;
    }

    for (let i = startIndex; i < deposits.length; i++) {
      const deposit = deposits[i];
      const cached = cache.getSignatureValidity(deposit);
      if (cached === null) {
        this.signaturesVerified++;
      } else {
        this.signaturesFromCache++;
      }
      const isValid =
        cached ??
        isValidDepositSignature(
          config,
          deposit.pubkey,
          deposit.withdrawalCredentials,
          deposit.amount,
          deposit.signature
        );
      if (isValid) {
        this.validationCache.set(pubkeyHex, {hasValidSignature: true, validatedCount: i + 1});
        return true;
      }
    }

    this.validationCache.set(pubkeyHex, {hasValidSignature: false, validatedCount: deposits.length});
    return false;
  }
}
