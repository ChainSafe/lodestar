import type {BeaconStateView} from "./index.js";

export const nativeAttestationCode: Readonly<{
  valid: 0;
  fallback: 1;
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
   * Publishes the fork choice blocks (32-byte roots, parent roots and target roots, slots, and the
   * state of each block's FULL payload variant: 0 absent, 1 valid, 2 syncing, 3 invalid) with the
   * shufflings of `headState` and those `cacheShufflings` kept, dropping kept ones before the
   * previous epoch of `headState`. Only the first caller's environment may publish.
   * `maxSkipSlots` below zero disables that check.
   */
  publish(
    headState: BeaconStateView,
    roots: Uint8Array,
    parentRoots: Uint8Array,
    targetRoots: Uint8Array,
    slots: Uint32Array,
    fullPayloads: Uint8Array,
    finalizedSlot: number,
    maxSkipSlots: number
  ): void;
  /**
   * Keeps the shufflings of `state` so later snapshots validate votes for blocks on its chain.
   * Publisher only. Returns whether any was new.
   */
  cacheShufflings(state: BeaconStateView): boolean;
  /** Drops the snapshot; validation falls back until the next publish. */
  clear(): void;
  /**
   * Validates concatenated 240-byte electra SingleAttestations sharing one attestation data on the
   * libuv pool. `subnets[i]` is the subnet message i arrived on; a nonzero `known[i]` marks an
   * attester already seen, whose signature is not checked. `fork` is the `ForkSeq` of the topic.
   */
  validateAttestations(
    messages: Uint8Array,
    subnets: Uint8Array,
    known: Uint8Array,
    fork: number,
    latestSlot: number,
    earliestEpoch: number
  ): Promise<NativeAttestationResults>;
  /** Moves the epochs whose seen attesters native validation tracks to `currentEpoch`. Publisher only. */
  advanceSeen(currentEpoch: number): void;
  /** Records an attester the host accepted for `targetEpoch`. */
  markSeen(targetEpoch: number, validatorIndex: number): void;
  /** Whether native validation or `markSeen` recorded the attester for `targetEpoch`. */
  isSeen(targetEpoch: number, validatorIndex: number): boolean;
};
