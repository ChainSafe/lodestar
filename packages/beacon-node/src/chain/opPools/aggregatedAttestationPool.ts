import {BitArray} from "@chainsafe/ssz";
import {BeaconConfig, ChainConfig} from "@lodestar/config";
import {IForkChoice} from "@lodestar/fork-choice";
import {Signature, aggregateSignatures} from "@lodestar/native/blst";
import {
  ForkName,
  ForkSeq,
  MAX_ATTESTATIONS_ELECTRA,
  MAX_COMMITTEES_PER_SLOT,
  MIN_ATTESTATION_INCLUSION_DELAY,
  SLOTS_PER_EPOCH,
  TIMELY_HEAD_FLAG_INDEX,
  TIMELY_HEAD_WEIGHT,
  TIMELY_SOURCE_FLAG_INDEX,
  TIMELY_SOURCE_WEIGHT,
  TIMELY_TARGET_FLAG_INDEX,
  TIMELY_TARGET_WEIGHT,
  isForkPostDeneb,
  isForkPostElectra,
} from "@lodestar/params";
import {
  EffectiveBalanceIncrements,
  G2_POINT_AT_INFINITY,
  IBeaconStateView,
  RootCache,
  computeEpochAtSlot,
  computeSlotsSinceEpochStart,
  computeStartSlotAtEpoch,
  getAttestationParticipationStatus,
  isIzarUpgradeEpoch,
  isStatePostAltair,
  isStatePostGloas,
} from "@lodestar/state-transition";
import {Attestation, Epoch, RootHex, Slot, electra, isElectraAttestation, phase0, ssz} from "@lodestar/types";
import {Logger, MapDef, assert, byteArrayEquals, toRootHex} from "@lodestar/utils";
import {Metrics} from "../../metrics/metrics.js";
import {IntersectResult, intersectUint8Arrays} from "../../util/bitArray.js";
import {getShufflingDependentRoot} from "../../util/dependentRoot.js";
import {ShufflingCache} from "../shufflingCache.js";
import {SingleAttestationPool, SinglesForCommittee} from "./singleAttestationPool.js";
import {InsertOutcome} from "./types.js";
import {pruneBySlot, signatureFromBytesNoCheck} from "./utils.js";

type DataRootHex = string;

type CommitteeIndex = number;

/**
 * for electra, this is to consolidate aggregated attestations of the same attestation data into a single attestation to be included in block
 * note that this is local definition in this file and it's NOT validator consolidation
 */
export type AttestationsConsolidation = {
  byCommittee: Map<CommitteeIndex, AttestationNonParticipant>;
  /**
   * Single attestations of committee members that no aggregate in `byCommittee` covers, a committee may have both.
   * Disjoint from `byCommittee` by construction so the signatures can be aggregated together
   */
  singlesByCommittee: Map<CommitteeIndex, SinglesForCommittee>;
  attData: phase0.AttestationData;
  totalNewSeenEffectiveBalance: number;
  newSeenAttesters: number;
  notSeenAttesters: number;
  /** total number of attesters across all committees in this consolidation */
  totalAttesters: number;
  /** part of `totalNewSeenEffectiveBalance` contributed by `singlesByCommittee` */
  singlesNewSeenEffectiveBalance: number;
  /** part of `newSeenAttesters` contributed by `singlesByCommittee` */
  singlesNewSeenAttesters: number;
  /** sum of participation flag weights this consolidation earns, set when scoring */
  weight: number;
};

/**
 * This function returns not seen participation for a given epoch and slot and committee index.
 * Return an empty set if all validators are seen, or null if the committee cannot be computed (e.g. missing shuffling).
 */
type GetNotSeenValidatorsFn = (epoch: Epoch, slot: Slot, committeeIndex: number) => Set<number> | null;

/**
 * Invalid attestation data reasons, this is useful to track in metrics.
 */
export enum InvalidAttestationData {
  InvalidTargetEpoch = "invalid_target_epoch",
  InvalidSourceCheckPoint = "invalid_source_checkpoint",
  BlockNotInForkChoice = "block_not_in_fork_choice",
  CannotGetShufflingDependentRoot = "cannot_get_shuffling_dependent_root",
  IncorrectDependentRoot = "incorrect_dependent_root",
}

/**
 * Validate attestation data for inclusion in a block.
 * Returns InvalidAttestationData if attestation data is invalid, null otherwise.
 */
type ValidateAttestationDataFn = (attData: phase0.AttestationData) => InvalidAttestationData | null;

/**
 * Limit the max attestations with the same AttestationData.
 * Processing cost increases with each new attestation. This number is not backed by data.
 * After merging AggregatedAttestationPool, gather numbers from a real network and investigate
 * how does participation looks like in attestations.
 */
const MAX_RETAINED_ATTESTATIONS_PER_GROUP = 4;

/**
 * This is the same to MAX_RETAINED_ATTESTATIONS_PER_GROUP but for electra.
 * As monitored in hoodi, max attestations per group could be up to > 10. But since electra we can
 * consolidate attestations across committees, so we can just pick up to 8 attestations per group.
 * Also the MatchingDataAttestationGroup.getAttestationsForBlock() is improved not to have to scan each
 * committee member for previous slot.
 */
const MAX_RETAINED_ATTESTATIONS_PER_GROUP_ELECTRA = 8;

/**
 * For electra, there is on chain aggregation of attestations across committees, so we can just pick up to 8
 * attestations per group, sort by scores to get first 8.
 * The new algorithm helps not to include useless attestations so we usually cannot get up to 8.
 * The more consolidations we have per block, the less likely we have to scan all slots in the pool.
 * This is max attestations returned per group, it does not make sense to have this number greater
 * than MAX_RETAINED_ATTESTATIONS_PER_GROUP_ELECTRA or MAX_ATTESTATIONS_ELECTRA.
 */
const MAX_ATTESTATIONS_PER_GROUP_ELECTRA = Math.min(
  MAX_RETAINED_ATTESTATIONS_PER_GROUP_ELECTRA,
  MAX_ATTESTATIONS_ELECTRA
);

/**
 * Bounds the single attestation signatures decoded and aggregated synchronously in block production. Without
 * aggregates (e.g. during non-finality) the pool can hold far more uncovered singles than a block needs.
 * The budget is spent in scan order, also by candidates that later miss the top MAX_ATTESTATIONS_ELECTRA
 * As tested on Nov 2026, we never this many not-seen attesters on mainnet.
 */
const MAX_SINGLE_ATTESTATIONS_PER_BLOCK = 1024;

/** Same to https://github.com/ethereum/consensus-specs/blob/v1.5.0/specs/altair/beacon-chain.md#has_flag */
const TIMELY_SOURCE = 1 << TIMELY_SOURCE_FLAG_INDEX;
const TIMELY_TARGET = 1 << TIMELY_TARGET_FLAG_INDEX;
const TIMELY_HEAD = 1 << TIMELY_HEAD_FLAG_INDEX;

export enum ScannedSlotsTerminationReason {
  MaxConsolidationReached = "max_consolidation_reached",
  ScannedAllSlots = "scanned_all_slots",
  SlotBeforePreviousEpoch = "slot_before_previous_epoch",
}

/**
 * Maintain a pool of aggregated attestations. Attestations can be retrieved for inclusion in a block
 * or api. The returned attestations are aggregated to maximize the number of validators that can be
 * included.
 * Note that we want to remove attestations with attesters that were included in the chain.
 */
export class AggregatedAttestationPool {
  /**
   * post electra, different committees could have the same AttData and we have to consolidate attestations of the same
   * data to be included in block, so we should group by data before index
   * // TODO: make sure it does not affect performance for pre electra forks
   */
  private readonly attestationGroupByIndexByDataHexBySlot = new MapDef<
    Slot,
    Map<DataRootHex, Map<CommitteeIndex, MatchingDataAttestationGroup>>
  >(() => new Map<DataRootHex, Map<CommitteeIndex, MatchingDataAttestationGroup>>());
  private lowestPermissibleSlot = 0;

  constructor(
    private readonly config: BeaconConfig,
    private readonly metrics: Metrics | null = null,
    private readonly logger: Logger | null = null
  ) {
    metrics?.opPool.aggregatedAttestationPool.attDataPerSlot.addCollect(() => this.onScrapeMetrics(metrics));
  }

  add(
    attestation: Attestation,
    dataRootHex: RootHex,
    attestingIndicesCount: number,
    committee: Uint32Array
  ): InsertOutcome {
    const slot = attestation.data.slot;
    const lowestPermissibleSlot = this.lowestPermissibleSlot;

    // Reject any attestations that are too old.
    if (slot < lowestPermissibleSlot) {
      return InsertOutcome.Old;
    }

    const attestationGroupByIndexByDataHash = this.attestationGroupByIndexByDataHexBySlot.getOrDefault(slot);
    let attestationGroupByIndex = attestationGroupByIndexByDataHash.get(dataRootHex);
    if (!attestationGroupByIndex) {
      attestationGroupByIndex = new Map<CommitteeIndex, MatchingDataAttestationGroup>();
      attestationGroupByIndexByDataHash.set(dataRootHex, attestationGroupByIndex);
    }

    let committeeIndex: number | null;

    if (isForkPostElectra(this.config.getForkName(slot))) {
      if (!isElectraAttestation(attestation)) {
        throw Error(`Attestation should be type electra.Attestation for slot ${slot}`);
      }
      committeeIndex = attestation.committeeBits.getSingleTrueBit();
    } else {
      if (isElectraAttestation(attestation)) {
        throw Error(`Attestation should be type phase0.Attestation for slot ${slot}`);
      }
      committeeIndex = attestation.data.index;
    }
    // this should not happen because attestation should be validated before reaching this
    assert.notNull(committeeIndex, "Committee index should not be null in aggregated attestation pool");
    let attestationGroup = attestationGroupByIndex.get(committeeIndex);
    if (!attestationGroup) {
      attestationGroup = new MatchingDataAttestationGroup(this.config, committee, attestation.data);
      attestationGroupByIndex.set(committeeIndex, attestationGroup);
    }

    return attestationGroup.add({
      attestation,
      trueBitsCount: attestingIndicesCount,
    });
  }

  /** Remove attestations which are too old to be included in a block. */
  prune(clockSlot: Slot): void {
    const fork = this.config.getForkName(clockSlot);

    const slotsToRetain = isForkPostDeneb(fork)
      ? // Post deneb, attestations from current and previous epoch can be included
        computeSlotsSinceEpochStart(clockSlot, computeEpochAtSlot(clockSlot) - 1)
      : // Before deneb, only retain SLOTS_PER_EPOCH slots
        SLOTS_PER_EPOCH;

    pruneBySlot(this.attestationGroupByIndexByDataHexBySlot, clockSlot, slotsToRetain);
    this.lowestPermissibleSlot = Math.max(clockSlot - slotsToRetain, 0);
  }

  getAttestationsForBlock(
    fork: ForkName,
    forkChoice: IForkChoice,
    shufflingCache: ShufflingCache,
    state: IBeaconStateView,
    singleAttestationPool: SingleAttestationPool
  ): Attestation[] {
    const forkSeq = ForkSeq[fork];
    if (forkSeq < ForkSeq.electra) {
      throw new Error("Does not support producing blocks for pre-electra forks anymore");
    }

    return this.getAttestationsForBlockElectra(fork, forkChoice, shufflingCache, state, singleAttestationPool);
  }

  /**
   * Get attestations to be included in an electra block. Returns up to $MAX_ATTESTATIONS_ELECTRA items.
   * Single attestations fill committee members that no picked aggregate covers, see `addSinglesToConsolidation`
   */
  getAttestationsForBlockElectra(
    fork: ForkName,
    forkChoice: IForkChoice,
    shufflingCache: ShufflingCache,
    state: IBeaconStateView,
    singleAttestationPool: SingleAttestationPool
  ): electra.Attestation[] {
    const stateSlot = state.slot;
    const stateEpoch = state.epoch;
    const statePrevEpoch = stateEpoch - 1;
    const rootCache = new RootCache(state);
    const gloasState = isStatePostGloas(state) ? state : null;

    const notSeenValidatorsFn = getNotSeenValidatorsFn(this.config, shufflingCache, state);
    const validateAttestationDataFn = getValidateAttestationDataFn(this.config, forkChoice, state);

    const slots = Array.from(
      new Set([...this.attestationGroupByIndexByDataHexBySlot.keys(), ...singleAttestationPool.getStoredSlots()])
    ).sort((a, b) => b - a);
    // Track score of each `AttestationsConsolidation`
    const consolidations = new Map<AttestationsConsolidation, number>();
    let remainingSingles = MAX_SINGLE_ATTESTATIONS_PER_BLOCK;
    let scannedSlots = 0;
    let stopReason: ScannedSlotsTerminationReason | null = null;
    const missingShufflingCommitteesByEpoch = new Map<Epoch, number>();
    // reset so that inclusion distances not scanned for this block do not keep values of a previous block
    this.metrics?.opPool.aggregatedAttestationPool.packedAttestations.returnedAttestations.reset();
    this.metrics?.opPool.aggregatedAttestationPool.packedAttestations.scannedAttestations.reset();
    slot: for (const slot of slots) {
      // a slot may only have single attestations, e.g. votes for a minority head that nobody aggregated
      const attestationGroupByIndexByDataHash =
        this.attestationGroupByIndexByDataHexBySlot.get(slot) ??
        new Map<DataRootHex, Map<CommitteeIndex, MatchingDataAttestationGroup>>();
      const singlesDataBySlot =
        remainingSingles > 0
          ? singleAttestationPool.getDataRoots(slot)
          : new Map<DataRootHex, phase0.AttestationData>();

      const epoch = computeEpochAtSlot(slot);
      if (epoch < statePrevEpoch) {
        // we process slot in desc order, this means next slot is not eligible, we should stop
        stopReason = ScannedSlotsTerminationReason.SlotBeforePreviousEpoch;
        break;
      }

      // validateAttestation condition: Attestation target epoch not in previous or current epoch
      if (!(epoch === stateEpoch || epoch === statePrevEpoch)) {
        continue; // Invalid attestations
      }

      // validateAttestation condition: Attestation slot not within inclusion window
      if (!(slot + MIN_ATTESTATION_INCLUSION_DELAY <= stateSlot)) {
        // this should not happen as slot is decreased so no need to track in metric
        continue; // Invalid attestations
      }

      const inclusionDistance = stateSlot - slot;
      let returnedAttestationsPerSlot = 0;
      let totalAttestationsPerSlot = 0;
      // CommitteeIndex    0           1            2    ...   Consolidation (sameAttDataCons)
      // Attestations    att00  ---   att10  ---  att20  ---   0 (att 00 10 20)
      //                 att01  ---     -    ---  att21  ---   1 (att 01 __ 21)
      //                   -    ---     -    ---  att22  ---   2 (att __ __ 22)
      const dataRootHexes = new Set([...attestationGroupByIndexByDataHash.keys(), ...singlesDataBySlot.keys()]);
      for (const dataRootHex of dataRootHexes) {
        if (remainingSingles === 0 && !attestationGroupByIndexByDataHash.has(dataRootHex)) {
          continue;
        }
        const attestationGroupByIndex =
          attestationGroupByIndexByDataHash.get(dataRootHex) ?? new Map<CommitteeIndex, MatchingDataAttestationGroup>();
        // sameAttDataCons could be up to MAX_ATTESTATIONS_PER_GROUP_ELECTRA
        const sameAttDataCons: AttestationsConsolidation[] = [];
        const attData = attestationGroupByIndex.values().next().value?.data ?? singlesDataBySlot.get(dataRootHex);
        if (attData === undefined) {
          this.metrics?.opPool.aggregatedAttestationPool.packedAttestations.emptyAttestationData.inc();
          continue;
        }

        const invalidAttDataReason = validateAttestationDataFn(attData);
        if (invalidAttDataReason !== null) {
          this.metrics?.opPool.aggregatedAttestationPool.packedAttestations.invalidAttestationData.inc({
            reason: invalidAttDataReason,
          });
          continue;
        }

        // committee members not on chain and not covered by any picked aggregate, owned by this loop
        const remainingNotSeenByCommittee = new Map<CommitteeIndex, Set<number>>();
        for (const [committeeIndex, attestationGroup] of attestationGroupByIndex.entries()) {
          const notSeenCommitteeMembers = notSeenValidatorsFn(epoch, slot, committeeIndex);
          if (notSeenCommitteeMembers === null) {
            // skip this committee instead of failing the whole block production, other epochs may still have shuffling
            missingShufflingCommitteesByEpoch.set(epoch, (missingShufflingCommitteesByEpoch.get(epoch) ?? 0) + 1);
            continue;
          }
          if (notSeenCommitteeMembers.size === 0) {
            this.metrics?.opPool.aggregatedAttestationPool.packedAttestations.seenCommittees.inc();
            continue;
          }

          // cannot apply this optimization like pre-electra because consolidation needs to be done across committees:
          // "after 2 slots, there are a good chance that we have 2 * MAX_ATTESTATIONS_ELECTRA attestations and break the for loop early"

          // TODO: Is it necessary to validateAttestation for:
          // - Attestation committee index not within current committee count
          // - Attestation aggregation bits length does not match committee length
          //
          // These properties should not change after being validate in gossip
          // IF they have to be validated, do it only with one attestation per group since same data
          // The committeeCountPerSlot can be precomputed once per slot
          const getAttestationGroupResult = attestationGroup.getAttestationsForBlock(
            fork,
            state.effectiveBalanceIncrements,
            notSeenCommitteeMembers,
            MAX_ATTESTATIONS_PER_GROUP_ELECTRA
          );
          const attestationsSameGroup = getAttestationGroupResult.result;
          returnedAttestationsPerSlot += attestationsSameGroup.length;
          totalAttestationsPerSlot += getAttestationGroupResult.totalAttestations;
          // notSeenCommitteeMembers of the last pick are the ones no pick covers, it's a new Set (not the cached one)
          remainingNotSeenByCommittee.set(
            committeeIndex,
            attestationsSameGroup.at(-1)?.notSeenCommitteeMembers ?? notSeenCommitteeMembers
          );

          for (const [i, attestationNonParticipation] of attestationsSameGroup.entries()) {
            // sameAttDataCons shares the same index for different committees so we use index `i` here
            if (sameAttDataCons[i] === undefined) {
              sameAttDataCons[i] = newConsolidation(attestationNonParticipation.attestation.data);
            }
            const sameAttDataCon = sameAttDataCons[i];
            // committeeIndex was from a map so it should be unique, but just in case
            if (!sameAttDataCon.byCommittee.has(committeeIndex)) {
              sameAttDataCon.byCommittee.set(committeeIndex, attestationNonParticipation);
              sameAttDataCon.totalNewSeenEffectiveBalance += attestationNonParticipation.newSeenEffectiveBalance;
              sameAttDataCon.newSeenAttesters += attestationNonParticipation.newSeenAttesters;
              sameAttDataCon.notSeenAttesters += attestationNonParticipation.notSeenCommitteeMembers.size;
              sameAttDataCon.totalAttesters += attestationGroup.committee.length;
            }
          }
        } // all committees are processed

        for (const committeeIndex of singleAttestationPool.getCommitteeIndices(slot, dataRootHex)) {
          if (remainingSingles === 0) {
            break;
          }
          // a committee with no aggregate for this data starts from on chain participation (cached set, read only)
          const notSeenCommitteeMembers =
            remainingNotSeenByCommittee.get(committeeIndex) ?? notSeenValidatorsFn(epoch, slot, committeeIndex);
          if (notSeenCommitteeMembers === null || notSeenCommitteeMembers.size === 0) {
            continue;
          }

          const singles = singleAttestationPool.getUncovered(
            slot,
            dataRootHex,
            committeeIndex,
            notSeenCommitteeMembers,
            state.effectiveBalanceIncrements,
            remainingSingles
          );
          if (singles !== null) {
            // the first consolidation holds the best aggregate of every committee, adding singles to it costs no
            // extra attestation in the block. It's created if this data has no aggregate at all
            sameAttDataCons[0] ??= newConsolidation(attData);
            addSinglesToConsolidation(sameAttDataCons[0], committeeIndex, singles, notSeenCommitteeMembers.size);
            remainingSingles -= singles.newSeenAttesters;
          }
        }

        this.metrics?.opPool.aggregatedAttestationPool.packedAttestations.returnedAttestations.set(
          {inclusionDistance},
          returnedAttestationsPerSlot
        );
        this.metrics?.opPool.aggregatedAttestationPool.packedAttestations.scannedAttestations.set(
          {inclusionDistance},
          totalAttestationsPerSlot
        );

        // after all committees are processed, we have a list of sameAttDataCons
        for (const consolidation of sameAttDataCons) {
          // Score attestations by profitability to maximize proposer reward
          const {flags} = getAttestationParticipationStatus(
            ForkSeq[fork],
            consolidation.attData,
            inclusionDistance,
            stateEpoch,
            rootCache,
            gloasState?.executionPayloadAvailability ?? null,
            gloasState?.latestBlockHeader.slot ?? null
          );

          consolidation.weight =
            ((flags & TIMELY_SOURCE) === TIMELY_SOURCE ? TIMELY_SOURCE_WEIGHT : 0) +
            ((flags & TIMELY_TARGET) === TIMELY_TARGET ? TIMELY_TARGET_WEIGHT : 0) +
            ((flags & TIMELY_HEAD) === TIMELY_HEAD ? TIMELY_HEAD_WEIGHT : 0);

          const score = consolidation.totalNewSeenEffectiveBalance * consolidation.weight;

          consolidations.set(consolidation, score);
          // bound the max consolidation candidates, does not likely happen on mainnet through
          if (consolidations.size >= MAX_ATTESTATIONS_ELECTRA * 4) {
            stopReason = ScannedSlotsTerminationReason.MaxConsolidationReached;
            break slot;
          }
        }
      }

      // finished processing a slot
      scannedSlots++;
    }

    for (const [epoch, missingCommittees] of missingShufflingCommitteesByEpoch) {
      this.metrics?.opPool.aggregatedAttestationPool.packedAttestations.missingShufflingCommittees.inc(
        missingCommittees
      );
      this.logger?.debug("Missing shuffling when packing attestations, skipped committees", {
        slot: stateSlot,
        epoch,
        decisionRoot: state.getShufflingDecisionRoot(epoch),
        missingCommittees,
      });
    }

    this.metrics?.opPool.aggregatedAttestationPool.packedAttestations.totalConsolidations.set(consolidations.size);

    const sortedConsolidationsByScore = Array.from(consolidations.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([consolidation, _]) => consolidation);

    // on chain aggregation is expensive, only do it after all
    const packedAttestationsMetrics = this.metrics?.opPool.aggregatedAttestationPool.packedAttestations;
    const packedAttestations: electra.Attestation[] = [];
    const packedConsolidations: AttestationsConsolidation[] = [];
    // reset so that indexes beyond the packed attestations of this block do not keep values of a previous block
    packedAttestationsMetrics?.committeeCount.reset();
    packedAttestationsMetrics?.totalAttesters.reset();
    packedAttestationsMetrics?.nonParticipation.reset();
    packedAttestationsMetrics?.inclusionDistance.reset();
    packedAttestationsMetrics?.newSeenAttesters.reset();
    packedAttestationsMetrics?.totalEffectiveBalance.reset();
    for (const consolidation of sortedConsolidationsByScore) {
      if (packedAttestations.length >= MAX_ATTESTATIONS_ELECTRA) {
        break;
      }

      const attestation = aggregateConsolidation(consolidation);
      const committeeCount = attestation.committeeBits.getTrueBitIndexes().length;
      // The point at infinity is not a valid aggregate signature, exclude it from the block
      if (byteArrayEquals(attestation.signature, G2_POINT_AT_INFINITY)) {
        this.logger?.debug("Excluding aggregate with infinity signature", {
          slot: stateSlot,
          attestationSlot: attestation.data.slot,
          committees: committeeCount,
        });
        continue;
      }

      const i = packedAttestations.push(attestation) - 1;
      packedConsolidations.push(consolidation);

      // record metrics of packed attestations
      packedAttestationsMetrics?.committeeCount.set({index: i}, committeeCount);
      packedAttestationsMetrics?.totalAttesters.set({index: i}, consolidation.totalAttesters);
      packedAttestationsMetrics?.nonParticipation.set({index: i}, consolidation.notSeenAttesters);
      packedAttestationsMetrics?.inclusionDistance.set({index: i}, stateSlot - attestation.data.slot);
      packedAttestationsMetrics?.newSeenAttesters.set({index: i}, consolidation.newSeenAttesters);
      packedAttestationsMetrics?.totalEffectiveBalance.set({index: i}, consolidation.totalNewSeenEffectiveBalance);
    }

    // value is proportional to the proposer reward of the attestations, singles are disjoint from aggregates
    // so their part is exactly what they add on top of an aggregates only block
    let totalValue = 0;
    let singlesValue = 0;
    let newSeenAttesters = 0;
    let singlesNewSeenAttesters = 0;
    let singlesNewSeenEffectiveBalance = 0;
    let singlesOnlyConsolidations = 0;
    let singlesCommittees = 0;
    const singlesNewSeenAttestersByInclusionDistance = new Map<number, number>();
    for (const consolidation of packedConsolidations) {
      totalValue += consolidation.totalNewSeenEffectiveBalance * consolidation.weight;
      singlesValue += consolidation.singlesNewSeenEffectiveBalance * consolidation.weight;
      newSeenAttesters += consolidation.newSeenAttesters;
      singlesNewSeenAttesters += consolidation.singlesNewSeenAttesters;
      if (consolidation.singlesNewSeenAttesters > 0) {
        const inclusionDistance = stateSlot - consolidation.attData.slot;
        singlesNewSeenAttestersByInclusionDistance.set(
          inclusionDistance,
          (singlesNewSeenAttestersByInclusionDistance.get(inclusionDistance) ?? 0) +
            consolidation.singlesNewSeenAttesters
        );
      }
      singlesNewSeenEffectiveBalance += consolidation.singlesNewSeenEffectiveBalance;
      singlesCommittees += consolidation.singlesByCommittee.size;
      if (consolidation.byCommittee.size === 0) {
        singlesOnlyConsolidations++;
      }
    }
    packedAttestationsMetrics?.attestationValue.inc({source: "aggregate"}, totalValue - singlesValue);
    packedAttestationsMetrics?.attestationValue.inc({source: "single"}, singlesValue);
    packedAttestationsMetrics?.blockNewSeenAttesters.set(newSeenAttesters);
    packedAttestationsMetrics?.singlesValueRatio.observe(totalValue > 0 ? singlesValue / totalValue : 0);
    packedAttestationsMetrics?.singlesNewSeenAttesters.observe(singlesNewSeenAttesters);
    // reset so that distances of a previous block do not keep stale values, the gauge then sums to the last block
    packedAttestationsMetrics?.singlesNewSeenAttestersByInclusionDistance.reset();
    for (const [inclusionDistance, count] of singlesNewSeenAttestersByInclusionDistance) {
      packedAttestationsMetrics?.singlesNewSeenAttestersByInclusionDistance.set({inclusionDistance}, count);
    }
    packedAttestationsMetrics?.singlesNewSeenEffectiveBalance.observe(singlesNewSeenEffectiveBalance);
    packedAttestationsMetrics?.singlesOnlyConsolidations.observe(singlesOnlyConsolidations);
    packedAttestationsMetrics?.singlesFoldedCommittees.observe(singlesCommittees);
    this.logger?.debug("Packed single attestations into block", {
      slot: stateSlot,
      singlesNewSeenAttesters,
      singlesNewSeenEffectiveBalance,
      singlesCommittees,
      singlesOnlyConsolidations,
      packedAttestations: packedAttestations.length,
    });

    if (stopReason === null) {
      stopReason = ScannedSlotsTerminationReason.ScannedAllSlots;
    }
    // only one reason per block, reset so that other reasons do not keep values of a previous block
    packedAttestationsMetrics?.scannedSlots.reset();
    packedAttestationsMetrics?.scannedSlots.set({reason: stopReason}, scannedSlots);
    packedAttestationsMetrics?.poolSlots.set(slots.length);

    return packedAttestations;
  }

  /**
   * Get all attestations optionally filtered by `attestation.data.slot`
   * Note this function is not fork aware and can potentially return a mix
   * of phase0.Attestations and electra.Attestations.
   * Caller of this function is expected to filtered result if they desire
   * a homogenous array.
   * @param bySlot slot to filter, `bySlot === attestation.data.slot`
   */
  getAll(bySlot?: Slot): Attestation[] {
    let attestationGroupsArr: Map<CommitteeIndex, MatchingDataAttestationGroup>[];
    if (bySlot === undefined) {
      attestationGroupsArr = Array.from(this.attestationGroupByIndexByDataHexBySlot.values()).flatMap((byIndex) =>
        Array.from(byIndex.values())
      );
    } else {
      const attestationGroupsByIndex = this.attestationGroupByIndexByDataHexBySlot.get(bySlot);
      if (!attestationGroupsByIndex) return [];
      attestationGroupsArr = Array.from(attestationGroupsByIndex.values());
    }

    const attestations: Attestation[] = [];
    for (const attestationGroups of attestationGroupsArr) {
      for (const attestationGroup of attestationGroups.values()) {
        attestations.push(...attestationGroup.getAttestations());
      }
    }
    // The point at infinity is not a valid aggregate signature, do not serve such an aggregate
    return attestations.filter((attestation) => !byteArrayEquals(attestation.signature, G2_POINT_AT_INFINITY));
  }

  private onScrapeMetrics(metrics: Metrics): void {
    const poolMetrics = metrics.opPool.aggregatedAttestationPool;
    const allSlots = Array.from(this.attestationGroupByIndexByDataHexBySlot.keys());

    // last item is current slot, we want the previous one, if available.
    const previousSlot = allSlots.length > 1 ? (allSlots.at(-2) ?? null) : null;

    let attestationCount = 0;
    let attestationDataCount = 0;

    // always record the previous slot because the current slot may not be finished yet, we may receive more attestations
    if (previousSlot !== null) {
      const groupByIndexByDataHex = this.attestationGroupByIndexByDataHexBySlot.get(previousSlot);
      if (groupByIndexByDataHex != null) {
        poolMetrics.attDataPerSlot.set(groupByIndexByDataHex.size);

        let maxAttestations = 0;
        let committeeCount = 0;
        for (const groupByIndex of groupByIndexByDataHex.values()) {
          attestationDataCount += groupByIndex.size;
          for (const group of groupByIndex.values()) {
            const attestationCountInGroup = group.getAttestationCount();
            maxAttestations = Math.max(maxAttestations, attestationCountInGroup);
            poolMetrics.attestationsPerCommittee.observe(attestationCountInGroup);
            committeeCount += 1;

            attestationCount += attestationCountInGroup;
          }
        }
        poolMetrics.maxAttestationsPerCommittee.set(maxAttestations);
        poolMetrics.committeesPerSlot.set(committeeCount);
      }
    }

    for (const [slot, attestationGroupByIndexByDataHex] of this.attestationGroupByIndexByDataHexBySlot) {
      // We have already updated attestationDataCount and attestationCount when looping over `previousSlot`
      if (slot === previousSlot) {
        continue;
      }
      for (const attestationGroupByIndex of attestationGroupByIndexByDataHex.values()) {
        attestationDataCount += attestationGroupByIndex.size;
        for (const attestationGroup of attestationGroupByIndex.values()) {
          attestationCount += attestationGroup.getAttestationCount();
        }
      }
    }

    poolMetrics.size.set(attestationCount);
    poolMetrics.uniqueData.set(attestationDataCount);
  }
}

interface AttestationWithIndex {
  attestation: Attestation;
  trueBitsCount: number;
}

type AttestationNonParticipant = {
  attestation: Attestation;
  // this was `notSeenAttesterCount` in pre-electra
  // since electra, we prioritize total effective balance over attester count
  // as attestation value can vary significantly between validators due to EIP-7251
  // this is only updated and used in removeBySeenValidators function
  newSeenEffectiveBalance: number;
  newSeenAttesters: number;
  notSeenCommitteeMembers: Set<number>;
};

type GetAttestationsGroupResult = {
  result: AttestationNonParticipant[];
  totalAttestations: number;
};

/**
 * Maintain a pool of AggregatedAttestation which all share the same AttestationData.
 * Preaggregate into smallest number of attestations.
 * When getting attestations to be included in a block, sort by number of attesters.
 * Use committee instead of aggregationBits to improve performance.
 */
export class MatchingDataAttestationGroup {
  private readonly attestations: AttestationWithIndex[] = [];

  constructor(
    private readonly config: BeaconConfig,
    readonly committee: Uint32Array,
    readonly data: phase0.AttestationData
  ) {}

  getAttestationCount(): number {
    return this.attestations.length;
  }

  /**
   * Add an attestation.
   * Try to preaggregate to existing attestations if possible.
   * If it's a subset of an existing attestations, it's not neccesrary to add to our pool.
   * If it's a superset of an existing attestation, remove the existing attestation and add new.
   */
  add(attestation: AttestationWithIndex): InsertOutcome {
    const newBits = attestation.attestation.aggregationBits;

    const indicesToRemove = [];

    for (const [i, prevAttestation] of this.attestations.entries()) {
      const prevBits = prevAttestation.attestation.aggregationBits;

      switch (intersectUint8Arrays(newBits.uint8Array, prevBits.uint8Array)) {
        case IntersectResult.Subset:
        case IntersectResult.Equal:
          // this new attestation is actually a subset of an existing one, don't want to add it
          return InsertOutcome.AlreadyKnown;

        case IntersectResult.Exclusive:
          // no intersection
          aggregateInto(prevAttestation, attestation);
          return InsertOutcome.Aggregated;

        case IntersectResult.Superset:
          // newBits superset of prevBits
          // this new attestation is superset of an existing one, remove existing one
          indicesToRemove.push(i);
      }
    }

    // Added new data
    for (const index of indicesToRemove.reverse()) {
      // TODO: .splice performance warning
      this.attestations.splice(index, 1);
    }

    this.attestations.push(attestation);

    const maxRetained = isForkPostElectra(this.config.getForkName(this.data.slot))
      ? MAX_RETAINED_ATTESTATIONS_PER_GROUP_ELECTRA
      : MAX_RETAINED_ATTESTATIONS_PER_GROUP;

    // Remove the attestations with less participation
    if (this.attestations.length > maxRetained) {
      // ideally we should sort by effective balance but there is no state/effectiveBalance here
      // it's rare to see > 8 attestations per group in electra anyway
      this.attestations.sort((a, b) => b.trueBitsCount - a.trueBitsCount);
      this.attestations.splice(maxRetained, this.attestations.length - maxRetained);
    }

    return InsertOutcome.NewData;
  }

  /**
   * Get AttestationNonParticipant for this groups of same attestation data.
   * @param notSeenCommitteeMembers not seen committee members, i.e. indices in the same committee (starting from 0 till (committee.size - 1))
   * @returns an array of AttestationNonParticipant
   */
  getAttestationsForBlock(
    fork: ForkName,
    effectiveBalanceIncrements: EffectiveBalanceIncrements,
    notSeenCommitteeMembers: Set<number>,
    maxAttestation: number
  ): GetAttestationsGroupResult {
    const attestations: AttestationNonParticipant[] = [];
    const excluded = new Set<Attestation>();
    for (let i = 0; i < maxAttestation; i++) {
      const mostValuableAttestation = this.getMostValuableAttestation(
        fork,
        effectiveBalanceIncrements,
        notSeenCommitteeMembers,
        excluded
      );

      if (mostValuableAttestation === null) {
        // stop looking for attestation because all attesters are seen or no attestation has missing attesters
        break;
      }

      attestations.push(mostValuableAttestation);
      excluded.add(mostValuableAttestation.attestation);
      // this will narrow down the notSeenCommitteeMembers for the next iteration
      // so usually it will not take much time, however it could take more time during
      // non-finality of the network when there is low participation, but in this case
      // we pre-aggregate aggregated attestations and bound the total attestations per group
      notSeenCommitteeMembers = mostValuableAttestation.notSeenCommitteeMembers;
    }

    return {result: attestations, totalAttestations: this.attestations.length};
  }

  /**
   * Select the attestation with the highest total effective balance of not seen validators.
   */
  private getMostValuableAttestation(
    fork: ForkName,
    effectiveBalanceIncrements: EffectiveBalanceIncrements,
    notSeenCommitteeMembers: Set<number>,
    excluded: Set<Attestation>
  ): AttestationNonParticipant | null {
    if (notSeenCommitteeMembers.size === 0) {
      // no more attesters to consider
      return null;
    }

    const isPostElectra = isForkPostElectra(fork);

    let maxNewSeenEffectiveBalance = 0;
    let mostValuableAttestation: AttestationNonParticipant | null = null;
    for (const {attestation} of this.attestations) {
      if (
        (isPostElectra && !isElectraAttestation(attestation)) ||
        (!isPostElectra && isElectraAttestation(attestation))
      ) {
        continue;
      }

      if (excluded.has(attestation)) {
        continue;
      }

      const notSeen = new Set<number>();

      // we prioritize total effective balance over attester count
      let newSeenEffectiveBalance = 0;
      let newSeenAttesters = 0;
      const {aggregationBits} = attestation;
      for (const notSeenIndex of notSeenCommitteeMembers) {
        if (aggregationBits.get(notSeenIndex)) {
          newSeenEffectiveBalance += effectiveBalanceIncrements[this.committee[notSeenIndex]];
          newSeenAttesters++;
        } else {
          notSeen.add(notSeenIndex);
        }
      }

      if (newSeenEffectiveBalance > maxNewSeenEffectiveBalance) {
        maxNewSeenEffectiveBalance = newSeenEffectiveBalance;
        mostValuableAttestation = {
          attestation,
          newSeenEffectiveBalance,
          newSeenAttesters,
          notSeenCommitteeMembers: notSeen,
        };
      }
    }

    return mostValuableAttestation;
  }

  /** Get attestations for API. */
  getAttestations(): Attestation[] {
    return this.attestations.map((attestation) => attestation.attestation);
  }
}

export function aggregateInto(attestation1: AttestationWithIndex, attestation2: AttestationWithIndex): void {
  // Merge bits of attestation2 into attestation1
  attestation1.attestation.aggregationBits.mergeOrWith(attestation2.attestation.aggregationBits);

  const signature1 = signatureFromBytesNoCheck(attestation1.attestation.signature);
  const signature2 = signatureFromBytesNoCheck(attestation2.attestation.signature);
  attestation1.attestation.signature = aggregateSignatures([signature1, signature2]).toBytes();
}

/**
 * Electra and after: Block proposer consolidates attestations with the same
 * attestation data from different committee into a single attestation
 * https://github.com/ethereum/consensus-specs/blob/aba6345776aa876dad368cab27fbbb23fae20455/specs/_features/eip7549/validator.md?plain=1#L39
 */
export function aggregateConsolidation({
  byCommittee,
  singlesByCommittee,
  attData,
}: AttestationsConsolidation): electra.Attestation {
  const committeeBits = BitArray.fromBitLen(MAX_COMMITTEES_PER_SLOT);
  // TODO: can we improve this?
  let aggregationBits: boolean[] = [];
  const signatures: Signature[] = [];
  const sortedCommittees = Array.from(new Set([...byCommittee.keys(), ...singlesByCommittee.keys()])).sort(
    (a, b) => a - b
  );
  for (const committeeIndex of sortedCommittees) {
    const attestation = byCommittee.get(committeeIndex)?.attestation;
    const singles = singlesByCommittee.get(committeeIndex);
    let committeeAggregationBits: boolean[];
    if (attestation !== undefined) {
      committeeAggregationBits = attestation.aggregationBits.toBoolArray();
      signatures.push(signatureFromBytesNoCheck(attestation.signature));
    } else if (singles !== undefined) {
      committeeAggregationBits = new Array<boolean>(singles.committeeSize).fill(false);
    } else {
      continue;
    }

    // singles are disjoint from the aggregate of the same committee, see addSinglesToConsolidation
    for (const {validatorCommitteeIndex, single} of singles?.singles ?? []) {
      committeeAggregationBits[validatorCommitteeIndex] = true;
      signatures.push(signatureFromBytesNoCheck(single.signature));
    }
    committeeBits.set(committeeIndex, true);
    aggregationBits = [...aggregationBits, ...committeeAggregationBits];
  }
  return {
    aggregationBits: BitArray.fromBoolArray(aggregationBits),
    data: attData,
    committeeBits,
    signature: aggregateSignatures(signatures).toBytes(),
  };
}

function newConsolidation(attData: phase0.AttestationData): AttestationsConsolidation {
  return {
    byCommittee: new Map(),
    singlesByCommittee: new Map(),
    attData,
    totalNewSeenEffectiveBalance: 0,
    newSeenAttesters: 0,
    notSeenAttesters: 0,
    totalAttesters: 0,
    singlesNewSeenEffectiveBalance: 0,
    singlesNewSeenAttesters: 0,
    weight: 0,
  };
}

/**
 * Add single attestations of committee members that no picked aggregate covers. They are disjoint from every picked
 * aggregate of the same committee, so their signatures can be aggregated with the committee's aggregate.
 * @param notSeenCommitteeMembersCount committee members still not seen before adding these singles
 */
function addSinglesToConsolidation(
  consolidation: AttestationsConsolidation,
  committeeIndex: CommitteeIndex,
  singles: SinglesForCommittee,
  notSeenCommitteeMembersCount: number
): void {
  consolidation.singlesByCommittee.set(committeeIndex, singles);
  consolidation.totalNewSeenEffectiveBalance += singles.newSeenEffectiveBalance;
  consolidation.newSeenAttesters += singles.newSeenAttesters;
  consolidation.singlesNewSeenEffectiveBalance += singles.newSeenEffectiveBalance;
  consolidation.singlesNewSeenAttesters += singles.newSeenAttesters;
  if (consolidation.byCommittee.has(committeeIndex)) {
    // these members were counted as not seen by the aggregate of this committee
    consolidation.notSeenAttesters -= singles.newSeenAttesters;
  } else {
    consolidation.totalAttesters += singles.committeeSize;
    consolidation.notSeenAttesters += notSeenCommitteeMembersCount - singles.newSeenAttesters;
  }
}

/**
 * Pre-compute participation from a IBeaconStateView, for use to check if an attestation's committee
 * has already attested or not.
 */
export function getNotSeenValidatorsFn(
  config: BeaconConfig,
  shufflingCache: ShufflingCache,
  state: IBeaconStateView
): GetNotSeenValidatorsFn {
  const stateSlot = state.slot;
  if (config.getForkName(stateSlot) === ForkName.phase0) {
    throw new Error("getNotSeenValidatorsFn is not supported phase0 state");
  }
  if (!isStatePostAltair(state)) {
    throw new Error("Expected Altair state for participation tracking");
  }

  // altair and future forks
  // Get attestations to be included in an altair block.
  // Attestations are sorted by inclusion distance then number of attesters.
  // Attestations should pass the validation when processing attestations in state-transition.
  // check for altair block already
  const previousParticipation = state.previousEpochParticipation;
  const currentParticipation = state.currentEpochParticipation;
  const stateEpoch = computeEpochAtSlot(stateSlot);
  // this function could be called multiple times with same slot + committeeIndex
  const cachedNotSeenValidators = new Map<string, Set<number>>();

  return (epoch: Epoch, slot: Slot, committeeIndex: number) => {
    const participationStatus =
      epoch === stateEpoch ? currentParticipation : epoch === stateEpoch - 1 ? previousParticipation : null;

    if (participationStatus === null) {
      return null;
    }
    const cacheKey = slot + "_" + committeeIndex;
    let notSeenCommitteeMembers = cachedNotSeenValidators.get(cacheKey);
    if (notSeenCommitteeMembers !== undefined) {
      return notSeenCommitteeMembers;
    }

    const decisionRoot = state.getShufflingDecisionRoot(computeEpochAtSlot(slot));
    const committee = shufflingCache.getBeaconCommitteeOrNull(epoch, decisionRoot, slot, committeeIndex);
    if (committee === null) {
      // attestations in the pool were validated against a cached shuffling of the previous or current epoch,
      // so a miss is a ShufflingCache bug. Return null so the caller tracks it via metrics/logs without failing
      // block production. Don't fall back to the state's shuffling, that would hide the bug
      return null;
    }
    notSeenCommitteeMembers = new Set<number>();
    for (const [i, validatorIndex] of committee.entries()) {
      // no need to check flagIsTimelySource as if validator is not seen, it's participation status is 0
      // attestations for the previous slot are not included in the state, so we don't need to check for them
      if (slot === stateSlot - 1 || participationStatus[validatorIndex] === 0) {
        notSeenCommitteeMembers.add(i);
      }
    }
    cachedNotSeenValidators.set(cacheKey, notSeenCommitteeMembers);
    // an empty set means all validators are seen, we don't need to check for any attestations of same committee again
    return notSeenCommitteeMembers;
  };
}

/**
 * This returns a function to validate if an attestation data is compatible to a state.
 *
 * Attestation data is validated by:
 * - Validate the source checkpoint
 * - Validate shuffling using beacon block root and target epoch
 *
 * Here we always validate the source checkpoint, and cache beacon block root + target epoch
 * to avoid running the same shuffling validation multiple times.
 *
 * See also: https://github.com/ChainSafe/lodestar/issues/4333
 */
export function getValidateAttestationDataFn(
  config: Pick<ChainConfig, "IZAR_FORK_EPOCH">,
  forkChoice: IForkChoice,
  state: IBeaconStateView
): ValidateAttestationDataFn {
  const cachedValidatedAttestationData = new Map<string, InvalidAttestationData | null>();
  const {previousJustifiedCheckpoint, currentJustifiedCheckpoint} = state;
  const stateEpoch = state.epoch;
  return (attData: phase0.AttestationData) => {
    const targetEpoch = attData.target.epoch;
    let justifiedCheckpoint: phase0.Checkpoint;
    // simple check first
    if (targetEpoch === stateEpoch) {
      justifiedCheckpoint = currentJustifiedCheckpoint;
    } else if (targetEpoch === stateEpoch - 1) {
      justifiedCheckpoint = previousJustifiedCheckpoint;
    } else {
      return InvalidAttestationData.InvalidTargetEpoch;
    }

    if (!ssz.phase0.Checkpoint.equals(attData.source, justifiedCheckpoint)) {
      return InvalidAttestationData.InvalidSourceCheckPoint;
    }

    // Shuffling can't have changed if we're in the first few epochs
    // Also we can't look back 2 epochs if target epoch is 1 or less
    if (stateEpoch < 2 || targetEpoch < 2) {
      // null means valid
      return null;
    }

    // valid attestation data does not depend on slot and index
    const beaconBlockRootHex = toRootHex(attData.beaconBlockRoot);
    const cacheKey = beaconBlockRootHex + targetEpoch;
    let invalidReasonOrNull = cachedValidatedAttestationData.get(cacheKey);
    if (invalidReasonOrNull === undefined) {
      invalidReasonOrNull = isValidShuffling(config, forkChoice, state, beaconBlockRootHex, targetEpoch);
      cachedValidatedAttestationData.set(cacheKey, invalidReasonOrNull);
    }
    return invalidReasonOrNull;
  };
}

/**
 * Validate the shuffling of an attestation data against the current state.
 * Return `null` if the shuffling is valid, otherwise return an `InvalidAttestationData` reason.
 */
function isValidShuffling(
  config: Pick<ChainConfig, "IZAR_FORK_EPOCH">,
  forkChoice: IForkChoice,
  state: IBeaconStateView,
  blockRootHex: RootHex,
  targetEpoch: Epoch
): InvalidAttestationData | null {
  // Otherwise the shuffling is determined by the block at the end of the target epoch
  // minus the shuffling lookahead (usually 2). We call this the "pivot".
  // The Izar upgrade epoch is decided by the last block before it
  const pivotSlot = isIzarUpgradeEpoch(config, targetEpoch)
    ? computeStartSlotAtEpoch(targetEpoch) - 1
    : computeStartSlotAtEpoch(targetEpoch - 1) - 1;
  const stateDependentRoot = toRootHex(state.getBlockRootAtSlot(pivotSlot));

  // Use fork choice's view of the block DAG to quickly evaluate whether the attestation's
  // pivot block is the same as the current state's pivot block. If it is, then the
  // attestation's shuffling is the same as the current state's.
  // To account for skipped slots, find the first block at *or before* the pivot slot.
  const beaconBlockRootHex = blockRootHex;
  const beaconBlock = forkChoice.getBlockHexDefaultStatus(beaconBlockRootHex);
  if (!beaconBlock) {
    return InvalidAttestationData.BlockNotInForkChoice;
  }

  let attestationDependentRoot: string;
  try {
    // should not use forkChoice.getDependentRoot directly, see https://github.com/ChainSafe/lodestar/issues/7651
    // attestationDependentRoot = forkChoice.getDependentRoot(beaconBlock, EpochDifference.previous);
    attestationDependentRoot = getShufflingDependentRoot(
      config,
      forkChoice,
      targetEpoch,
      computeEpochAtSlot(beaconBlock.slot),
      beaconBlock
    );
  } catch (_) {
    // getDependent root may throw error if the dependent root of attestation data is prior to finalized slot
    // ignore this attestation data in that case since we're not sure it's compatible to the state
    // see https://github.com/ChainSafe/lodestar/issues/4743
    return InvalidAttestationData.CannotGetShufflingDependentRoot;
  }

  if (attestationDependentRoot !== stateDependentRoot) {
    return InvalidAttestationData.IncorrectDependentRoot;
  }

  // If the dependent root matches, then the shuffling is valid.
  return null;
}
