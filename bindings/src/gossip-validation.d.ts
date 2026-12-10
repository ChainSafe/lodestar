import type {ForkChoice} from "./fork-choice.js";
import type {BeaconStateView} from "./index.js";

export const nativeAttestationCode: Readonly<{
  valid: 0;
  undecidable: 1;
  nonZeroAttestationDataIndex: 2;
  badTargetEpoch: 3;
  invalidTargetRoot: 4;
  committeeIndexOutOfRange: 5;
  attesterNotInCommittee: 6;
  invalidSubnetId: 7;
  futureSlot: 8;
  futureEpoch: 9;
  pastEpoch: 10;
  tooManySkippedSlots: 11;
  attestationAlreadyKnown: 12;
  invalidPayloadStatusValue: 13;
  prematurelyIndicatedPayloadPresent: 14;
  executionPayloadNotSeen: 15;
  executionPayloadOptimistic: 16;
  executionPayloadInvalid: 17;
  unknownBlock: 18;
  missingShuffling: 19;
}>;
export type NativeAttestationCode = (typeof nativeAttestationCode)[keyof typeof nativeAttestationCode];

export interface NativeAttestationResults {
  /** One `NativeAttestationCode` per message. `valid` means every check before the seen attester check passed. */
  codes: Uint8Array;
  /** 1 when the signature verified, for `valid` messages. */
  signatureValid: Uint8Array;
  validatorIndices: Float64Array;
  committeeIndices: Uint32Array;
  committeePositions: Uint32Array;
  committeeSizes: Uint32Array;
  /** The subnet each attestation belongs on, for `valid` and `invalidSubnetId` messages. */
  expectedSubnets: Uint8Array;
  /** Root and signing root of the shared attestation data, set when it passed its checks. */
  dataRoot: Uint8Array;
  signingRoot: Uint8Array;
}

export const gossipValidation: {
  /**
   * Validates against `forkChoice`, a native fork choice store, keeping it alive until `detach`.
   * Snapshots of it and of the shufflings `cacheShufflings` kept are rebuilt as they change. Only
   * the first caller's environment may attach. `maxSkipSlots` below zero disables that check.
   */
  attach(forkChoice: ForkChoice, maxSkipSlots: number): void;
  /** Releases the fork choice; the host validates until the next attach. */
  detach(): void;
  /** Keeps the shufflings of `state` so votes for blocks on its chain validate natively. Owner only. */
  cacheShufflings(state: BeaconStateView): void;
  /** Whether the shuffling of `epoch` decided at the 32-byte `decisionRoot` is kept. Owner only. */
  hasShuffling(epoch: number, decisionRoot: Uint8Array): boolean;
  /**
   * Validates concatenated 240-byte electra SingleAttestations sharing one attestation data on the
   * libuv pool. `subnets[i]` is the subnet message i arrived on; a nonzero `known[i]` marks an
   * attester already seen, whose signature is not checked. `fork` is the `ForkSeq` of the topic.
   * Acceptances the fork choice store moved past since the snapshot read are revoked on resolve.
   */
  validateAttestations(
    messages: Uint8Array,
    subnets: Uint8Array,
    known: Uint8Array,
    fork: number,
    latestSlot: number,
    earliestEpoch: number
  ): Promise<NativeAttestationResults>;
  /** Moves the epochs whose seen attesters native validation tracks to `currentEpoch`. Owner only. */
  advanceSeen(currentEpoch: number): void;
  /** Records an attester the host accepted for `targetEpoch`. */
  markSeen(targetEpoch: number, validatorIndex: number): void;
  /** Whether native validation or `markSeen` recorded the attester for `targetEpoch`. */
  isSeen(targetEpoch: number, validatorIndex: number): boolean;
};
