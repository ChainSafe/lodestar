import {BLSPubkey, Epoch} from "@lodestar/types";
import {defer, toPubkeyHex} from "@lodestar/utils";
import {MinMaxSurround, SurroundAttestationError, SurroundAttestationErrorCode} from "../minMaxSurround/index.js";
import {SlashingProtectionAttestation} from "../types.js";
import {ZERO_ROOT, isEqualNonZeroRoot, isEqualRoot, minEpoch} from "../utils.js";
import {AttestationByTargetRepository} from "./attestationByTargetRepository.js";
import {AttestationLowerBoundRepository} from "./attestationLowerBoundRepository.js";
import {InvalidAttestationError, InvalidAttestationErrorCode} from "./errors.js";

export {
  AttestationByTargetRepository,
  AttestationLowerBoundRepository,
  InvalidAttestationError,
  InvalidAttestationErrorCode,
};

enum SafeStatus {
  SAME_DATA = "SAFE_STATUS_SAME_DATA",
  OK = "SAFE_STATUS_OK",
}

export class SlashingProtectionAttestationService {
  private attestationByTarget: AttestationByTargetRepository;
  private attestationLowerBound: AttestationLowerBoundRepository;
  private minMaxSurround: MinMaxSurround;
  private readonly pendingAttestations = new Map<string, Promise<void>>();

  constructor(
    signedAttestationDb: AttestationByTargetRepository,
    attestationLowerBound: AttestationLowerBoundRepository,
    minMaxSurround: MinMaxSurround
  ) {
    this.attestationByTarget = signedAttestationDb;
    this.attestationLowerBound = attestationLowerBound;
    this.minMaxSurround = minMaxSurround;
  }

  /**
   * Check an attestation for slash safety, and if it is safe, record it in the database
   * This is the safe, externally-callable interface for checking attestations
   */
  async checkAndInsertAttestation(pubKey: BLSPubkey, attestation: SlashingProtectionAttestation): Promise<void> {
    const pubkeyHex = toPubkeyHex(pubKey);
    const previous = this.pendingAttestations.get(pubkeyHex);
    const {promise, resolve} = defer<void>();
    this.pendingAttestations.set(pubkeyHex, promise);

    try {
      if (previous !== undefined) {
        await previous;
      }
      const safeStatus = await this.checkAttestation(pubKey, attestation);

      if (safeStatus !== SafeStatus.SAME_DATA) {
        await this.insertAttestation(pubKey, attestation);
      }
    } finally {
      resolve();
      if (this.pendingAttestations.get(pubkeyHex) === promise) {
        this.pendingAttestations.delete(pubkeyHex);
      }
    }

    // TODO: Implement safe clean-up of stored attestations
  }

  /**
   * Check an attestation from `pubKey` for slash safety.
   */
  async checkAttestation(pubKey: BLSPubkey, attestation: SlashingProtectionAttestation): Promise<SafeStatus> {
    // Although it's not required to avoid slashing, we disallow attestations
    // which are obviously invalid by virtue of their source epoch exceeding their target.
    if (attestation.sourceEpoch > attestation.targetEpoch) {
      throw new InvalidAttestationError({code: InvalidAttestationErrorCode.SOURCE_EXCEEDS_TARGET});
    }

    const latestAtt = await this.attestationByTarget.getLatest(pubKey);

    // Check for a double vote. Namely, an existing attestation with the same target epoch,
    // and a different signing root. No db read needed if the latest attestation has a lower target epoch.
    let sameTargetAtt: SlashingProtectionAttestation | null = null;
    if (latestAtt && latestAtt.targetEpoch === attestation.targetEpoch) {
      sameTargetAtt = latestAtt;
    } else if (latestAtt && latestAtt.targetEpoch > attestation.targetEpoch) {
      sameTargetAtt = await this.attestationByTarget.get(pubKey, attestation.targetEpoch);
    }
    if (sameTargetAtt) {
      // Interchange format allows for attestations without signing_root, then assume root is equal
      if (isEqualNonZeroRoot(sameTargetAtt.signingRoot, attestation.signingRoot)) {
        return SafeStatus.SAME_DATA;
      }
      throw new InvalidAttestationError({
        code: InvalidAttestationErrorCode.DOUBLE_VOTE,
        attestation: attestation,
        prev: sameTargetAtt,
      });
    }

    // Min-span entries only exist within the lookback window below each recorded source epoch, a surround vote
    // with an older source epoch is undetectable by min-max surround and must be rejected outright. Recorded
    // attestations are surround-free, so the latest one has the highest source epoch and the widest window.
    if (latestAtt) {
      const minSourceEpoch = this.minMaxSurround.minSpanCoverageStart(latestAtt.sourceEpoch);
      if (attestation.sourceEpoch < minSourceEpoch) {
        throw new InvalidAttestationError({
          code: InvalidAttestationErrorCode.SOURCE_BELOW_MIN_SPAN_LOOKBACK,
          sourceEpoch: attestation.sourceEpoch,
          minSourceEpoch,
        });
      }
    }

    // Check for a surround vote
    try {
      await this.minMaxSurround.assertNoSurround(pubKey, attestation);
    } catch (e) {
      if (e instanceof SurroundAttestationError) {
        const prev = await this.attestationByTarget.get(pubKey, e.type.attestation2Target).catch(() => null);
        switch (e.type.code) {
          case SurroundAttestationErrorCode.IS_SURROUNDING:
            throw new InvalidAttestationError({
              code: InvalidAttestationErrorCode.NEW_SURROUNDS_PREV,
              attestation,
              prev,
            });
          case SurroundAttestationErrorCode.IS_SURROUNDED:
            throw new InvalidAttestationError({
              code: InvalidAttestationErrorCode.PREV_SURROUNDS_NEW,
              attestation,
              prev,
            });
        }
      }
      throw e;
    }

    // Refuse to sign any attestation with:
    // - source.epoch < min(att.source_epoch for att in data.signed_attestations if att.pubkey == attester_pubkey), OR
    // - target_epoch <= min(att.target_epoch for att in data.signed_attestations if att.pubkey == attester_pubkey)
    // (spec v4, Slashing Protection Database Interchange Format)
    const attestationLowerBound = await this.attestationLowerBound.get(pubKey);
    if (attestationLowerBound) {
      const {minSourceEpoch, minTargetEpoch} = attestationLowerBound;
      if (attestation.sourceEpoch < minSourceEpoch) {
        throw new InvalidAttestationError({
          code: InvalidAttestationErrorCode.SOURCE_LESS_THAN_LOWER_BOUND,
          sourceEpoch: attestation.sourceEpoch,
          minSourceEpoch,
        });
      }

      if (attestation.targetEpoch <= minTargetEpoch) {
        throw new InvalidAttestationError({
          code: InvalidAttestationErrorCode.TARGET_LESS_THAN_OR_EQ_LOWER_BOUND,
          targetEpoch: attestation.targetEpoch,
          minTargetEpoch,
        });
      }
    }

    return SafeStatus.OK;
  }

  /**
   * Insert an attestation into the slashing database
   * This should *only* be called in the same (exclusive) transaction as `checkAttestation`
   * so that the check isn't invalidated by a concurrent mutation
   */
  async insertAttestation(pubKey: BLSPubkey, attestation: SlashingProtectionAttestation): Promise<void> {
    await this.attestationByTarget.set(pubKey, [attestation]);
    await this.minMaxSurround.insertAttestation(pubKey, attestation);
  }

  /**
   * Retrieve an attestation from the slashing protection database for a given `pubkey` and `epoch`
   */
  async getAttestationForEpoch(pubkey: BLSPubkey, epoch: Epoch): Promise<SlashingProtectionAttestation | null> {
    return this.attestationByTarget.get(pubkey, epoch);
  }

  /**
   * Interchange import / export functionality
   */
  async importAttestations(pubkey: BLSPubkey, attestations: SlashingProtectionAttestation[]): Promise<void> {
    const pubkeyHex = toPubkeyHex(pubkey);
    const previous = this.pendingAttestations.get(pubkeyHex);
    const {promise, resolve} = defer<void>();
    this.pendingAttestations.set(pubkeyHex, promise);

    try {
      if (previous !== undefined) {
        await previous;
      }
      // Min-max surround misses a surround vote beyond its lookback, require the highest target attestation to
      // have the highest source epoch as `checkAttestation` relies on it
      let latestAtt = await this.attestationByTarget.getLatest(pubkey);
      let maxSourceAtt = latestAtt;
      for (const attestation of attestations) {
        if (latestAtt === null || attestation.targetEpoch >= latestAtt.targetEpoch) {
          latestAtt = attestation;
        }
        if (maxSourceAtt === null || attestation.sourceEpoch > maxSourceAtt.sourceEpoch) {
          maxSourceAtt = attestation;
        }
      }
      if (latestAtt && maxSourceAtt && latestAtt.sourceEpoch < maxSourceAtt.sourceEpoch) {
        throw new InvalidAttestationError({
          code: InvalidAttestationErrorCode.NEW_SURROUNDS_PREV,
          attestation: latestAtt,
          prev: maxSourceAtt,
        });
      }

      // Never replace a recorded attestation with a different source or signing root, a zero root refuses any attestation
      // with that target. The highest source epoch is kept as the latest attestation must have it, see above.
      const attestationsByTarget = new Map<Epoch, SlashingProtectionAttestation>();
      for (const attestation of attestations) {
        const {sourceEpoch, targetEpoch, signingRoot} = attestation;
        const prevAtt =
          attestationsByTarget.get(targetEpoch) ?? (await this.attestationByTarget.get(pubkey, targetEpoch));
        if (
          prevAtt === null ||
          (prevAtt.sourceEpoch === sourceEpoch && isEqualRoot(prevAtt.signingRoot, signingRoot))
        ) {
          attestationsByTarget.set(targetEpoch, attestation);
        } else {
          attestationsByTarget.set(targetEpoch, {
            sourceEpoch: Math.max(prevAtt.sourceEpoch, sourceEpoch),
            targetEpoch,
            signingRoot: ZERO_ROOT,
          });
        }
      }
      await this.attestationByTarget.set(pubkey, Array.from(attestationsByTarget.values()));

      // Pre-compute spans for all attestations
      for (const attestation of attestations) {
        await this.minMaxSurround.insertAttestation(pubkey, attestation);
      }

      // Pre-compute and store lower-bound, never lowering an existing one
      const minSourceEpoch = minEpoch(attestations.map((attestation) => attestation.sourceEpoch));
      const minTargetEpoch = minEpoch(attestations.map((attestation) => attestation.targetEpoch));
      if (minSourceEpoch != null && minTargetEpoch != null) {
        const prevLowerBound = await this.attestationLowerBound.get(pubkey);
        await this.attestationLowerBound.set(pubkey, {
          minSourceEpoch: Math.max(minSourceEpoch, prevLowerBound?.minSourceEpoch ?? 0),
          minTargetEpoch: Math.max(minTargetEpoch, prevLowerBound?.minTargetEpoch ?? 0),
        });
      }
    } finally {
      resolve();
      if (this.pendingAttestations.get(pubkeyHex) === promise) {
        this.pendingAttestations.delete(pubkeyHex);
      }
    }
  }

  /**
   * Interchange import / export functionality
   */
  async exportAttestations(pubkey: BLSPubkey): Promise<SlashingProtectionAttestation[]> {
    return this.attestationByTarget.getAll(pubkey);
  }

  async listPubkeys(): Promise<BLSPubkey[]> {
    return this.attestationByTarget.listPubkeys();
  }
}
