import {BitArray} from "@chainsafe/ssz";
import {ChainConfig} from "@lodestar/config";
import {IForkChoice} from "@lodestar/fork-choice";
import {
  ForkPostIzar,
  MAX_ATTESTATIONS_IZAR,
  MAX_ATTESTATION_SIGNATURES_PER_BLOCK,
  MAX_COMMITTEES_PER_SLOT,
  MAX_ORBIT_ATTESTATION_SIGNATURES_PER_BLOCK,
  MIN_ATTESTATION_INCLUSION_DELAY,
  SLOTS_PER_EPOCH,
} from "@lodestar/params";
import {
  IBeaconStateView,
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
  getBeaconCommittee,
  isStatePostAltair,
} from "@lodestar/state-transition";
import {Attestation, AttesterSlashing, RootHex, SingleAttestation, Slot, ValidatorIndex, phase0} from "@lodestar/types";
import {byteArrayEquals} from "@lodestar/utils";
import {getValidateAttestationDataFn} from "./aggregatedAttestationPool.js";
import {InsertOutcome} from "./types.js";

/** Slots of single attestations kept: those of the current and previous epoch can still be included */
const SLOTS_RETAINED = 2 * SLOTS_PER_EPOCH;
/** Bound on the attesters kept for one data, far above any committee of the attesting set */
const MAX_ATTESTERS_PER_DATA = 2 ** 14;
const TIMELY_SOURCE_INCLUSION_DELAY = Math.floor(Math.sqrt(SLOTS_PER_EPOCH));

/**
 * What a packing attempt reports for the `orbit` measurement profile. `eligibleCore` and `eligibleOrbit` count the
 * examined attesters that pass every check but the signature and orbit limits, before those limits exclude them.
 * `stoppedEarly` when the signature or attestation limit left candidates of the pool unexamined.
 */
export type IzarPackingBudget = {
  slashingSignatures: number;
  signatureBudget: number;
  orbitBudget: number;
  eligibleCore: number;
  eligibleOrbit: number;
  stoppedEarly: boolean;
};

type Attester = {committeeIndex: number; signature: Uint8Array};
type DataGroup = {data: phase0.AttestationData; attesters: Map<ValidatorIndex, Attester>};

/**
 * [New in PQ:EIP8558] Izar attestations are not aggregated on the network: a proposer packs the `SingleAttestation`s
 * it received into the block's attestations, one per data, each with the signature of every attester in it.
 *
 * Only attestations whose signature was verified are added.
 */
export class IzarAttestationPool {
  private readonly bySlot = new Map<Slot, Map<RootHex, DataGroup>>();
  private lowestPermissibleSlot = 0;

  add(attestation: SingleAttestation<ForkPostIzar>, attDataRootHex: RootHex): InsertOutcome {
    const {data, attesterIndex, committeeIndex, signature} = attestation;
    if (data.slot < this.lowestPermissibleSlot) {
      return InsertOutcome.Old;
    }

    let byRoot = this.bySlot.get(data.slot);
    if (byRoot === undefined) {
      byRoot = new Map();
      this.bySlot.set(data.slot, byRoot);
    }
    let group = byRoot.get(attDataRootHex);
    if (group === undefined) {
      group = {data, attesters: new Map()};
      byRoot.set(attDataRootHex, group);
    }
    if (group.attesters.has(attesterIndex)) {
      return InsertOutcome.AlreadyKnown;
    }
    if (group.attesters.size >= MAX_ATTESTERS_PER_DATA) {
      return InsertOutcome.ReachLimit;
    }
    group.attesters.set(attesterIndex, {committeeIndex, signature});
    return InsertOutcome.NewData;
  }

  prune(clockSlot: Slot): void {
    this.lowestPermissibleSlot = Math.max(clockSlot - SLOTS_RETAINED, 0);
    for (const slot of this.bySlot.keys()) {
      if (slot < this.lowestPermissibleSlot) {
        this.bySlot.delete(slot);
      }
    }
  }

  getAttestationCount(): number {
    let count = 0;
    for (const byRoot of this.bySlot.values()) {
      for (const group of byRoot.values()) {
        count += group.attesters.size;
      }
    }
    return count;
  }

  /**
   * `compute_block_attestations` over the pool: the attestations of the block at `state.slot`, at most
   * `MAX_ATTESTATIONS_IZAR` of them with the signatures `attesterSlashings` leave of
   * `MAX_ATTESTATION_SIGNATURES_PER_BLOCK`, at most `MAX_ORBIT_ATTESTATION_SIGNATURES_PER_BLOCK` of the orbit.
   *
   * Data are taken in the order of the reward they bring: the previous slot's, then those still timely for the
   * source flag, then the rest with a target in the previous epoch first, and within a slot the data with more
   * attesters first. An attester is left out once the state credits it with any flag of the target epoch.
   *
   * Gossip validation does not check `data.source`, so data whose source is not the state's justified checkpoint
   * for its target epoch (or whose shuffling differs from the state's) are skipped: `process_attestation` would
   * reject the block.
   */
  getAttestationsForBlock(
    config: Pick<ChainConfig, "IZAR_FORK_EPOCH">,
    forkChoice: IForkChoice,
    state: IBeaconStateView,
    attesterSlashings: AttesterSlashing<ForkPostIzar>[],
    packing?: IzarPackingBudget
  ): Attestation<ForkPostIzar>[] {
    let slashingSignatures = 0;
    for (const slashing of attesterSlashings) {
      slashingSignatures +=
        slashing.attestation1.attestingIndices.length + slashing.attestation2.attestingIndices.length;
    }
    if (packing) packing.slashingSignatures = slashingSignatures;
    let signatureBudget = Math.max(0, MAX_ATTESTATION_SIGNATURES_PER_BLOCK - slashingSignatures);
    let orbitBudget = MAX_ORBIT_ATTESTATION_SIGNATURES_PER_BLOCK;

    const stateSlot = state.slot;
    const stateEpoch = computeEpochAtSlot(stateSlot);
    const groups = this.getCandidateGroups(stateSlot, stateEpoch);
    const validateAttestationDataFn = getValidateAttestationDataFn(config, forkChoice, state);
    const orbitByEpoch = new Map<number, Set<ValidatorIndex>>();
    const attestations: Attestation<ForkPostIzar>[] = [];

    for (const group of groups) {
      if (signatureBudget === 0 || attestations.length === MAX_ATTESTATIONS_IZAR) {
        if (packing) packing.stoppedEarly = true;
        break;
      }

      const {data} = group;
      if (validateAttestationDataFn(data) !== null) continue;
      const epoch = data.target.epoch;
      // Too late for the source flag and a wrong target: the votes earn no flag, so the state would never credit them
      // and every block would pack them again
      if (
        stateSlot - data.slot > TIMELY_SOURCE_INCLUSION_DELAY &&
        !byteArrayEquals(data.target.root, state.getBlockRootAtSlot(computeStartSlotAtEpoch(epoch)))
      ) {
        continue;
      }
      let orbit = orbitByEpoch.get(epoch);
      if (orbit === undefined) {
        orbit = new Set(state.getAttestingSet(epoch).orbit);
        orbitByEpoch.set(epoch, orbit);
      }
      const shuffling = state.getShufflingAtEpoch(epoch);
      const committeesPerSlot = shuffling.committeesPerSlot;

      const included = new Map<ValidatorIndex, Attester>();
      for (const [attesterIndex, attester] of group.attesters) {
        if (signatureBudget === 0) {
          if (packing) packing.stoppedEarly = true;
          break;
        }
        if (attester.committeeIndex >= committeesPerSlot) continue;
        if (this.isCredited(state, stateEpoch, epoch, attesterIndex)) continue;
        if (!getBeaconCommittee(shuffling, data.slot, attester.committeeIndex).includes(attesterIndex)) continue;
        const isOrbit = orbit.has(attesterIndex);
        if (packing) {
          if (isOrbit) packing.eligibleOrbit++;
          else packing.eligibleCore++;
        }
        if (isOrbit && orbitBudget === 0) continue;
        included.set(attesterIndex, attester);
        signatureBudget--;
        if (isOrbit) orbitBudget--;
      }
      if (included.size === 0) continue;

      attestations.push(computeAttestationFromGroup(shuffling, data, included));
    }

    if (packing) {
      packing.signatureBudget = signatureBudget;
      packing.orbitBudget = orbitBudget;
    }
    return attestations;
  }

  private getCandidateGroups(stateSlot: Slot, stateEpoch: number): DataGroup[] {
    const slots: Slot[] = [];
    for (const slot of this.bySlot.keys()) {
      if (slot + MIN_ATTESTATION_INCLUSION_DELAY <= stateSlot && computeEpochAtSlot(slot) + 1 >= stateEpoch) {
        slots.push(slot);
      }
    }
    const rank = (slot: Slot): number => {
      const delay = stateSlot - slot;
      if (delay === MIN_ATTESTATION_INCLUSION_DELAY) return 0;
      if (delay <= TIMELY_SOURCE_INCLUSION_DELAY) return 1;
      return computeEpochAtSlot(slot) < stateEpoch ? 2 : 3;
    };
    slots.sort((a, b) => rank(a) - rank(b) || b - a);

    const groups: DataGroup[] = [];
    for (const slot of slots) {
      const byRoot = this.bySlot.get(slot);
      if (byRoot === undefined) continue;
      groups.push(...Array.from(byRoot.values()).sort((a, b) => b.attesters.size - a.attesters.size));
    }
    return groups;
  }

  private isCredited(state: IBeaconStateView, stateEpoch: number, epoch: number, index: ValidatorIndex): boolean {
    if (!isStatePostAltair(state)) return false;
    const flags =
      epoch === stateEpoch ? state.getCurrentEpochParticipation(index) : state.getPreviousEpochParticipation(index);
    return flags !== 0;
  }
}

/** `compute_attestation_from_group`: signatures in attester order, bits in the order of the committees */
function computeAttestationFromGroup(
  shuffling: ReturnType<IBeaconStateView["getShufflingAtEpoch"]>,
  data: phase0.AttestationData,
  attesters: Map<ValidatorIndex, Attester>
): Attestation<ForkPostIzar> {
  const committeeIndices = Array.from(new Set(Array.from(attesters.values(), (a) => a.committeeIndex))).sort(
    (a, b) => a - b
  );
  const bits: boolean[] = [];
  for (const committeeIndex of committeeIndices) {
    for (const validatorIndex of getBeaconCommittee(shuffling, data.slot, committeeIndex)) {
      bits.push(attesters.has(validatorIndex));
    }
  }
  const committeeBits = BitArray.fromBitLen(MAX_COMMITTEES_PER_SLOT);
  for (const committeeIndex of committeeIndices) {
    committeeBits.set(committeeIndex, true);
  }
  const signature = Array.from(attesters.keys())
    .sort((a, b) => a - b)
    .map((index) => (attesters.get(index) as Attester).signature);

  return {aggregationBits: BitArray.fromBoolArray(bits), data, signature, committeeBits};
}
