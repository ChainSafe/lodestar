import {
  BitVectorType,
  ByteListType,
  ByteVectorType,
  ContainerType,
  ListCompositeType,
  ProgressiveBitListType,
  ProgressiveContainerType,
  ProgressiveListBasicType,
  ProgressiveListCompositeType,
  VectorBasicType,
  VectorCompositeType,
} from "@chainsafe/ssz";
import {
  MAX_ATTESTATIONS_PQ,
  MAX_ATTESTER_SLASHINGS_ELECTRA,
  MAX_BUILDER_PREREGISTRATION_REQUESTS_PER_PAYLOAD,
  MAX_COMMITTEES_PER_SLOT_PQ,
  MAX_PROOF_CHUNK_SIZE,
  MAX_PROPOSER_SLASHINGS,
  MAX_SET_SWEEP_THRESHOLD_REQUESTS_PER_PAYLOAD,
  MAX_STARK_PROOF_SIZE,
  MAX_VALIDATORS_PER_COMMITTEE,
  MAX_VALIDATOR_PREREGISTRATION_REQUESTS_PER_PAYLOAD,
  MAX_VOLUNTARY_EXIT_REQUESTS_PER_PAYLOAD,
  MIN_SEED_LOOKAHEAD,
  PROOF_CHUNK_INCLUSION_PROOF_DEPTH,
  PTC_SIZE_IZAR,
  SLOTS_PER_EPOCH,
  TOTAL_PROOF_CHUNKS,
  VRF_TREE_DEPTH,
  VRF_VALUE_SIZE,
  XMSS_PUBKEY_SIZE,
  XMSS_SIGNATURE_SIZE,
} from "@lodestar/params";
import {ssz as altairSsz} from "../altair/index.js";
import {ssz as gloasSsz} from "../gloas/index.js";
import {ssz as hezeSsz} from "../heze/index.js";
import {ssz as phase0Ssz} from "../phase0/index.js";
import {ssz as primitiveSsz} from "../primitive/index.js";

// biome-ignore lint/suspicious/noShadowRestrictedNames: We explicitly want `Boolean` name to be imported
const {Boolean} = primitiveSsz;
const {
  Bytes32,
  CommitteeIndex,
  Epoch,
  EpochInf,
  ExecutionAddress,
  Root,
  Slot,
  Uint8,
  UintBn64,
  UintNum64,
  ValidatorIndex,
} = primitiveSsz;

function activeFields(count: number, gaps: number[] = []): boolean[] {
  return Array.from({length: count}, (_, index) => !gaps.includes(index));
}

/** A leanXMSS public key */
export const XMSSPubkey = new ByteVectorType(XMSS_PUBKEY_SIZE);
/** A leanXMSS signature, which carries the index of the leaf it was made at */
export const XMSSSignature = new ByteVectorType(XMSS_SIGNATURE_SIZE);
/** A secret, leaf or node of a VRF tree */
export const VRFValue = new ByteVectorType(VRF_VALUE_SIZE);
/** The root of a validator's VRF tree */
export const VRFRoot = VRFValue;
/** A secret committed to by a leaf of a VRF tree, then the leaf's Merkle branch */
export const VRFProof = new VectorCompositeType(VRFValue, VRF_TREE_DEPTH + 1);
/** A STARK proof of the leanXMSS signatures of attestations */
export const AttestationProof = new ByteListType(MAX_STARK_PROOF_SIZE);

// [Modified in Izar] the validator record has an execution address and a max effective balance
// in place of the withdrawal credentials
export const Validator = new ProgressiveContainerType(
  {
    version: Uint8,
    pubkey: XMSSPubkey,
    vrfRoot: VRFRoot,
    executionAddress: ExecutionAddress,
    maxEffectiveBalance: UintNum64,
    effectiveBalance: UintNum64,
    slashed: Boolean,
    activationEligibilityEpoch: EpochInf,
    activationEpoch: EpochInf,
    exitEpoch: EpochInf,
    withdrawableEpoch: EpochInf,
  },
  activeFields(11),
  {typeName: "Validator", jsonCase: "eth2"}
);
export const Validators = new ProgressiveListCompositeType(Validator, {typeName: "Validators"});

export const Builder = new ContainerType(
  {...gloasSsz.Builder.fields, pubkey: XMSSPubkey},
  {typeName: "Builder", jsonCase: "eth2"}
);
export const Builders = new ProgressiveListCompositeType(Builder, {typeName: "Builders"});

export const SignedBeaconBlockHeader = new ContainerType(
  {
    message: phase0Ssz.BeaconBlockHeader,
    signature: XMSSSignature,
  },
  {typeName: "SignedBeaconBlockHeader", jsonCase: "eth2"}
);

/** Same as `SignedBeaconBlockHeader` but slot is not bounded by the clock and must be a bigint */
export const SignedBeaconBlockHeaderBigint = new ContainerType(
  {
    message: phase0Ssz.BeaconBlockHeaderBigint,
    signature: XMSSSignature,
  },
  {typeName: "SignedBeaconBlockHeader", jsonCase: "eth2"}
);

export const ProposerSlashing = new ContainerType(
  {
    signedHeader1: SignedBeaconBlockHeaderBigint,
    signedHeader2: SignedBeaconBlockHeaderBigint,
  },
  {typeName: "ProposerSlashing", jsonCase: "eth2"}
);

export const ProposerSlashings = new ProgressiveListCompositeType(ProposerSlashing, {
  typeName: "ProposerSlashings",
  limit: MAX_PROPOSER_SLASHINGS,
});

export const SingleAttestation = new ContainerType(
  {
    committeeIndex: CommitteeIndex,
    attesterIndex: ValidatorIndex,
    data: phase0Ssz.AttestationData,
    signature: XMSSSignature,
  },
  {typeName: "SingleAttestation", jsonCase: "eth2"}
);

/** [Modified in PQ] a slot has fewer, larger committees */
export const AggregationBits = new ProgressiveBitListType({
  typeName: "AggregationBits",
  limit: MAX_VALIDATORS_PER_COMMITTEE * MAX_COMMITTEES_PER_SLOT_PQ,
});
export const AttestingIndices = new ProgressiveListBasicType(ValidatorIndex, {
  typeName: "AttestingIndices",
  limit: MAX_VALIDATORS_PER_COMMITTEE * MAX_COMMITTEES_PER_SLOT_PQ,
});
export const CommitteeBits = new BitVectorType(MAX_COMMITTEES_PER_SLOT_PQ);

// [Modified in Izar:EIP8530] `signature` is removed: in pq-devnet-5 a STARK proof covers the
// signatures of the attestations of a block or of an aggregate
export const Attestation = new ProgressiveContainerType(
  {
    aggregationBits: AggregationBits,
    data: phase0Ssz.AttestationData,
    committeeBits: CommitteeBits,
  },
  activeFields(4, [2]),
  {typeName: "Attestation", jsonCase: "eth2"}
);

export const Attestations = new ProgressiveListCompositeType(Attestation, {
  typeName: "Attestations",
  limit: MAX_ATTESTATIONS_PQ,
});

/**
 * What a beacon node hands an aggregator: the aggregate of a committee and the proof of its
 * attesters' signatures. Not a spec container, never hashed.
 */
export const AggregatedAttestation = new ContainerType(
  {
    aggregate: Attestation,
    proof: AttestationProof,
  },
  {typeName: "AggregatedAttestation", jsonCase: "eth2"}
);

// [Modified in PQ:EIP8530] index 2 held the signature
export const IndexedAttestation = new ProgressiveContainerType(
  {
    attestingIndices: AttestingIndices,
    data: phase0Ssz.AttestationData,
    proof: AttestationProof,
  },
  activeFields(4, [2]),
  {typeName: "IndexedAttestation", jsonCase: "eth2"}
);

/** Same as `IndexedAttestation` but epoch, slot and index are not bounded and must be a bigint */
export const IndexedAttestationBigint = new ProgressiveContainerType(
  {
    attestingIndices: AttestingIndices,
    data: phase0Ssz.AttestationDataBigint,
    proof: AttestationProof,
  },
  activeFields(4, [2]),
  {typeName: "IndexedAttestation", jsonCase: "eth2"}
);

export const AttesterSlashing = new ContainerType(
  {
    attestation1: IndexedAttestationBigint,
    attestation2: IndexedAttestationBigint,
  },
  {typeName: "AttesterSlashing", jsonCase: "eth2"}
);

export const AttesterSlashings = new ProgressiveListCompositeType(AttesterSlashing, {
  typeName: "AttesterSlashings",
  limit: MAX_ATTESTER_SLASHINGS_ELECTRA,
});

export const AggregateAndProof = new ContainerType(
  {
    aggregatorIndex: ValidatorIndex,
    aggregate: Attestation,
    proof: AttestationProof,
  },
  {typeName: "AggregateAndProof", jsonCase: "eth2", cachePermanentRootStruct: true}
);

export const SignedAggregateAndProof = new ContainerType(
  {
    message: AggregateAndProof,
    signature: XMSSSignature,
  },
  {typeName: "SignedAggregateAndProof", jsonCase: "eth2"}
);

/**
 * `AggregateAndProof` with `proofChunksRoot` in place of the proof, so one leanXMSS signature
 * commits to the aggregate and to each chunk of its proof (EIP-8529)
 */
export const AggregateHeader = new ContainerType(
  {
    aggregatorIndex: ValidatorIndex,
    aggregate: Attestation,
    proofChunksRoot: Root,
  },
  {typeName: "AggregateHeader", jsonCase: "eth2", cachePermanentRootStruct: true}
);

export const SignedAggregateHeader = new ContainerType(
  {
    message: AggregateHeader,
    signature: XMSSSignature,
  },
  {typeName: "SignedAggregateHeader", jsonCase: "eth2"}
);

/** A contiguous slice of a serialized `AttestationProof` */
export const ProofChunkBytes = new ByteListType(MAX_PROOF_CHUNK_SIZE);

/** A chunk of a proof with its inclusion proof against the `proofChunksRoot` of the header */
export const ProofChunk = new ContainerType(
  {
    index: Uint8,
    chunk: ProofChunkBytes,
    chunkInclusionProof: new VectorCompositeType(Root, PROOF_CHUNK_INCLUSION_PROOF_DEPTH),
  },
  {typeName: "ProofChunk", jsonCase: "eth2"}
);

/** Identifies an aggregate on the waggle topic. Serializes to 48 bytes, the `objectID`. */
export const AggregateId = new ContainerType(
  {
    slot: Slot,
    aggregatorIndex: ValidatorIndex,
    headerRoot: Root,
  },
  {typeName: "AggregateId", jsonCase: "eth2"}
);

export const ProofChunkBitmap = new BitVectorType(TOTAL_PROOF_CHUNKS);

/** `have` marks the validated chunks a node holds, `request` the chunks it asks a peer to send */
export const ProofChunkMetadata = new ContainerType(
  {
    have: ProofChunkBitmap,
    request: ProofChunkBitmap,
  },
  {typeName: "ProofChunkMetadata", jsonCase: "eth2"}
);

/** One chunk of an aggregate's proof. `signedHeader` holds the header for peers that lack it. */
export const AggregatePiece = new ContainerType(
  {
    signedHeader: new ListCompositeType(SignedAggregateHeader, 1),
    chunk: ProofChunk,
  },
  {typeName: "AggregatePiece", jsonCase: "eth2"}
);

/**
 * What an aggregator publishes to its beacon node: the signed header and the proof whose chunks
 * its root commits to. Not a spec container, never hashed.
 */
export const SignedPqAggregate = new ContainerType(
  {
    signedAggregateHeader: SignedAggregateHeader,
    proof: AttestationProof,
  },
  {typeName: "SignedPqAggregate", jsonCase: "eth2"}
);

export const PayloadTimelinessCommittee = new VectorBasicType(ValidatorIndex, PTC_SIZE_IZAR);
export const PayloadTimelinessCommitteeWindow = new VectorCompositeType(
  PayloadTimelinessCommittee,
  (2 + MIN_SEED_LOOKAHEAD) * SLOTS_PER_EPOCH
);

export const PayloadAttestationMessage = new ContainerType(
  {
    validatorIndex: ValidatorIndex,
    data: gloasSsz.PayloadAttestationData,
    signature: XMSSSignature,
  },
  {typeName: "PayloadAttestationMessage", jsonCase: "eth2"}
);

export const SignedProposerPreferences = new ContainerType(
  {
    message: gloasSsz.ProposerPreferences,
    signature: XMSSSignature,
  },
  {typeName: "SignedProposerPreferences", jsonCase: "eth2"}
);

export const SignedExecutionPayloadBid = new ContainerType(
  {
    message: gloasSsz.ExecutionPayloadBid,
    signature: XMSSSignature,
  },
  {typeName: "SignedExecutionPayloadBid", jsonCase: "eth2"}
);

// The system contracts verify the signature of a preregistration and of a voluntary exit, so
// their requests carry none
export const ValidatorPreregistrationRequest = new ContainerType(
  {
    pubkey: XMSSPubkey,
    withdrawalCredentials: Bytes32,
    vrfRoot: VRFRoot,
  },
  {typeName: "ValidatorPreregistrationRequest", jsonCase: "eth2"}
);

export const ValidatorPreregistration = new ContainerType(
  {
    pubkey: XMSSPubkey,
    withdrawalCredentials: Bytes32,
    vrfRoot: VRFRoot,
    expiryEpoch: Epoch,
  },
  {typeName: "ValidatorPreregistration", jsonCase: "eth2"}
);

export const BuilderPreregistrationRequest = new ContainerType(
  {
    pubkey: XMSSPubkey,
    withdrawalCredentials: Bytes32,
  },
  {typeName: "BuilderPreregistrationRequest", jsonCase: "eth2"}
);

export const BuilderPreregistration = new ContainerType(
  {
    pubkey: XMSSPubkey,
    withdrawalCredentials: Bytes32,
    expiryEpoch: Epoch,
  },
  {typeName: "BuilderPreregistration", jsonCase: "eth2"}
);

export const VoluntaryExitRequest = new ContainerType(
  {
    pubkey: XMSSPubkey,
  },
  {typeName: "VoluntaryExitRequest", jsonCase: "eth2"}
);

export const SetSweepThresholdRequest = new ContainerType(
  {
    sourceAddress: ExecutionAddress,
    validatorPubkey: XMSSPubkey,
    threshold: UintNum64,
  },
  {typeName: "SetSweepThresholdRequest", jsonCase: "eth2"}
);

export const ValidatorPreregistrationRequests = new ProgressiveListCompositeType(ValidatorPreregistrationRequest, {
  typeName: "ValidatorPreregistrationRequests",
  limit: MAX_VALIDATOR_PREREGISTRATION_REQUESTS_PER_PAYLOAD,
});

export const BuilderPreregistrationRequests = new ProgressiveListCompositeType(BuilderPreregistrationRequest, {
  typeName: "BuilderPreregistrationRequests",
  limit: MAX_BUILDER_PREREGISTRATION_REQUESTS_PER_PAYLOAD,
});

export const VoluntaryExitRequests = new ProgressiveListCompositeType(VoluntaryExitRequest, {
  typeName: "VoluntaryExitRequests",
  limit: MAX_VOLUNTARY_EXIT_REQUESTS_PER_PAYLOAD,
});

export const SweepThresholdRequests = new ProgressiveListCompositeType(SetSweepThresholdRequest, {
  typeName: "SweepThresholdRequests",
  limit: MAX_SET_SWEEP_THRESHOLD_REQUESTS_PER_PAYLOAD,
});

// Unbounded: `PREREGISTRATIONS_LIMIT` is checked where a preregistration is stored
export const ValidatorPreregistrations = new ProgressiveListCompositeType(ValidatorPreregistration, {
  typeName: "ValidatorPreregistrations",
});

export const BuilderPreregistrations = new ProgressiveListCompositeType(BuilderPreregistration, {
  typeName: "BuilderPreregistrations",
});

/** The aggregators of a beacon committee */
export const AggregationCommittee = new ProgressiveListBasicType(ValidatorIndex, {typeName: "AggregationCommittee"});

/** The aggregation committee of each beacon committee of a slot, in committee order */
export const AggregationCommittees = new ProgressiveListCompositeType(AggregationCommittee, {
  typeName: "AggregationCommittees",
});

/** The aggregation committees of the previous, current and lookahead epochs */
export const AggregationCommitteeWindow = new VectorCompositeType(
  AggregationCommittees,
  (MIN_SEED_LOOKAHEAD + 2) * SLOTS_PER_EPOCH
);

// The PQ registration requests stay so the first block after the upgrade can carry those of a
// full parent from before it
export const ExecutionRequests = new ProgressiveContainerType(
  {
    ...hezeSsz.ExecutionRequests.fields,
    validatorPreregistrations: ValidatorPreregistrationRequests,
    builderPreregistrations: BuilderPreregistrationRequests,
    voluntaryExits: VoluntaryExitRequests,
    sweepThresholds: SweepThresholdRequests,
  },
  activeFields(11),
  {typeName: "ExecutionRequests", jsonCase: "eth2"}
);

export const NewPayloadRequest = new ProgressiveContainerType(
  {
    ...hezeSsz.NewPayloadRequest.fields,
    executionRequests: ExecutionRequests,
  },
  activeFields(4),
  {typeName: "NewPayloadRequest", jsonCase: "eth2"}
);

export const ExecutionPayloadEnvelope = new ProgressiveContainerType(
  {
    ...hezeSsz.ExecutionPayloadEnvelope.fields,
    executionRequests: ExecutionRequests,
  },
  activeFields(5),
  {typeName: "ExecutionPayloadEnvelope", jsonCase: "eth2", cachePermanentRootStruct: true}
);

export const SignedExecutionPayloadEnvelope = new ContainerType(
  {
    message: ExecutionPayloadEnvelope,
    signature: XMSSSignature,
  },
  {typeName: "SignedExecutionPayloadEnvelope", jsonCase: "eth2"}
);

export const ExecutionPayloadHeaderEnvelope = new ProgressiveContainerType(
  {
    ...hezeSsz.ExecutionPayloadHeaderEnvelope.fields,
    executionRequests: ExecutionRequests,
  },
  activeFields(5),
  {typeName: "ExecutionPayloadHeaderEnvelope", jsonCase: "eth2"}
);

export const SignedExecutionPayloadHeaderEnvelope = new ContainerType(
  {
    message: ExecutionPayloadHeaderEnvelope,
    signature: XMSSSignature,
  },
  {typeName: "SignedExecutionPayloadHeaderEnvelope", jsonCase: "eth2"}
);

export const SignedExecutionPayloadEnvelopeContents = new ContainerType(
  {
    ...hezeSsz.SignedExecutionPayloadEnvelopeContents.fields,
    signedExecutionPayloadEnvelope: SignedExecutionPayloadEnvelope,
  },
  {typeName: "SignedExecutionPayloadEnvelopeContents", jsonCase: "eth2"}
);

const {
  voluntaryExits: _voluntaryExits,
  syncAggregate: _syncAggregate,
  blsToExecutionChanges: _blsToExecutionChanges,
  payloadAttestations: _payloadAttestations,
  ...hezeBeaconBlockBodyFields
} = hezeSsz.BeaconBlockBody.fields;

// [Modified in Izar:EIP8390:EIP8530:EIP8531] gaps keep the surviving generalized indices stable.
// [New in PQ:EIP8530] `proof` proves the signatures of `attestations`.
export const BeaconBlockBody = new ProgressiveContainerType(
  {
    ...hezeBeaconBlockBodyFields,
    randaoReveal: VRFProof,
    proposerSlashings: ProposerSlashings,
    attesterSlashings: AttesterSlashings,
    attestations: Attestations,
    signedExecutionPayloadBid: SignedExecutionPayloadBid,
    parentExecutionRequests: ExecutionRequests,
    proof: AttestationProof,
  },
  activeFields(14, [1, 6, 7, 8, 9, 11]),
  {typeName: "BeaconBlockBody", jsonCase: "eth2", cachePermanentRootStruct: true}
);

export const BeaconBlock = new ContainerType(
  {
    ...hezeSsz.BeaconBlock.fields,
    body: BeaconBlockBody,
  },
  {typeName: "BeaconBlock", jsonCase: "eth2", cachePermanentRootStruct: true}
);

export const SignedBeaconBlock = new ContainerType(
  {
    message: BeaconBlock,
    signature: XMSSSignature,
  },
  {typeName: "SignedBeaconBlock", jsonCase: "eth2"}
);

export const BlockContents = new ContainerType(
  {
    ...hezeSsz.BlockContents.fields,
    block: BeaconBlock,
    executionPayloadEnvelope: ExecutionPayloadEnvelope,
  },
  {typeName: "BlockContents", jsonCase: "eth2"}
);

const {
  currentSyncCommittee: _currentSyncCommittee,
  nextSyncCommittee: _nextSyncCommittee,
  validatorPqRegistrations: _validatorPqRegistrations,
  builderPqRegistrations: _builderPqRegistrations,
  ...hezeBeaconStateFields
} = hezeSsz.BeaconState.fields;

// [Modified in Izar:EIP8205:EIP8390:EIP8530] gaps keep the surviving generalized indices stable.
// [New in PQ:EIP8530] `aggregationCommitteeWindow`.
export const BeaconState = new ProgressiveContainerType(
  {
    ...hezeBeaconStateFields,
    validators: Validators,
    builders: Builders,
    ptcWindow: PayloadTimelinessCommitteeWindow,
    validatorPreregistrations: ValidatorPreregistrations,
    builderPreregistrations: BuilderPreregistrations,
    aggregationCommitteeWindow: AggregationCommitteeWindow,
  },
  activeFields(51, [8, 9, 10, 22, 23, 28, 46, 47]),
  {typeName: "BeaconState", jsonCase: "eth2"}
);

/** `syncnets` is removed with the sync committees */
export const Metadata = new ContainerType(
  {
    seqNumber: UintBn64,
    attnets: phase0Ssz.AttestationSubnets,
    custodyGroupCount: UintNum64,
  },
  {typeName: "Metadata", jsonCase: "eth2"}
);

export const SyncAggregate = altairSsz.SyncAggregate;
