import {ProgressiveContainerType, ProgressiveListCompositeType} from "@chainsafe/ssz";
import {ssz as hezeSsz} from "../heze/index.js";
import {ssz as primitiveSsz} from "../primitive/index.js";

const {Bytes40} = primitiveSsz;

function activeFields(count: number, gaps: number[] = []): boolean[] {
  return Array.from({length: count}, (_, index) => !gaps.includes(index));
}

/** The VRF root of each validator, at its index. Kept out of `Validator`, whose type does not change */
export const VrfRoots = new ProgressiveListCompositeType(Bytes40, {typeName: "VrfRoots"});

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
    vrfRoots: VrfRoots,
  },
  // Izar has no sync committees (22, 23), and the PQ registrations (46, 47) are consumed by the upgrade
  activeFields(49, [8, 9, 10, 22, 23, 28, 46, 47]),
  {typeName: "BeaconState", jsonCase: "eth2"}
);
export const BeaconBlockBody = hezeSsz.BeaconBlockBody;
export const BeaconBlock = hezeSsz.BeaconBlock;
export const SignedBeaconBlock = hezeSsz.SignedBeaconBlock;
export const BlockContents = hezeSsz.BlockContents;
