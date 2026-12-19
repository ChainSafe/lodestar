import {
  ContainerType,
  ProgressiveContainerType,
  ProgressiveListCompositeType,
  VectorBasicType,
  VectorCompositeType,
} from "@chainsafe/ssz";
import {MIN_SEED_LOOKAHEAD, PTC_SIZE_IZAR, SLOTS_PER_EPOCH} from "@lodestar/params";
import {ssz as gloasSsz} from "../gloas/index.js";
import {ssz as hezeSsz} from "../heze/index.js";
import {ssz as primitiveSsz} from "../primitive/index.js";

// biome-ignore lint/suspicious/noShadowRestrictedNames: We explicitly want `Boolean` name to be imported
const {Boolean, Bytes40, EpochInf, ExecutionAddress, Uint8, UintNum64, ValidatorIndex} = primitiveSsz;

function activeFields(count: number, gaps: number[] = []): boolean[] {
  return Array.from({length: count}, (_, index) => !gaps.includes(index));
}

export const Validator = new ProgressiveContainerType(
  {
    version: Uint8,
    pubkey: Bytes40,
    vrfRoot: Bytes40,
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
  {...gloasSsz.Builder.fields, pubkey: Bytes40},
  {typeName: "Builder", jsonCase: "eth2"}
);
export const Builders = new ProgressiveListCompositeType(Builder, {typeName: "Builders"});

export const PayloadTimelinessCommittee = new VectorBasicType(ValidatorIndex, PTC_SIZE_IZAR);
export const PayloadTimelinessCommitteeWindow = new VectorCompositeType(
  PayloadTimelinessCommittee,
  (2 + MIN_SEED_LOOKAHEAD) * SLOTS_PER_EPOCH
);

const {
  currentSyncCommittee: _currentSyncCommittee,
  nextSyncCommittee: _nextSyncCommittee,
  validatorPqRegistrations: _validatorPqRegistrations,
  builderPqRegistrations: _builderPqRegistrations,
  ...hezeBeaconStateFields
} = hezeSsz.BeaconState.fields;

export const BeaconState = new ProgressiveContainerType(
  {
    ...hezeBeaconStateFields,
    validators: Validators,
    builders: Builders,
    ptcWindow: PayloadTimelinessCommitteeWindow,
  },
  // Izar has no sync committees (22, 23), and the PQ registrations at the end are consumed by the upgrade
  activeFields(46, [8, 9, 10, 22, 23, 28]),
  {typeName: "BeaconState", jsonCase: "eth2"}
);
export const BeaconBlockBody = hezeSsz.BeaconBlockBody;
export const BeaconBlock = hezeSsz.BeaconBlock;
export const SignedBeaconBlock = hezeSsz.SignedBeaconBlock;
export const BlockContents = hezeSsz.BlockContents;
