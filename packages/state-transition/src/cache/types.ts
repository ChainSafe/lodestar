import {CompositeViewDU} from "@chainsafe/ssz";
import {
  ForkName,
  ForkPostBellatrix,
  ForkPostElectra,
  ForkPostGloas,
  ForkPostIzar,
  ForkPreGloas,
  ForkPreHeze,
  ForkPreIzar,
} from "@lodestar/params";
import {Epoch, RootHex, SSZTypesFor} from "@lodestar/types";
import {EpochShuffling} from "../util/epochShuffling.js";

export type BeaconStatePhase0 = CompositeViewDU<SSZTypesFor<ForkName.phase0, "BeaconState">>;
export type BeaconStateAltair = CompositeViewDU<SSZTypesFor<ForkName.altair, "BeaconState">>;
export type BeaconStateBellatrix = CompositeViewDU<SSZTypesFor<ForkName.bellatrix, "BeaconState">>;
export type BeaconStateCapella = CompositeViewDU<SSZTypesFor<ForkName.capella, "BeaconState">>;
export type BeaconStateDeneb = CompositeViewDU<SSZTypesFor<ForkName.deneb, "BeaconState">>;
export type BeaconStateElectra = CompositeViewDU<SSZTypesFor<ForkName.electra, "BeaconState">>;
export type BeaconStateFulu = CompositeViewDU<SSZTypesFor<ForkName.fulu, "BeaconState">>;
export type BeaconStateGloas = CompositeViewDU<SSZTypesFor<ForkName.gloas, "BeaconState">>;
export type BeaconStateHeze = CompositeViewDU<SSZTypesFor<ForkName.heze, "BeaconState">>;

// The JS state transition does not support Izar, its states are native only
export type BeaconStateAllForks = CompositeViewDU<SSZTypesFor<ForkPreIzar, "BeaconState">>;
export type BeaconStateExecutions = CompositeViewDU<SSZTypesFor<ForkPostBellatrix & ForkPreGloas, "BeaconState">>;
export type BeaconStatePostElectra = CompositeViewDU<
  SSZTypesFor<Exclude<ForkPostElectra, ForkPostIzar>, "BeaconState">
>;
export type BeaconStatePostGloas = CompositeViewDU<SSZTypesFor<Exclude<ForkPostGloas, ForkPostIzar>, "BeaconState">>;
export type BeaconStatePreHeze = CompositeViewDU<SSZTypesFor<ForkPreHeze, "BeaconState">>;

export type ShufflingGetter = (shufflingEpoch: Epoch, dependentRoot: RootHex) => EpochShuffling | null;
