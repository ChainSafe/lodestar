import bindings from "./bindings.js";

export const gossipValidation = bindings.gossipValidation;

/** `codes` values; they match `Code` in `src/gossip_validation/attestation.zig`. */
export const nativeAttestationCode = Object.freeze({
  valid: 0,
  undecidable: 1,
  nonZeroAttestationDataIndex: 2,
  badTargetEpoch: 3,
  invalidTargetRoot: 4,
  committeeIndexOutOfRange: 5,
  attesterNotInCommittee: 6,
  invalidSubnetId: 7,
  futureSlot: 8,
  futureEpoch: 9,
  pastEpoch: 10,
  tooManySkippedSlots: 11,
  attestationAlreadyKnown: 12,
  invalidPayloadStatusValue: 13,
  prematurelyIndicatedPayloadPresent: 14,
  executionPayloadNotSeen: 15,
  executionPayloadOptimistic: 16,
  executionPayloadInvalid: 17,
  unknownBlock: 18,
  missingShuffling: 19,
});
