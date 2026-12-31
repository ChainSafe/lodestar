import {
  ByteVectorType,
  ContainerType,
  ProgressiveContainerType,
  ProgressiveListBasicType,
  ProgressiveListCompositeType,
  VectorBasicType,
  VectorCompositeType,
} from "@chainsafe/ssz";
import {
  ATTESTING_SET_EPOCHS,
  ATTESTING_SET_LIMIT,
  MAX_ATTESTATIONS_IZAR,
  MAX_ATTESTER_SLASHINGS_ELECTRA,
  MAX_BUILDER_DEPOSIT_REQUESTS_PER_PAYLOAD,
  MAX_COMMITTEES_PER_SLOT,
  MAX_LEGACY_BUILDER_DEPOSIT_REQUESTS_PER_PAYLOAD,
  MAX_PROPOSER_SLASHINGS,
  MAX_VALIDATORS_PER_COMMITTEE,
  MAX_VALIDATOR_DEPOSIT_REQUESTS_PER_PAYLOAD,
  MIN_SEED_LOOKAHEAD,
  PTC_SIZE_IZAR,
  SLOTS_PER_EPOCH,
  VRF_TREE_DEPTH,
  VRF_VALUE_SIZE,
  XMSS_PUBKEY_SIZE,
  XMSS_SIGNATURE_SIZE,
} from "@lodestar/params";
import {ssz as altairSsz} from "../altair/index.js";
import {ssz as electraSsz} from "../electra/index.js";
import {ssz as gloasSsz} from "../gloas/index.js";
import {ssz as hezeSsz} from "../heze/index.js";
import {ssz as phase0Ssz} from "../phase0/index.js";
import {ssz as primitiveSsz} from "../primitive/index.js";

// biome-ignore lint/suspicious/noShadowRestrictedNames: We explicitly want `Boolean` name to be imported
const {Boolean} = primitiveSsz;
const {CommitteeIndex, Epoch, EpochInf, ExecutionAddress, Slot, Uint8, UintBn64, UintNum64, ValidatorIndex} =
  primitiveSsz;

function activeFields(count: number, gaps: number[] = []): boolean[] {
  return Array.from({length: count}, (_, index) => !gaps.includes(index));
}

/** A leanXMSS public key */
export const XMSSPubkey = new ByteVectorType(XMSS_PUBKEY_SIZE);
/** A leanXMSS signature, which carries the index of the leaf it was made at */
export const XMSSSignature = new ByteVectorType(XMSS_SIGNATURE_SIZE);
/** The XMSS signatures of the participants of an attestation */
export const XMSSSignatures = new ProgressiveListCompositeType(XMSSSignature, {
  typeName: "XMSSSignatures",
  limit: MAX_VALIDATORS_PER_COMMITTEE * MAX_COMMITTEES_PER_SLOT,
});
/** A secret, leaf or node of a VRF tree */
export const VRFValue = new ByteVectorType(VRF_VALUE_SIZE);
/** The root of a validator's VRF tree */
export const VRFRoot = VRFValue;
/** A secret committed to by a leaf of a VRF tree, then the leaf's Merkle branch */
export const VRFProof = new VectorCompositeType(VRFValue, VRF_TREE_DEPTH + 1);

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

export const Attestation = new ProgressiveContainerType(
  {
    aggregationBits: gloasSsz.AggregationBits,
    data: phase0Ssz.AttestationData,
    signature: XMSSSignatures,
    committeeBits: electraSsz.CommitteeBits,
  },
  activeFields(4),
  {typeName: "Attestation", jsonCase: "eth2"}
);

export const Attestations = new ProgressiveListCompositeType(Attestation, {
  typeName: "Attestations",
  limit: MAX_ATTESTATIONS_IZAR,
});

export const IndexedAttestation = new ProgressiveContainerType(
  {
    attestingIndices: gloasSsz.AttestingIndices,
    data: phase0Ssz.AttestationData,
    signature: XMSSSignatures,
  },
  activeFields(3),
  {typeName: "IndexedAttestation", jsonCase: "eth2"}
);

/** Same as `IndexedAttestation` but epoch, slot and index are not bounded and must be a bigint */
export const IndexedAttestationBigint = new ProgressiveContainerType(
  {
    attestingIndices: gloasSsz.AttestingIndices,
    data: phase0Ssz.AttestationDataBigint,
    signature: XMSSSignatures,
  },
  activeFields(3),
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

export const Builder = new ContainerType(
  {
    pubkey: XMSSPubkey,
    version: Uint8,
    executionAddress: ExecutionAddress,
    balance: UintNum64,
    depositEpoch: EpochInf,
    withdrawableEpoch: EpochInf,
  },
  {typeName: "Builder", jsonCase: "eth2"}
);

export const Builders = new ProgressiveListCompositeType(Builder, {typeName: "Builders"});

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

export const AttestingSetIndices = new ProgressiveListBasicType(ValidatorIndex, {
  typeName: "AttestingSetIndices",
  limit: ATTESTING_SET_LIMIT,
});

export const AttestingSet = new ContainerType(
  {
    epoch: Epoch,
    core: AttestingSetIndices,
    orbit: AttestingSetIndices,
    orbitCandidateCount: UintNum64,
  },
  {typeName: "AttestingSet", jsonCase: "eth2"}
);

export const AttestingSets = new VectorCompositeType(AttestingSet, ATTESTING_SET_EPOCHS);

/** A builder deposit made through the deposit contract of before the upgrade, which is refunded */
export const LegacyBuilderDepositRequest = gloasSsz.BuilderDepositRequest;

export const LegacyBuilderDepositRequests = new ProgressiveListCompositeType(LegacyBuilderDepositRequest, {
  typeName: "LegacyBuilderDepositRequests",
  limit: MAX_LEGACY_BUILDER_DEPOSIT_REQUESTS_PER_PAYLOAD,
});

export const BuilderDepositRequest = new ContainerType(
  {
    pubkey: XMSSPubkey,
    executionAddress: ExecutionAddress,
    amount: UintNum64,
  },
  {typeName: "BuilderDepositRequest", jsonCase: "eth2"}
);

export const BuilderDepositRequests = new ProgressiveListCompositeType(BuilderDepositRequest, {
  typeName: "BuilderDepositRequests",
  limit: MAX_BUILDER_DEPOSIT_REQUESTS_PER_PAYLOAD,
});

export const ValidatorDepositRequest = new ContainerType(
  {
    pubkey: XMSSPubkey,
    vrfRoot: VRFRoot,
    executionAddress: ExecutionAddress,
    maxEffectiveBalance: UintNum64,
    amount: UintNum64,
  },
  {typeName: "ValidatorDepositRequest", jsonCase: "eth2"}
);

export const ValidatorDepositRequests = new ProgressiveListCompositeType(ValidatorDepositRequest, {
  typeName: "ValidatorDepositRequests",
  limit: MAX_VALIDATOR_DEPOSIT_REQUESTS_PER_PAYLOAD,
});

export const PendingValidatorDeposit = new ContainerType(
  {
    pubkey: XMSSPubkey,
    vrfRoot: VRFRoot,
    executionAddress: ExecutionAddress,
    maxEffectiveBalance: UintNum64,
    amount: UintNum64,
    slot: Slot,
  },
  {typeName: "PendingValidatorDeposit", jsonCase: "eth2"}
);

export const PendingValidatorDeposits = new ProgressiveListCompositeType(PendingValidatorDeposit, {
  typeName: "PendingValidatorDeposits",
});

const hezeExecutionRequestsFields = hezeSsz.ExecutionRequests.fields;

// The PQ registration requests stay so the first block after the upgrade can carry those of a
// full parent from before it
export const ExecutionRequests = new ProgressiveContainerType(
  {
    deposits: hezeExecutionRequestsFields.deposits,
    withdrawals: hezeExecutionRequestsFields.withdrawals,
    consolidations: hezeExecutionRequestsFields.consolidations,
    legacyBuilderDeposits: LegacyBuilderDepositRequests,
    builderExits: hezeExecutionRequestsFields.builderExits,
    validatorPqRegistrations: hezeExecutionRequestsFields.validatorPqRegistrations,
    builderPqRegistrations: hezeExecutionRequestsFields.builderPqRegistrations,
    validatorDeposits: ValidatorDepositRequests,
    builderDeposits: BuilderDepositRequests,
  },
  activeFields(9),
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

export const BeaconBlockBody = new ProgressiveContainerType(
  {
    ...hezeBeaconBlockBodyFields,
    randaoReveal: VRFProof,
    proposerSlashings: ProposerSlashings,
    attesterSlashings: AttesterSlashings,
    attestations: Attestations,
    signedExecutionPayloadBid: SignedExecutionPayloadBid,
    parentExecutionRequests: ExecutionRequests,
  },
  // [Modified in Izar:EIP8390:EIP8530] gaps keep the surviving generalized indices stable
  activeFields(13, [1, 6, 7, 8, 9, 11]),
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
  pendingDeposits: _pendingDeposits,
  ...hezeBeaconStateFields
} = hezeSsz.BeaconState.fields;

export const BeaconState = new ProgressiveContainerType(
  {
    ...hezeBeaconStateFields,
    validators: Validators,
    builders: Builders,
    ptcWindow: PayloadTimelinessCommitteeWindow,
    attestingSets: AttestingSets,
    coreEntryBalance: UintNum64,
    pendingValidatorDeposits: PendingValidatorDeposits,
  },
  // [Modified in Izar:EIP8390:EIP8394:EIP8530:EIP8558] gaps keep the surviving generalized indices stable
  activeFields(51, [8, 9, 10, 22, 23, 28, 34, 46, 47]),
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
