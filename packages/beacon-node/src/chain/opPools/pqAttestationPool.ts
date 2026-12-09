import {BitArray} from "@chainsafe/ssz";
import {
  XMSS_AGGREGATE_MAX_CHILDREN,
  XMSS_SIGNED_SIZE,
  XmssAggregate,
  aggregateXmssSignatures,
} from "@lodestar/native/leanvm";
import {
  MAX_ATTESTATIONS_PQ,
  MAX_COMMITTEES_PER_SLOT_PQ,
  MIN_ATTESTATION_INCLUSION_DELAY_PQ,
  SLOTS_PER_EPOCH,
  TIMELY_HEAD_WEIGHT,
  TIMELY_SOURCE_WEIGHT,
  TIMELY_TARGET_WEIGHT,
} from "@lodestar/params";
import {IBeaconStateView, IBeaconStateViewAltair, computeEpochAtSlot} from "@lodestar/state-transition";
import {CommitteeIndex, Epoch, RootHex, Slot, phase0, pq} from "@lodestar/types";
import {MapDef, byteArrayEquals, intSqrt, sleep} from "@lodestar/utils";
import {Metrics} from "../../metrics/metrics.js";
import {PqMergePlan, PqOperation, PqTelemetry} from "../pq/telemetry/index.js";
import {PqExperiment, PqTiming, PqTimingFields, PqTimingJob, proofId} from "../pq/timing.js";
import {canonicalClaims} from "../pq/verifier.js";
import {InsertOutcome} from "./types.js";
import {pruneBySlot} from "./utils.js";

/** Slots of attestations kept: what a block may still include */
const SLOTS_RETAINED = SLOTS_PER_EPOCH;

/**
 * leanVM's code rate for attestation proofs, as `2^-PROOF_LOG_INV_RATE`. A higher value is a
 * smaller proof and a slower prover.
 */
export const PROOF_LOG_INV_RATE = 2;

/** An aggregate of one committee's attestation, with the proof of its attesters' signatures */
export type PqAggregate = {
  aggregationBits: BitArray;
  aggregate: XmssAggregate;
};

type CommitteeAttestations = {
  committeeSize: number;
  /** Signed claims of single attestations, by the attester's position in the committee */
  signed: Map<number, Uint8Array>;
  /** Proven aggregates, from the network or from `signed` */
  aggregates: PqAggregate[];
  /** The aggregate this node's aggregator of the committee publishes, once its proving has begun */
  local: Promise<PqAggregate> | null;
};

type DataAttestations = {
  data: phase0.AttestationData;
  byCommittee: Map<CommitteeIndex, CommitteeAttestations>;
};

export type PqBlockAttestations = {
  attestations: pq.Attestation[];
  /** One proof of the signatures of every attester of `attestations`. Empty if there are none. */
  proof: Uint8Array;
  /**
   * Where they are from: merged ahead of the slot, merged for this call, or none because the pool
   * has none to add (`empty`) or their merge did not end in time (`late`)
   */
  source: "prepared" | "merged" | "empty" | "late";
};

/** What a proof is for: an aggregator's committee, a block ahead of its slot, or a block in it */
export type PqProofKind = "committee" | "prepare" | "fallback";

/** What a state accepts and what it already has, for a block at one slot */
export type PqAttestationFilters = {
  /** Whether the state accepts an attestation's data: its target epoch and source checkpoint */
  isIncludable: (data: phase0.AttestationData) => boolean;
  /**
   * For a committee of an attestation's data, whether the attester at a position in it already
   * has an attestation for the target epoch in the state
   */
  isOnChain: (data: phase0.AttestationData, committeeIndex: CommitteeIndex) => (position: number) => boolean;
};

/** A committee's attesters in a selection, by position */
type SelectedCommittee = {data: phase0.AttestationData; committeeIndex: CommitteeIndex; positions: number[]};

type Selection = {
  attestations: pq.Attestation[];
  children: XmssAggregate[];
  signed: Uint8Array[];
  committees: SelectedCommittee[];
  /** For each of `children`, then each of `signed`: which of `attestations` it is of */
  childMessages: number[];
  signedMessages: number[];
};

/** The attestations merged for a block, and their proof */
export type PqPreparedBlock = {
  attestations: pq.Attestation[];
  proof: Uint8Array;
  committees: SelectedCommittee[];
  /** Attesters it added to the state it was merged against */
  participation: number;
  /** Candidate number for the block, including a reused committee proof. */
  round: number;
};

/**
 * Margin on the observed merge time per committee, and time to leave before slot start.
 */
const MERGE_TIME_FACTOR = 1.6;
const MERGE_TIME_SLACK_MS = 500;

const SLOTS_PER_EPOCH_SQRT = intSqrt(SLOTS_PER_EPOCH);

/**
 * Attestations from the pq fork on. An attestation carries no signature, so aggregating is
 * proving: this pool keeps the leanXMSS signatures of single attestations and the proofs of
 * aggregates, proves a committee's signatures for an aggregator, and merges proofs into the one a
 * block carries.
 *
 * Proving takes seconds and leanVM runs one proof at a time, so every method that proves is
 * asynchronous and may queue behind another.
 */
export class PqAttestationPool {
  private readonly byRootBySlot = new MapDef<Slot, Map<RootHex, DataAttestations>>(() => new Map());
  private lowestPermissibleSlot = 0;
  /** Attestations merged ahead of the slot of the block they are for */
  private readonly preparedBySlot = new Map<Slot, PqPreparedBlock>();
  /** The merge `prepareBlock` is waiting on */
  private preparation: {blockSlot: Slot; done: Promise<void>} | null = null;
  private merging = false;
  private lastMergeMs = 0;
  private lastMergeCommittees = 0;

  constructor(
    private readonly timing: PqTiming | null = null,
    private readonly metrics: Metrics | null = null,
    private readonly telemetry: PqTelemetry | null = null
  ) {}

  /**
   * Adds a single attestation whose signature is verified. `signed` is its packed signed claim:
   * the attester's public key, the signing root, then the signature.
   */
  addSingle(
    committeeIndex: CommitteeIndex,
    data: phase0.AttestationData,
    dataRootHex: RootHex,
    validatorCommitteeIndex: number,
    committeeSize: number,
    signed: Uint8Array
  ): InsertOutcome {
    if (data.slot < this.lowestPermissibleSlot) return InsertOutcome.Old;
    if (signed.length !== XMSS_SIGNED_SIZE) throw Error(`A signed claim is ${XMSS_SIGNED_SIZE} bytes`);

    const committee = this.getCommittee(data, dataRootHex, committeeIndex, committeeSize);
    if (committee.signed.has(validatorCommitteeIndex)) return InsertOutcome.AlreadyKnown;
    committee.signed.set(validatorCommitteeIndex, signed);
    return InsertOutcome.NewData;
  }

  /**
   * Adds an aggregate of one committee whose proof is verified. `claims` are the claims the proof
   * covers, in any order.
   */
  addAggregate(
    committeeIndex: CommitteeIndex,
    data: phase0.AttestationData,
    dataRootHex: RootHex,
    aggregationBits: BitArray,
    proof: Uint8Array,
    claims: Uint8Array
  ): InsertOutcome {
    if (data.slot < this.lowestPermissibleSlot) return InsertOutcome.Old;

    const committee = this.getCommittee(data, dataRootHex, committeeIndex, aggregationBits.bitLen);
    for (const known of committee.aggregates) {
      if (isSuperset(known.aggregationBits, aggregationBits)) return InsertOutcome.AlreadyKnown;
    }
    committee.aggregates.push({aggregationBits, aggregate: {proof, claims: canonicalClaims(claims)}});
    return InsertOutcome.Aggregated;
  }

  /**
   * For an aggregator: the aggregate `proveAggregate` proved for a committee at the aggregator's
   * cutoff. Without one, the aggregate of every single attestation seen for the committee, with
   * a fresh proof of their signatures. Null if there are none.
   */
  async getAggregate(
    slot: Slot,
    dataRootHex: RootHex,
    committeeIndex: CommitteeIndex
  ): Promise<{data: phase0.AttestationData; aggregate: PqAggregate} | null> {
    const dataAttestations = this.byRootBySlot.get(slot)?.get(dataRootHex);
    const committee = dataAttestations?.byCommittee.get(committeeIndex);
    if (!dataAttestations || !committee) return null;
    if (committee.local === null && committee.signed.size === 0) return null;
    return {data: dataAttestations.data, aggregate: await this.proveLocal(slot, committeeIndex, committee)};
  }

  /**
   * For this node's aggregator of a committee, at its cutoff: proves the single attestations seen
   * for the committee, those of the attestation data most of them are for, and keeps the proof
   * for `getAggregate`. An attestation that comes later is not in it.
   */
  async proveAggregate(slot: Slot, committeeIndex: CommitteeIndex): Promise<void> {
    const committee = this.getLargestCommittee(slot, committeeIndex);
    if (committee) await this.proveLocal(slot, committeeIndex, committee);
  }

  private proveLocal(
    slot: Slot,
    committeeIndex: CommitteeIndex,
    committee: CommitteeAttestations
  ): Promise<PqAggregate> {
    if (committee.local === null) {
      const proving = this.proveSingles(slot, committeeIndex, committee);
      committee.local = proving;
      proving.catch(() => {
        if (committee.local === proving) committee.local = null;
      });
    }
    return committee.local;
  }

  private async proveSingles(
    slot: Slot,
    committeeIndex: CommitteeIndex,
    committee: CommitteeAttestations
  ): Promise<PqAggregate> {
    this.telemetry?.closeCollection(slot, committeeIndex, committee.committeeSize, committee.signed.size);
    // An aggregate from the network may already prove the same signatures
    const bits = signedBits(committee);
    const proven = committee.aggregates.find(({aggregationBits}) => isSameBits(aggregationBits, bits));
    if (proven) return proven;

    const job = this.timing?.job("committee", slot, 0);
    const operation = this.telemetry?.committeeOperation(
      slot,
      committeeIndex,
      committee.committeeSize,
      committee.signed.size
    );
    const aggregate = await this.observe("committee", 0, committee.signed.size, () =>
      proveSigned(committee, job, {committee: committeeIndex}, operation)
    );
    job?.emit("candidate_ready", "ready", {committee: committeeIndex, proof_id: proofId(aggregate.aggregate.proof)});
    committee.aggregates.push(aggregate);
    return aggregate;
  }

  /**
   * Merges the attestations for a block at `blockSlot` ahead of the slot, for
   * `getAttestationsForBlock` to return. Called again, it merges anew if the pool now has more
   * attesters to add than what it holds.
   */
  async prepareBlock(blockSlot: Slot, filters: PqAttestationFilters, msToSlot: number): Promise<void> {
    const done = this.mergeForBlock(blockSlot, filters, msToSlot, this.preparedBySlot.get(blockSlot) ?? null).then(
      (prepared) => {
        if (prepared) this.preparedBySlot.set(blockSlot, prepared);
      }
    );
    this.preparation = {blockSlot, done};
    try {
      await done;
    } finally {
      if (this.preparation?.done === done) this.preparation = null;
    }
  }

  /**
   * Returns a candidate for `blockSlot` if it improves on `held`. Without a usable candidate,
   * reuse an existing committee proof or start the first merge. Once there is a candidate, use
   * `msToSlot` to choose how many committees to merge. `experiment` identifies an observer's work.
   */
  async mergeForBlock(
    blockSlot: Slot,
    filters: PqAttestationFilters,
    msToSlot: number,
    held: PqPreparedBlock | null,
    experiment?: PqExperiment
  ): Promise<PqPreparedBlock | null> {
    const round = (held?.round ?? 0) + 1;
    const isHeldIncludable = held?.attestations.every(({data}) => filters.isIncludable(data)) === true;
    if (!isHeldIncludable) {
      // A gossip aggregate is already a block proof for exactly its own attesters.
      const proven = this.selectProven(blockSlot, filters);
      if (proven) {
        const job = this.timing?.job(round === 1 ? "initial" : "improvement", blockSlot, round, experiment);
        if (job) {
          const id = proofId(proven.proof);
          job.emit("job_outcome", "reused", {proof_id: id});
          job.emit("candidate_ready", "ready", {
            input_proof_count: 1,
            records: 1,
            participation: proven.participation,
            proof_id: id,
            recursive_depth: 0,
            backend_call: false,
          });
        }
        return {...proven, round};
      }
    }
    if (this.merging) return null;

    let selection = this.select(blockSlot, filters);
    if (isHeldIncludable) {
      // Start with at most one native merge until there is a local timing sample.
      const budget =
        this.lastMergeMs > 0
          ? Math.floor(
              ((msToSlot - MERGE_TIME_SLACK_MS) * this.lastMergeCommittees) / (this.lastMergeMs * MERGE_TIME_FACTOR)
            )
          : XMSS_AGGREGATE_MAX_CHILDREN;
      if (msToSlot <= MERGE_TIME_SLACK_MS || budget < 1) return null;
      if (selection.committees.length > budget) {
        const ranked = selection.committees
          .map((committee) => ({
            committee,
            reward: countNew([committee], filters) * getFlagWeight(blockSlot - committee.data.slot),
          }))
          .sort((a, b) => b.reward - a.reward);
        selection = this.select(
          blockSlot,
          filters,
          ranked.slice(0, budget).map(({committee}) => committee)
        );
      }
    }
    const participation = countNew(selection.committees, filters);
    if (participation <= (isHeldIncludable ? countNew(held.committees, filters) : 0)) return null;

    const job = this.timing?.job(round === 1 ? "initial" : "improvement", blockSlot, round, experiment);
    const fields = {
      input_proof_count: selection.children.length,
      records: selection.attestations.length,
      participation,
    };
    // One aggregate and nothing else is its own merge
    const isReuse = selection.children.length === 1 && selection.signed.length === 0;

    this.merging = true;
    try {
      const start = Date.now();
      const {proof} = isReuse
        ? selection.children[0]
        : await this.observe("prepare", selection.children.length, selection.signed.length, () =>
            // What an observer merges is no duty of this node
            timed(job, fields, () => merge(selection, experiment ? undefined : this.mergePlan(blockSlot, selection)))
          );
      if (isReuse) {
        job?.emit("job_outcome", "reused", {proof_id: proofId(proof)});
      } else {
        this.lastMergeMs = Date.now() - start;
        this.lastMergeCommittees = selection.committees.length;
      }
      job?.emit("candidate_ready", "ready", {
        ...fields,
        proof_id: proofId(proof),
        recursive_depth: 0,
        backend_call: !isReuse,
      });
      return {attestations: selection.attestations, proof, committees: selection.committees, participation, round};
    } finally {
      this.merging = false;
    }
  }

  /**
   * For an observer: a proof of the single attestations seen for a committee, those of the
   * attestation data most of them are for. It is not kept, so no aggregator or proposer of this
   * node uses it. Null if there are none.
   */
  async proveCommittee(
    slot: Slot,
    committeeIndex: CommitteeIndex,
    experiment: PqExperiment
  ): Promise<XmssAggregate | null> {
    const most = this.getLargestCommittee(slot, committeeIndex);
    if (!most) return null;
    const job = this.timing?.job("committee", slot, 0, experiment);
    return (await proveSigned(most, job, {committee: committeeIndex})).aggregate;
  }

  /** Of the attestation data seen for a slot, the committee's with the most single attestations */
  private getLargestCommittee(slot: Slot, committeeIndex: CommitteeIndex): CommitteeAttestations | null {
    let most: CommitteeAttestations | null = null;
    for (const {byCommittee} of this.byRootBySlot.get(slot)?.values() ?? []) {
      const committee = byCommittee.get(committeeIndex);
      if (committee && committee.signed.size > (most?.signed.size ?? 0)) most = committee;
    }
    return most;
  }

  /**
   * The attestations for a block at `blockSlot` and the proof of all their signatures: those
   * merged ahead of the slot if the state still accepts them, else merged now. A merge that does
   * not end within `timeoutMs` is given up for a block without attestations, which is worth more
   * than a late one.
   */
  async getAttestationsForBlock(
    blockSlot: Slot,
    filters: PqAttestationFilters,
    timeoutMs: number
  ): Promise<PqBlockAttestations> {
    const packed = await this.packBlock(blockSlot, filters, timeoutMs);
    this.metrics?.opPool.pqAttestationPool.blockSource.inc({source: packed.source});
    return packed;
  }

  private async packBlock(
    blockSlot: Slot,
    filters: PqAttestationFilters,
    timeoutMs: number
  ): Promise<PqBlockAttestations> {
    const deadlineMs = Date.now() + timeoutMs;
    let prepared = this.getPrepared(blockSlot, filters);
    let isPreparing = false;
    if (!prepared && this.preparation?.blockSlot === blockSlot) {
      // The prover runs one proof at a time: a merge started now would only wait behind this one
      const settled = this.preparation.done.catch(() => {}).then(() => false);
      isPreparing = await Promise.race([settled, sleep(timeoutMs).then(() => true)]);
      prepared = this.getPrepared(blockSlot, filters);
    }
    this.timing?.onProposal(
      blockSlot,
      prepared && {
        proof: prepared.proof,
        participation: countNew(prepared.committees, filters),
        records: prepared.attestations.length,
      }
    );
    if (prepared) return {attestations: prepared.attestations, proof: prepared.proof, source: "prepared"};
    if (isPreparing) return {attestations: [], proof: new Uint8Array(0), source: "late"};

    const selection = this.select(blockSlot, filters);
    const {attestations, children, signed, committees} = selection;
    if (attestations.length === 0) return {attestations, proof: new Uint8Array(0), source: "empty"};

    const job = this.timing?.job("fallback", blockSlot, 1);
    const fields = {
      input_proof_count: children.length,
      records: attestations.length,
      participation: countNew(committees, filters),
    };
    const merging = this.observe("fallback", children.length, signed.length, () =>
      timed(job, fields, () => merge(selection, this.mergePlan(blockSlot, selection)))
    );
    // Once given up, its failure is no one's to handle
    merging.catch(() => {});
    const merged = await Promise.race([merging, sleep(Math.max(deadlineMs - Date.now(), 0)).then(() => null)]);
    if (merged === null) return {attestations: [], proof: new Uint8Array(0), source: "late"};
    return {attestations, proof: merged.proof, source: "merged"};
  }

  private async observe<T>(
    work: PqProofKind,
    children: number,
    signatures: number,
    prove: () => Promise<T>
  ): Promise<T> {
    const metrics = this.metrics?.opPool.pqAttestationPool;
    metrics?.proofChildren.observe({work}, children);
    metrics?.proofSignatures.observe({work}, signatures);
    const timer = metrics?.proofTime.startTimer({work});
    try {
      return await prove();
    } finally {
      timer?.();
    }
  }

  private mergePlan(blockSlot: Slot, {attestations}: Selection): PqMergePlan | undefined {
    return this.telemetry?.mergePlan(
      blockSlot,
      attestations.map(({data}) => data.slot)
    );
  }

  /** What was merged for a block at `blockSlot`, if the state accepts every attestation of it */
  private getPrepared(blockSlot: Slot, {isIncludable}: PqAttestationFilters): PqPreparedBlock | null {
    const prepared = this.preparedBySlot.get(blockSlot);
    return prepared?.attestations.every(({data}) => isIncludable(data)) ? prepared : null;
  }

  private *includableData(blockSlot: Slot, {isIncludable}: PqAttestationFilters): Generator<DataAttestations> {
    const slots = Array.from(this.byRootBySlot.keys())
      .filter((slot) => slot + MIN_ATTESTATION_INCLUSION_DELAY_PQ <= blockSlot && slot + SLOTS_PER_EPOCH >= blockSlot)
      .sort((a, b) => b - a);
    for (const slot of slots) {
      for (const entry of (this.byRootBySlot.get(slot) as Map<RootHex, DataAttestations>).values()) {
        if (isIncludable(entry.data)) yield entry;
      }
    }
  }

  /** The verified committee aggregate that would credit the most attesters on this head. */
  private selectProven(blockSlot: Slot, filters: PqAttestationFilters): Omit<PqPreparedBlock, "round"> | null {
    let best: {committee: SelectedCommittee; aggregate: PqAggregate; participation: number} | null = null;
    for (const {data, byCommittee} of this.includableData(blockSlot, filters)) {
      for (const [committeeIndex, committee] of byCommittee) {
        const onChain = filters.isOnChain(data, committeeIndex);
        for (const aggregate of committee.aggregates) {
          const positions = aggregate.aggregationBits.getTrueBitIndexes();
          const participation = positions.reduce((count, position) => count + Number(!onChain(position)), 0);
          if (participation > (best?.participation ?? 0)) {
            best = {committee: {data, committeeIndex, positions}, aggregate, participation};
          }
        }
      }
    }
    if (!best) return null;
    const {committee, aggregate, participation} = best;
    const committeeBits = BitArray.fromBitLen(MAX_COMMITTEES_PER_SLOT_PQ);
    committeeBits.set(committee.committeeIndex, true);
    return {
      attestations: [{data: committee.data, committeeBits, aggregationBits: aggregate.aggregationBits.clone()}],
      committees: [committee],
      proof: aggregate.aggregate.proof,
      participation,
    };
  }

  /**
   * The attestations to add to a block at `blockSlot`, and what proves them. A committee that
   * adds no attester to the state is left out, as proving it again buys nothing.
   */
  private select(blockSlot: Slot, filters: PqAttestationFilters, only?: SelectedCommittee[]): Selection {
    const attestations: pq.Attestation[] = [];
    const children: XmssAggregate[] = [];
    const signed: Uint8Array[] = [];
    const committees: SelectedCommittee[] = [];
    const childMessages: number[] = [];
    const signedMessages: number[] = [];

    // Newest first: recent attestations earn the proposer more
    for (const {data, byCommittee} of this.includableData(blockSlot, filters)) {
      if (attestations.length >= MAX_ATTESTATIONS_PQ) break;

      // An on chain aggregate covers the committees of one attestation data, in committee order
      const committeeBits = BitArray.fromBitLen(MAX_COMMITTEES_PER_SLOT_PQ);
      const bits: boolean[] = [];
      for (const committeeIndex of Array.from(byCommittee.keys()).sort((a, b) => a - b)) {
        if (only && !only.some((candidate) => candidate.data === data && candidate.committeeIndex === committeeIndex))
          continue;
        const committee = byCommittee.get(committeeIndex) as CommitteeAttestations;
        // The largest aggregate, and beside it the single attestations it lacks: one that came
        // after the aggregator proved, or all of them if no aggregate reached this node
        const best = bestAggregate(committee);
        const committeeBitsArr = best ? best.aggregationBits.clone() : BitArray.fromBitLen(committee.committeeSize);
        const lacking: Uint8Array[] = [];
        for (const [position, signedClaim] of committee.signed) {
          if (committeeBitsArr.get(position)) continue;
          committeeBitsArr.set(position, true);
          lacking.push(signedClaim);
        }
        const positions = committeeBitsArr.getTrueBitIndexes();
        if (positions.every(filters.isOnChain(data, committeeIndex))) continue;

        if (best) {
          children.push(best.aggregate);
          childMessages.push(attestations.length);
        }
        signed.push(...lacking);
        for (let i = 0; i < lacking.length; i++) signedMessages.push(attestations.length);
        bits.push(...committeeBitsArr.toBoolArray());
        committeeBits.set(committeeIndex, true);
        committees.push({data, committeeIndex, positions});
      }
      if (bits.length === 0) continue;
      attestations.push({aggregationBits: BitArray.fromBoolArray(bits), data, committeeBits});
    }

    return {attestations, children, signed, committees, childMessages, signedMessages};
  }

  /** Every aggregate held, for the API */
  getAll(bySlot?: Slot): {data: phase0.AttestationData; committeeIndex: CommitteeIndex; aggregate: PqAggregate}[] {
    const out = [];
    for (const [slot, byRoot] of this.byRootBySlot) {
      if (bySlot !== undefined && slot !== bySlot) continue;
      for (const {data, byCommittee} of byRoot.values()) {
        for (const [committeeIndex, committee] of byCommittee) {
          for (const aggregate of committee.aggregates) out.push({data, committeeIndex, aggregate});
        }
      }
    }
    return out;
  }

  prune(clockSlot: Slot): void {
    pruneBySlot(this.byRootBySlot, clockSlot, SLOTS_RETAINED);
    for (const blockSlot of this.preparedBySlot.keys()) {
      if (blockSlot < clockSlot) this.preparedBySlot.delete(blockSlot);
    }
    this.lowestPermissibleSlot = Math.max(clockSlot - SLOTS_RETAINED, 0);
  }

  private getCommittee(
    data: phase0.AttestationData,
    dataRootHex: RootHex,
    committeeIndex: CommitteeIndex,
    committeeSize: number
  ): CommitteeAttestations {
    const byRoot = this.byRootBySlot.getOrDefault(data.slot);
    let dataAttestations = byRoot.get(dataRootHex);
    if (!dataAttestations) {
      dataAttestations = {data, byCommittee: new Map()};
      byRoot.set(dataRootHex, dataAttestations);
    }
    let committee = dataAttestations.byCommittee.get(committeeIndex);
    if (!committee) {
      committee = {committeeSize, signed: new Map(), aggregates: [], local: null};
      dataAttestations.byCommittee.set(committeeIndex, committee);
    }
    return committee;
  }
}

/** The target epochs an attestation in a block at `blockSlot` may have */
export function includableTargetEpochs(blockEpoch: Epoch): Epoch[] {
  return blockEpoch === 0 ? [0] : [blockEpoch - 1, blockEpoch];
}

/** The filters of `state`, the state a block at `blockSlot` is built on, dialed to that slot */
export function getPqAttestationFilters(state: IBeaconStateView, blockSlot: Slot): PqAttestationFilters {
  const blockEpoch = computeEpochAtSlot(blockSlot);
  const stateAltair = state as IBeaconStateViewAltair;
  return {
    isIncludable: (data) => {
      const justified =
        data.target.epoch === blockEpoch
          ? state.currentJustifiedCheckpoint
          : data.target.epoch === blockEpoch - 1
            ? state.previousJustifiedCheckpoint
            : null;
      return (
        justified !== null && data.source.epoch === justified.epoch && byteArrayEquals(data.source.root, justified.root)
      );
    },
    isOnChain: (data, committeeIndex) => {
      const committee = state.getBeaconCommittee(data.slot, committeeIndex);
      const participation =
        data.target.epoch === blockEpoch
          ? stateAltair.currentEpochParticipation
          : stateAltair.previousEpochParticipation;
      return (position) => participation[committee[position]] !== 0;
    },
  };
}

/**
 * The weight of the flags a correct attestation sets when a block includes it `inclusionDelay`
 * slots after its own, which is what its attesters and the proposer are rewarded by
 *
 * https://github.com/ethereum/consensus-specs/blob/66f143ec87da07452e3059b0954584014043125e/specs/_features/pq/beacon-chain.md#modified-get_attestation_participation_flag_indices
 */
function getFlagWeight(inclusionDelay: number): number {
  let weight = TIMELY_TARGET_WEIGHT;
  if (inclusionDelay <= SLOTS_PER_EPOCH_SQRT) weight += TIMELY_SOURCE_WEIGHT;
  if (inclusionDelay === MIN_ATTESTATION_INCLUSION_DELAY_PQ) weight += TIMELY_HEAD_WEIGHT;
  return weight;
}

/** Attesters of `committees` without an attestation for their target epoch in the state */
function countNew(committees: SelectedCommittee[], {isOnChain}: PqAttestationFilters): number {
  let count = 0;
  for (const {data, committeeIndex, positions} of committees) {
    const onChain = isOnChain(data, committeeIndex);
    for (const position of positions) {
      if (!onChain(position)) count++;
    }
  }
  return count;
}

function signedBits(committee: CommitteeAttestations): BitArray {
  const bits = BitArray.fromBitLen(committee.committeeSize);
  for (const position of committee.signed.keys()) bits.set(position, true);
  return bits;
}

async function proveSigned(
  committee: CommitteeAttestations,
  job?: PqTimingJob,
  fields?: PqTimingFields,
  operation?: PqOperation
): Promise<PqAggregate> {
  const aggregationBits = signedBits(committee);
  const prove = (): Promise<XmssAggregate> =>
    aggregateXmssSignatures([], Buffer.concat(Array.from(committee.signed.values())), PROOF_LOG_INV_RATE);
  const aggregate = await timed(
    job,
    {...fields, signature_count: committee.signed.size, committee_size: committee.committeeSize},
    () => (operation ? operation.run("committee", prove) : prove())
  );
  return {aggregationBits, aggregate};
}

function timed(
  job: PqTimingJob | undefined,
  fields: PqTimingFields,
  prove: () => Promise<XmssAggregate>
): Promise<XmssAggregate> {
  return job ? job.run(prove, fields) : prove();
}

function bestAggregate(committee: CommitteeAttestations): PqAggregate | null {
  let best: PqAggregate | null = null;
  let bestCount = 0;
  for (const aggregate of committee.aggregates) {
    const count = aggregate.aggregationBits.getTrueBitIndexes().length;
    if (count > bestCount) {
      best = aggregate;
      bestCount = count;
    }
  }
  return best;
}

function isSameBits(a: BitArray, b: BitArray): boolean {
  return a.bitLen === b.bitLen && Buffer.compare(a.uint8Array, b.uint8Array) === 0;
}

function isSuperset(a: BitArray, b: BitArray): boolean {
  if (a.bitLen !== b.bitLen) return false;
  for (let i = 0; i < a.uint8Array.length; i++) {
    if ((a.uint8Array[i] & b.uint8Array[i]) !== b.uint8Array[i]) return false;
  }
  return true;
}

/**
 * One proof of everything `children` and `signed` claim. leanVM merges a bounded number of
 * children at once, so more are merged in rounds.
 */
async function merge(
  {children, signed, childMessages, signedMessages}: Selection,
  plan?: PqMergePlan
): Promise<XmssAggregate> {
  if (children.length === 1 && signed.length === 0) return children[0];

  type Proven = {aggregate: XmssAggregate; messages: Set<number>};
  // One call into the prover, and the attestation data its inputs are of
  const call = async (group: Proven[], raw: Uint8Array, rawMessages: number[], isLast: boolean): Promise<Proven> => {
    const messages = new Set(rawMessages);
    for (const proven of group) {
      for (const message of proven.messages) messages.add(message);
    }
    const prove = (): Promise<XmssAggregate> =>
      aggregateXmssSignatures(
        group.map(({aggregate}) => aggregate),
        raw,
        PROOF_LOG_INV_RATE
      );
    const aggregate = await (plan
      ? plan.call(group.length, rawMessages.length, messages.size).run(isLast ? "proposal" : "intermediate", prove)
      : prove());
    return {aggregate, messages};
  };

  let level: Proven[] = children.map((aggregate, i) => ({aggregate, messages: new Set([childMessages[i]])}));
  let raw: Uint8Array = Buffer.concat(signed);
  let rawMessages = signedMessages;
  while (level.length > XMSS_AGGREGATE_MAX_CHILDREN) {
    const next: Proven[] = [];
    for (let i = 0; i < level.length; i += XMSS_AGGREGATE_MAX_CHILDREN) {
      const group = level.slice(i, i + XMSS_AGGREGATE_MAX_CHILDREN);
      // The single attestations ride with the first group
      next.push(group.length === 1 && raw.length === 0 ? group[0] : await call(group, raw, rawMessages, false));
      raw = Buffer.alloc(0);
      rawMessages = [];
    }
    level = next;
  }
  return (await call(level, raw, rawMessages, true)).aggregate;
}
