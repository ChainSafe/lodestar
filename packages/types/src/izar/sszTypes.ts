import {ProgressiveContainerType, ProgressiveListCompositeType} from "@chainsafe/ssz";
import {ssz as hezeSsz} from "../heze/index.js";
import {ssz as primitiveSsz} from "../primitive/index.js";

const {Bytes40} = primitiveSsz;

function activeFields(count: number, gaps: number[] = []): boolean[] {
  return Array.from({length: count}, (_, index) => !gaps.includes(index));
}

/** One VRF root per validator, taken from its PQ registration at the upgrade */
export const ValidatorVrfRoots = new ProgressiveListCompositeType(Bytes40, {typeName: "ValidatorVrfRoots"});

const {
  validatorPqRegistrations: _validatorPqRegistrations,
  builderPqRegistrations: _builderPqRegistrations,
  ...hezeBeaconStateFields
} = hezeSsz.BeaconState.fields;

export const BeaconState = new ProgressiveContainerType(
  {
    ...hezeBeaconStateFields,
    validatorVrfRoots: ValidatorVrfRoots,
  },
  // The PQ registrations (46, 47) are consumed by the upgrade, gaps keep the surviving generalized indices stable
  activeFields(49, [8, 9, 10, 28, 46, 47]),
  {typeName: "BeaconState", jsonCase: "eth2"}
);
export const BeaconBlockBody = hezeSsz.BeaconBlockBody;
export const BeaconBlock = hezeSsz.BeaconBlock;
export const SignedBeaconBlock = hezeSsz.SignedBeaconBlock;
export const BlockContents = hezeSsz.BlockContents;
