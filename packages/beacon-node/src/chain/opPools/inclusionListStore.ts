import {BitArray, SerializedList} from "@chainsafe/ssz";
import {BeaconConfig} from "@lodestar/config";
import {INCLUSION_LIST_COMMITTEE_SIZE} from "@lodestar/params";
import {RootHex, Slot, ValidatorIndex, bellatrix, heze, ssz} from "@lodestar/types";
import {MapDef, toHex, toRootHex} from "@lodestar/utils";

export enum InclusionListInsertOutcome {
  /** Stored as a new entry. */
  New = "New",
  /** Slot is older than the prune horizon. */
  Old = "Old",
  /** Identical inclusion list already stored. */
  Seen = "Seen",
  /** New equivocation evidence: this validator already has a different inclusion list stored. */
  Equivocating = "Equivocating",
  /** Validator was already marked as an equivocator for this `(slot, dependent_root)`. */
  SubsequentEquivocation = "SubsequentEquivocation",
}

type InclusionListEntry = {
  signedInclusionList: heze.SignedInclusionList;
  /** Positions of the validator in `get_inclusion_list_committee(state, slot)`, several when the committee cycles */
  committeeIndices: number[];
  /** Received before the inclusion list deadline of its slot. */
  timely: boolean;
};

/**
 * Spec `InclusionListStore`: inclusion lists keyed by `(slot, dependent_root)`, one per validator index.
 * The committee position is recorded at insert time (gossip validation resolves it) so the bit-oriented
 * reads need no shuffling lookup. Signed lists are kept so InclusionListsByIndices can serve them.
 * A validator's first list stays stored and an equivocation marks the validator so reads skip it.
 */
export class InclusionListStore {
  /** slot -> dependent_root -> validator index -> entry */
  private readonly inclusionLists = new MapDef<Slot, MapDef<RootHex, Map<ValidatorIndex, InclusionListEntry>>>(
    () => new MapDef<RootHex, Map<ValidatorIndex, InclusionListEntry>>(() => new Map())
  );
  /** slot -> dependent_root -> equivocating validator indices */
  private readonly equivocators = new MapDef<Slot, MapDef<RootHex, Set<ValidatorIndex>>>(
    () => new MapDef<RootHex, Set<ValidatorIndex>>(() => new Set())
  );
  /** slot -> dependent_root -> validator index -> count, for the p2p "first or second message" rule */
  private readonly seenCounts = new MapDef<Slot, MapDef<RootHex, Map<ValidatorIndex, number>>>(
    () => new MapDef<RootHex, Map<ValidatorIndex, number>>(() => new Map())
  );

  private lowestPermissibleSlot = 0;

  constructor(private readonly config: BeaconConfig) {}

  get size(): number {
    let count = 0;
    for (const byDependentRoot of this.inclusionLists.values()) {
      for (const entries of byDependentRoot.values()) {
        count += entries.size;
      }
    }
    return count;
  }

  /**
   * Late lists are stored with `timely=false` rather than dropped: they still count toward the
   * non-timely view used to validate another node's `inclusion_list_bits`.
   */
  process(
    signedInclusionList: heze.SignedInclusionList,
    committeeIndices: number[],
    timely: boolean
  ): InclusionListInsertOutcome {
    const inclusionList = signedInclusionList.message;
    const {slot, validatorIndex} = inclusionList;

    if (slot < this.lowestPermissibleSlot) {
      return InclusionListInsertOutcome.Old;
    }

    const dependentRoot = toRootHex(inclusionList.dependentRoot);
    const stored = this.inclusionLists.getOrDefault(slot).getOrDefault(dependentRoot);

    const entry = stored.get(validatorIndex);
    if (entry !== undefined) {
      if (ssz.heze.InclusionList.equals(entry.signedInclusionList.message, inclusionList)) {
        return InclusionListInsertOutcome.Seen;
      }
      const equivocators = this.equivocators.getOrDefault(slot).getOrDefault(dependentRoot);
      if (equivocators.has(validatorIndex)) {
        return InclusionListInsertOutcome.SubsequentEquivocation;
      }
      equivocators.add(validatorIndex);
      return InclusionListInsertOutcome.Equivocating;
    }

    stored.set(validatorIndex, {signedInclusionList, committeeIndices, timely});
    return InclusionListInsertOutcome.New;
  }

  /** Count a valid message of `validatorIndex` for the first-or-second message gossip rule */
  markSeen(slot: Slot, dependentRoot: RootHex, validatorIndex: ValidatorIndex): void {
    const counts = this.seenCounts.getOrDefault(slot).getOrDefault(dependentRoot);
    counts.set(validatorIndex, (counts.get(validatorIndex) ?? 0) + 1);
  }

  /** Gossip rule: at most two valid messages per validator for a `(slot, dependent_root)` */
  seenTwice(slot: Slot, dependentRoot: RootHex, validatorIndex: ValidatorIndex): boolean {
    return (this.seenCounts.get(slot)?.get(dependentRoot)?.get(validatorIndex) ?? 0) >= 2;
  }

  /** Deduplicated transactions from valid, non-equivocating inclusion lists at `(slot, dependentRoot)`. */
  getInclusionListTransactions(slot: Slot, dependentRoot: RootHex, onlyTimely = true): bellatrix.Transactions {
    const transactions: Uint8Array[] = [];
    const seen = new Set<string>();

    for (const {signedInclusionList} of this.getEligible(slot, dependentRoot, onlyTimely)) {
      for (const transaction of signedInclusionList.message.transactions) {
        const key = toHex(transaction);
        if (!seen.has(key)) {
          seen.add(key);
          transactions.push(transaction);
        }
      }
    }

    return SerializedList.fromArray(transactions);
  }

  /**
   * One transaction list per inclusion list committee position, empty where the member has no valid, non-equivocating
   * (and timely when required) inclusion list. A validator holding several positions contributes its list at each.
   * Transaction order and duplicates are preserved, the execution engine evaluates each list on its own.
   * Spec: https://github.com/ethereum/consensus-specs/pull/5698 heze/inclusion-list.md#new-get_inclusion_lists
   */
  getInclusionLists(slot: Slot, dependentRoot: RootHex, onlyTimely = true): bellatrix.Transactions[] {
    const inclusionLists: bellatrix.Transactions[] = Array.from({length: INCLUSION_LIST_COMMITTEE_SIZE}, () =>
      SerializedList.empty()
    );
    for (const {signedInclusionList, committeeIndices} of this.getEligible(slot, dependentRoot, onlyTimely)) {
      for (const committeeIndex of committeeIndices) {
        inclusionLists[committeeIndex] = signedInclusionList.message.transactions;
      }
    }
    return inclusionLists;
  }

  /** Bit `i` is set when committee member `i` submitted a valid, non-equivocating inclusion list */
  getInclusionListBits(slot: Slot, dependentRoot: RootHex, onlyTimely = true): BitArray {
    const bits = BitArray.fromBitLen(INCLUSION_LIST_COMMITTEE_SIZE);
    for (const {committeeIndices} of this.getEligible(slot, dependentRoot, onlyTimely)) {
      for (const committeeIndex of committeeIndices) {
        bits.set(committeeIndex, true);
      }
    }
    return bits;
  }

  /**
   * True if `bits` has a bit set for every bit set in the local inclusion list bits.
   *
   * Intentionally deviates from the spec by only checking against timely lists, where the proposer would check
   * against every list it observed (only_timely=False in
   * https://github.com/ethereum/consensus-specs/blob/v1.7.0-beta.4/specs/heze/validator.md#signed-execution-payload-bid).
   * A bid that passed gossip must stay eligible, otherwise a list released after the deadline voids every bid and
   * a high early bid with empty bits crowds out the rest without ever paying.
   */
  isInclusionListBitsInclusive(slot: Slot, dependentRoot: RootHex, bits: BitArray): boolean {
    for (const {committeeIndices} of this.getEligible(slot, dependentRoot, true)) {
      if (committeeIndices.some((committeeIndex) => !bits.get(committeeIndex))) {
        return false;
      }
    }
    return true;
  }

  /** Inclusion lists for the given committee positions, to serve InclusionListsByIndices. */
  getByIndices(slot: Slot, dependentRoot: RootHex, indices: BitArray): heze.SignedInclusionList[] {
    const out: heze.SignedInclusionList[] = [];
    for (const {signedInclusionList, committeeIndices} of this.getEligible(slot, dependentRoot, false)) {
      if (committeeIndices.some((committeeIndex) => indices.get(committeeIndex))) {
        out.push(signedInclusionList);
      }
    }
    return out;
  }

  /**
   * Lists are kept one slot past the MIN_SLOTS_FOR_INCLUSION_LISTS_REQUESTS serving window, the lists of slot N are
   * read when the payload of slot N + 1 is processed, which may happen during slot N + 2
   */
  prune(clockSlot: Slot): void {
    const horizon = clockSlot - this.config.MIN_SLOTS_FOR_INCLUSION_LISTS_REQUESTS - 1;

    for (const slot of this.inclusionLists.keys()) {
      if (slot < horizon) {
        this.inclusionLists.delete(slot);
      }
    }
    for (const slot of this.equivocators.keys()) {
      if (slot < horizon) {
        this.equivocators.delete(slot);
      }
    }
    for (const slot of this.seenCounts.keys()) {
      if (slot < horizon) {
        this.seenCounts.delete(slot);
      }
    }

    this.lowestPermissibleSlot = Math.max(horizon, 0);
  }

  /** Entries at `(slot, dependentRoot)` from non-equivocating validators, timely when required. */
  private *getEligible(slot: Slot, dependentRoot: RootHex, onlyTimely: boolean): Generator<InclusionListEntry> {
    const stored = this.inclusionLists.get(slot)?.get(dependentRoot);
    if (!stored || stored.size === 0) {
      return;
    }
    const equivocators = this.equivocators.get(slot)?.get(dependentRoot);

    for (const [validatorIndex, entry] of stored) {
      if (equivocators?.has(validatorIndex)) {
        continue;
      }
      if (onlyTimely && !entry.timely) {
        continue;
      }
      yield entry;
    }
  }
}
