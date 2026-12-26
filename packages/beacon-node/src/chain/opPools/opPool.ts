import {BeaconConfig} from "@lodestar/config";
import {type PubkeyCache} from "@lodestar/native/pubkeys";
import {
  BLS_WITHDRAWAL_PREFIX,
  FAR_FUTURE_EPOCH,
  ForkAll,
  ForkName,
  ForkPostIzar,
  ForkSeq,
  MAX_ATTESTER_SLASHINGS,
  MAX_ATTESTER_SLASHINGS_ELECTRA,
  MAX_ATTESTER_SLASHINGS_IZAR,
  MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK,
  MAX_BLS_TO_EXECUTION_CHANGES,
  MAX_PROPOSER_SLASHINGS,
  MAX_VOLUNTARY_EXITS,
  XMSS_SIGNATURE_SIZE,
} from "@lodestar/params";
import {
  IBeaconStateView,
  assertValidAttesterSlashing,
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
  getAttesterSlashableIndices,
  getAttesterSlashingSignatureSets,
  getProposerSlashingSignatureSets,
  getValidatorFromStateBytes,
} from "@lodestar/state-transition";
import {
  AttesterSlashing,
  Domain,
  Epoch,
  SignedBeaconBlock,
  Slot,
  ValidatorIndex,
  capella,
  phase0,
  ssz,
  sszTypesFor,
} from "@lodestar/types";
import {Logger, byteArrayEquals, fromHex, toRootHex} from "@lodestar/utils";
import {IBeaconDb} from "../../db/index.js";
import {Metrics} from "../../metrics/metrics.js";
import {SignedBLSToExecutionChangeVersioned} from "../../util/types.js";
import {IBlsVerifier} from "../bls/interface.js";
import {BlockType} from "../interface.js";
import {BlockProductionStep} from "../produceBlock/produceBlockBody.js";
import {isIzarAttesterSlashing, verifyIzarAttesterSlashingSignatures} from "../validation/attesterSlashing.js";
import {toStateXmssSignatureSet, verifyXmssSignatureSets} from "../xmss.js";
import {
  SlashingVerification,
  attesterSlashingsDisabledAtSlot,
  getAttesterSlashingSignatureDomains,
  getProposerSlashingSignatureDomain,
  getSlashableXmssPubkeys,
  isValidBlsToExecutionChangeForBlockInclusion,
  isVerifiedWithKeyOfState,
  loadEntries,
  persistDiff,
} from "./utils.js";

type HexRoot = string;
type AttesterSlashingCached = {
  attesterSlashing: AttesterSlashing;
  intersectingIndices: number[];
  verification: SlashingVerification<[Domain, Domain]>;
};
type ProposerSlashingCached = {
  proposerSlashing: phase0.ProposerSlashing;
  verification: SlashingVerification<[Domain]>;
};

export class OpPool {
  /** Map of uniqueId(AttesterSlashing) -> AttesterSlashing */
  private readonly attesterSlashings = new Map<HexRoot, AttesterSlashingCached>();
  /** Map of to slash validator index -> ProposerSlashing */
  private readonly proposerSlashings = new Map<ValidatorIndex, ProposerSlashingCached>();
  /** Map of to exit validator index -> SignedVoluntaryExit */
  private readonly voluntaryExits = new Map<ValidatorIndex, phase0.SignedVoluntaryExit>();
  /** Set of seen attester slashing indexes. No need to prune */
  private readonly attesterSlashingIndexes = new Set<ValidatorIndex>();
  /** Map of validator index -> SignedBLSToExecutionChange */
  private readonly blsToExecutionChanges = new Map<ValidatorIndex, SignedBLSToExecutionChangeVersioned>();

  constructor(
    private readonly config: BeaconConfig,
    private readonly rejectAttesterSlashings = true
  ) {}

  // Getters for metrics

  get attesterSlashingsSize(): number {
    return this.attesterSlashings.size;
  }
  get proposerSlashingsSize(): number {
    return this.proposerSlashings.size;
  }
  get voluntaryExitsSize(): number {
    return this.voluntaryExits.size;
  }
  get blsToExecutionChangeSize(): number {
    return this.blsToExecutionChanges.size;
  }

  /** A persisted operation that cannot be restored is dropped, it must not prevent the node from starting */
  async fromPersisted(
    db: IBeaconDb,
    state: IBeaconStateView,
    bls: IBlsVerifier,
    currentSlot: Slot,
    pubkeyCache: PubkeyCache,
    logger: Logger
  ): Promise<void> {
    const [attesterSlashings, proposerSlashings, voluntaryExits, blsToExecutionChanges] = await Promise.all([
      loadEntries(db.attesterSlashing, logger),
      loadEntries(db.proposerSlashing, logger),
      loadEntries(db.voluntaryExit, logger),
      loadEntries(db.blsToExecutionChange, logger),
    ]);

    // Persisted operations have no verification context. Rebuild it before they can enter the pool.
    // The startup anchor may precede a fork whose slashings are already persisted.
    for (const {key, value} of attesterSlashings) {
      const attesterSlashing = value as AttesterSlashing;
      try {
        assertValidAttesterSlashing(this.config, currentSlot, state.validatorCount, attesterSlashing, false);
        const verifiedDomains = getAttesterSlashingSignatureDomains(this.config, currentSlot, attesterSlashing);
        const isValid = isIzarAttesterSlashing(value)
          ? await verifyIzarAttesterSlashingSignatures(pubkeyCache, state, value, verifiedDomains)
          : await bls.verifySignatureSets(
              getAttesterSlashingSignatureSets(this.config, currentSlot, attesterSlashing, state)
            );
        if (isValid) {
          const xmssPubkeys = isIzarAttesterSlashing(value)
            ? getSlashableXmssPubkeys(state, getAttesterSlashableIndices(value))
            : null;
          this.insertAttesterSlashing(ForkName.electra, attesterSlashing, {domains: verifiedDomains, xmssPubkeys}, key);
        }
      } catch (e) {
        logger.debug("Dropped persisted attester slashing", {root: toRootHex(key)}, e as Error);
      }
    }
    for (const {value: proposerSlashing} of proposerSlashings) {
      const header1 = proposerSlashing.signedHeader1.message;
      const header2 = proposerSlashing.signedHeader2.message;
      // Startup may restore a state from before activation. Current slashability is checked
      // when selecting operations, so it must not prevent restoring an otherwise valid slashing.
      if (
        header1.slot !== header2.slot ||
        header1.proposerIndex !== header2.proposerIndex ||
        header1.proposerIndex >= state.validatorCount ||
        ssz.phase0.BeaconBlockHeaderBigint.equals(header1, header2)
      ) {
        continue;
      }
      try {
        const verifiedDomain = getProposerSlashingSignatureDomain(this.config, currentSlot, proposerSlashing);
        const signatureSets = getProposerSlashingSignatureSets(this.config, currentSlot, proposerSlashing);
        const isXmssSigned = proposerSlashing.signedHeader1.signature.length === XMSS_SIGNATURE_SIZE;
        const isValid = isXmssSigned
          ? await verifyXmssSignatureSets(
              pubkeyCache,
              signatureSets.map((set) => toStateXmssSignatureSet(state, set))
            )
          : await bls.verifySignatureSets(signatureSets);
        if (isValid) {
          const xmssPubkeys = isXmssSigned ? getSlashableXmssPubkeys(state, [header1.proposerIndex]) : null;
          this.insertProposerSlashing(proposerSlashing, {domains: [verifiedDomain], xmssPubkeys});
        }
      } catch (e) {
        logger.debug("Dropped persisted proposer slashing", {proposerIndex: header1.proposerIndex}, e as Error);
      }
    }
    for (const {value: voluntaryExit} of voluntaryExits) {
      this.insertVoluntaryExit(voluntaryExit);
    }
    for (const {value: item} of blsToExecutionChanges) {
      this.insertBlsToExecutionChange(item.data, item.preCapella);
    }
  }

  async toPersisted(db: IBeaconDb): Promise<void> {
    await Promise.all([
      persistDiff(
        db.attesterSlashing,
        Array.from(this.attesterSlashings.entries()).map(([key, value]) => ({
          key: fromHex(key),
          value: value.attesterSlashing,
        })),
        // A slashing that was dropped when it was loaded can be received again and has the same key as its bad entry
        {updateExisting: true}
      ),
      persistDiff(
        db.proposerSlashing,
        Array.from(this.proposerSlashings.entries()).map(([key, value]) => ({key, value: value.proposerSlashing})),
        // A slashing invalidated by a fork may remain on disk after eviction from the pool.
        // A new valid slashing for that validator has the same database key, so comparing
        // keys alone would retain the invalid slashing and lose the replacement on restart.
        {updateExisting: true}
      ),
      persistDiff(
        db.voluntaryExit,
        Array.from(this.voluntaryExits.entries()).map(([key, value]) => ({key, value}))
      ),
      persistDiff(
        db.blsToExecutionChange,
        Array.from(this.blsToExecutionChanges.entries()).map(([key, value]) => ({key, value})),
        // The API accepts a new change for a validator that already has one, it must replace the persisted change
        {updateExisting: true}
      ),
    ]);
  }

  // Use the opPool as seen cache for gossip validation

  /** Returns false if at least one intersecting index has not been seen yet */
  hasSeenAttesterSlashing(intersectingIndices: ValidatorIndex[]): boolean {
    for (const validatorIndex of intersectingIndices) {
      if (!this.attesterSlashingIndexes.has(validatorIndex)) {
        return false;
      }
    }
    return true;
  }

  hasSeenVoluntaryExit(validatorIndex: ValidatorIndex): boolean {
    return this.voluntaryExits.has(validatorIndex);
  }

  hasSeenBlsToExecutionChange(validatorIndex: ValidatorIndex): boolean {
    return this.blsToExecutionChanges.has(validatorIndex);
  }

  hasSeenProposerSlashing(validatorIndex: ValidatorIndex): boolean {
    return this.proposerSlashings.has(validatorIndex);
  }

  /** Must be validated beforehand */
  insertAttesterSlashing(
    fork: ForkName,
    attesterSlashing: AttesterSlashing,
    verification: SlashingVerification<[Domain, Domain]>,
    rootHash?: Uint8Array
  ): void {
    if (!rootHash) {
      rootHash = sszTypesFor(fork).AttesterSlashing.hashTreeRoot(attesterSlashing);
    }

    // TODO: Do once and cache attached to the AttesterSlashing object
    const intersectingIndices = getAttesterSlashableIndices(attesterSlashing);
    this.attesterSlashings.set(toRootHex(rootHash), {
      attesterSlashing,
      intersectingIndices,
      verification,
    });
    for (const index of intersectingIndices) {
      this.attesterSlashingIndexes.add(index);
    }
  }

  /** Must be validated beforehand */
  insertProposerSlashing(
    proposerSlashing: phase0.ProposerSlashing,
    verification: SlashingVerification<[Domain]>
  ): void {
    this.proposerSlashings.set(proposerSlashing.signedHeader1.message.proposerIndex, {
      proposerSlashing,
      verification,
    });
  }

  /** Must be validated beforehand */
  insertVoluntaryExit(voluntaryExit: phase0.SignedVoluntaryExit): void {
    this.voluntaryExits.set(voluntaryExit.message.validatorIndex, voluntaryExit);
  }

  /** Must be validated beforehand */
  insertBlsToExecutionChange(blsToExecutionChange: capella.SignedBLSToExecutionChange, preCapella = false): void {
    this.blsToExecutionChanges.set(blsToExecutionChange.message.validatorIndex, {
      data: blsToExecutionChange,
      preCapella,
    });
  }

  /**
   * Get proposer and attester slashings and voluntary exits and bls to execution change for inclusion in a block.
   *
   * This function computes both types of slashings and exits, because attester slashings and exits may be invalidated by
   * slashings included earlier in the block.
   */
  getSlashingsAndExits(
    state: IBeaconStateView,
    blockType: BlockType,
    metrics: Metrics | null
  ): [
    AttesterSlashing[],
    phase0.ProposerSlashing[],
    phase0.SignedVoluntaryExit[],
    capella.SignedBLSToExecutionChange[],
  ] {
    const stateEpoch = computeEpochAtSlot(state.slot);
    const stateFork = this.config.getForkSeq(state.slot);
    const toBeSlashedIndices = new Set<ValidatorIndex>();
    const proposerSlashings: phase0.ProposerSlashing[] = [];

    const stepsMetrics =
      blockType === BlockType.Full
        ? metrics?.executionBlockProductionTimeSteps
        : metrics?.builderBlockProductionTimeSteps;

    const endProposerSlashing = stepsMetrics?.startTimer();
    for (const [key, {proposerSlashing, verification}] of this.proposerSlashings) {
      // A fork can change the required domain even for verified slashings, including those with future-slot headers.
      if (
        !isProposerSlashingSignatureIncludable(stateFork, proposerSlashing) ||
        !byteArrayEquals(
          verification.domains[0],
          getProposerSlashingSignatureDomain(this.config, state.slot, proposerSlashing)
        )
      ) {
        this.proposerSlashings.delete(key);
        continue;
      }
      const index = proposerSlashing.signedHeader1.message.proposerIndex;
      if (!isVerifiedWithKeyOfState(state, index, verification)) {
        continue;
      }
      const validator = state.getValidator(index);
      if (!validator.slashed && validator.activationEpoch <= stateEpoch && stateEpoch < validator.withdrawableEpoch) {
        proposerSlashings.push(proposerSlashing);
        // Set of validators to be slashed, so we don't attempt to construct invalid attester slashings.
        toBeSlashedIndices.add(index);
        if (proposerSlashings.length >= MAX_PROPOSER_SLASHINGS) {
          break;
        }
      }
    }
    endProposerSlashing?.({
      step: BlockProductionStep.proposerSlashing,
    });

    const endAttesterSlashings = stepsMetrics?.startTimer();
    const attesterSlashings: AttesterSlashing[] = [];
    const isPostIzar = stateFork >= ForkSeq.izar;
    const maxAttesterSlashings = isPostIzar
      ? MAX_ATTESTER_SLASHINGS_IZAR
      : stateFork >= ForkSeq.electra
        ? MAX_ATTESTER_SLASHINGS_ELECTRA
        : MAX_ATTESTER_SLASHINGS;
    // An index of an Izar attester slashing takes a signature in both attestations
    let slashableIndicesLeft = isPostIzar ? Math.floor(MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK / 2) : Infinity;
    const skipAttesterSlashings =
      this.rejectAttesterSlashings && attesterSlashingsDisabledAtSlot(this.config, state.slot);
    for (const [key, attesterSlashing] of this.attesterSlashings) {
      const domains = getAttesterSlashingSignatureDomains(this.config, state.slot, attesterSlashing.attesterSlashing);
      if (
        !isAttesterSlashingSignatureIncludable(stateFork, attesterSlashing.attesterSlashing) ||
        !attesterSlashing.verification.domains.every((domain, i) => byteArrayEquals(domain, domains[i]))
      ) {
        this.attesterSlashings.delete(key);
        continue;
      }
      if (skipAttesterSlashings) {
        continue;
      }
      /** Indices slashable in this attester slashing */
      const slashableIndices = new Set<ValidatorIndex>();
      for (let i = 0; i < attesterSlashing.intersectingIndices.length; i++) {
        if (slashableIndices.size >= slashableIndicesLeft) {
          break;
        }
        const index = attesterSlashing.intersectingIndices[i];
        // Covered by an earlier slashing in this block, the remaining indices may still be slashable
        if (toBeSlashedIndices.has(index)) {
          continue;
        }
        if (!isVerifiedWithKeyOfState(state, index, attesterSlashing.verification)) {
          continue;
        }

        const validator = state.getValidator(index);
        if (isSlashableAtEpoch(validator, stateEpoch)) {
          slashableIndices.add(index);
        }
      }

      // If there were slashable indices in this slashing
      // Then include the slashing and count the slashable indices
      if (slashableIndices.size > 0) {
        attesterSlashings.push(
          isPostIzar
            ? pickIzarAttesterSlashingIndices(attesterSlashing.attesterSlashing, slashableIndices)
            : attesterSlashing.attesterSlashing
        );
        for (const index of slashableIndices) {
          toBeSlashedIndices.add(index);
        }
        slashableIndicesLeft -= slashableIndices.size;
        if (attesterSlashings.length >= maxAttesterSlashings || slashableIndicesLeft === 0) {
          break;
        }
      }
    }
    endAttesterSlashings?.({
      step: BlockProductionStep.attesterSlashings,
    });

    // Izar bodies have no voluntary exits or BLS changes
    if (isPostIzar) {
      return [attesterSlashings, proposerSlashings, [], []];
    }

    const endVoluntaryExits = stepsMetrics?.startTimer();
    const voluntaryExits: phase0.SignedVoluntaryExit[] = [];
    for (const voluntaryExit of this.voluntaryExits.values()) {
      if (
        !toBeSlashedIndices.has(voluntaryExit.message.validatorIndex) &&
        state.isValidVoluntaryExit(voluntaryExit, false) &&
        // Signature validation is skipped in `isValidVoluntaryExit(,,false)` since it was already validated in gossip
        // However we must make sure that the signature fork is the same, or it will become invalid if included through
        // a future fork.
        isVoluntaryExitSignatureIncludable(
          stateFork,
          this.config.getForkSeq(computeStartSlotAtEpoch(voluntaryExit.message.epoch))
        )
      ) {
        voluntaryExits.push(voluntaryExit);
        if (voluntaryExits.length >= MAX_VOLUNTARY_EXITS) {
          break;
        }
      }
    }
    endVoluntaryExits?.({
      step: BlockProductionStep.voluntaryExits,
    });

    const endBlsToExecutionChanges = stepsMetrics?.startTimer();
    const blsToExecutionChanges: capella.SignedBLSToExecutionChange[] = [];
    for (const blsToExecutionChange of this.blsToExecutionChanges.values()) {
      if (isValidBlsToExecutionChangeForBlockInclusion(state, blsToExecutionChange.data)) {
        blsToExecutionChanges.push(blsToExecutionChange.data);
        if (blsToExecutionChanges.length >= MAX_BLS_TO_EXECUTION_CHANGES) {
          break;
        }
      }
    }
    endBlsToExecutionChanges?.({
      step: BlockProductionStep.blsToExecutionChanges,
    });

    return [attesterSlashings, proposerSlashings, voluntaryExits, blsToExecutionChanges];
  }

  /** For beacon pool API */
  getAllAttesterSlashings(): AttesterSlashing[] {
    return Array.from(this.attesterSlashings.values()).map((attesterSlashings) => attesterSlashings.attesterSlashing);
  }

  /** For beacon pool API */
  getAllProposerSlashings(): phase0.ProposerSlashing[] {
    return Array.from(this.proposerSlashings.values()).map(({proposerSlashing}) => proposerSlashing);
  }

  /** For beacon pool API */
  getAllVoluntaryExits(): phase0.SignedVoluntaryExit[] {
    return Array.from(this.voluntaryExits.values());
  }

  /** For beacon pool API */
  getAllBlsToExecutionChanges(): SignedBLSToExecutionChangeVersioned[] {
    return Array.from(this.blsToExecutionChanges.values());
  }

  /**
   * Prune all types of transactions given the latest head state and the finalized checkpoint state.
   * `finalizedState` is only needed to prune voluntary exits, and may be null when there are none.
   */
  pruneAll(
    headBlock: SignedBeaconBlock<ForkAll>,
    headState: IBeaconStateView,
    finalizedState: IBeaconStateView | Uint8Array | null
  ): void {
    this.pruneAttesterSlashings(headState);
    this.pruneProposerSlashings(headState);
    if (finalizedState !== null) {
      this.pruneVoluntaryExits(finalizedState);
    }
    this.pruneBlsToExecutionChanges(headBlock, headState);
  }

  /**
   * Prune attester slashings for all slashed or withdrawn validators.
   */
  private pruneAttesterSlashings(headState: IBeaconStateView): void {
    const finalizedEpoch = headState.finalizedCheckpoint.epoch;
    attesterSlashing: for (const [key, attesterSlashing] of this.attesterSlashings.entries()) {
      // Slashings that don't slash any validators can be dropped
      for (let i = 0; i < attesterSlashing.intersectingIndices.length; i++) {
        const index = attesterSlashing.intersectingIndices[i];

        // Declare that a validator is still slashable if they have not exited prior
        // to the finalized epoch.
        //
        // We cannot check the `slashed` field since the `head` is not finalized and
        // a fork could un-slash someone.
        if (index >= headState.validatorCount || headState.getValidator(index).exitEpoch > finalizedEpoch) {
          continue attesterSlashing;
        }
      }

      // All intersecting indices are not slashable
      this.attesterSlashings.delete(key);
    }
  }

  /**
   * Prune proposer slashings for validators which are exited in the finalized epoch, and those the fork of the head
   * state can no longer include.
   */
  private pruneProposerSlashings(headState: IBeaconStateView): void {
    const finalizedEpoch = headState.finalizedCheckpoint.epoch;
    const headFork = this.config.getForkSeq(headState.slot);
    for (const [key, {proposerSlashing}] of this.proposerSlashings.entries()) {
      const index = proposerSlashing.signedHeader1.message.proposerIndex;
      if (
        !isProposerSlashingSignatureIncludable(headFork, proposerSlashing) ||
        headState.getValidator(index).exitEpoch <= finalizedEpoch
      ) {
        this.proposerSlashings.delete(key);
      }
    }
  }

  /**
   * Call after finalizing
   * Prune if validator has already exited in the finalized state, so an exit included only in a block that is later
   * orphaned stays in the pool. The finalized state may be serialized bytes if it is not in memory.
   *
   * Exits are not pruned by fork: from Deneb the signature domain is fixed to Capella (EIP-7044), so a fork transition
   * cannot invalidate an exit verified at a Deneb+ state. Exits verified with a pre-Capella domain before crossing into
   * Deneb are not handled, as only chains that cross the Deneb fork are affected.
   */
  private pruneVoluntaryExits(finalizedState: IBeaconStateView | Uint8Array): void {
    for (const [key, voluntaryExit] of this.voluntaryExits.entries()) {
      const {validatorIndex} = voluntaryExit.message;
      const finalizedValidator =
        finalizedState instanceof Uint8Array
          ? getValidatorFromStateBytes(this.config, finalizedState, validatorIndex)
          : validatorIndex < finalizedState.validatorCount
            ? finalizedState.getValidator(validatorIndex)
            : null;
      if (finalizedValidator !== null && finalizedValidator.exitEpoch !== FAR_FUTURE_EPOCH) {
        this.voluntaryExits.delete(key);
      }
    }
  }

  /**
   * Prune BLS to execution changes that have been applied to the state more than 1 block ago.
   * In the worse case where head block is reorged, the same BlsToExecutionChange message can be re-added
   * to opPool once gossipsub seen cache TTL passes.
   */
  private pruneBlsToExecutionChanges(headBlock: SignedBeaconBlock<ForkAll>, headState: IBeaconStateView): void {
    const headFork = this.config.getForkSeq(headBlock.message.slot);
    // Izar bodies have no BLS changes, so none is recent
    const recentBlsToExecutionChanges =
      headFork >= ForkSeq.capella && headFork < ForkSeq.izar
        ? (headBlock as capella.SignedBeaconBlock).message.body.blsToExecutionChanges
        : [];

    const recentBlsToExecutionChangeIndexes = new Set(
      recentBlsToExecutionChanges.map((blsToExecutionChange) => blsToExecutionChange.message.validatorIndex)
    );

    for (const [key, blsToExecutionChange] of this.blsToExecutionChanges.entries()) {
      const {validatorIndex} = blsToExecutionChange.data.message;
      if (!recentBlsToExecutionChangeIndexes.has(validatorIndex)) {
        const validator = headState.getValidator(validatorIndex);
        if (validator.withdrawalCredentials[0] !== BLS_WITHDRAWAL_PREFIX) {
          this.blsToExecutionChanges.delete(key);
        }
      }
    }
  }
}

/**
 * Izar blocks only accept proposer slashings with leanXMSS signatures. Comparing the signature domain is not enough, it
 * does not change at the upgrade for headers from before it.
 */
function isProposerSlashingSignatureIncludable(stateFork: ForkSeq, proposerSlashing: phase0.ProposerSlashing): boolean {
  return stateFork < ForkSeq.izar || proposerSlashing.signedHeader1.signature.length === XMSS_SIGNATURE_SIZE;
}

/**
 * Returns true if a pre-validated signature is still valid to be included in a specific block's fork
 */
function isVoluntaryExitSignatureIncludable(stateFork: ForkSeq, voluntaryExitFork: ForkSeq): boolean {
  if (stateFork >= ForkSeq.deneb) {
    // Exists are perpetually valid https://eips.ethereum.org/EIPS/eip-7044
    return true;
  }
  // Can only include exits from the current and previous fork
  return voluntaryExitFork === stateFork || voluntaryExitFork === stateFork - 1;
}

/** Same as `isProposerSlashingSignatureIncludable`, an Izar attester slashing has a list of leanXMSS signatures */
function isAttesterSlashingSignatureIncludable(stateFork: ForkSeq, attesterSlashing: AttesterSlashing): boolean {
  return stateFork < ForkSeq.izar || Array.isArray(attesterSlashing.attestation1.signature);
}

/**
 * The part of an Izar attester slashing that slashes `indices`. Each index has its own signature, so any of the indices
 * both attestations share make up a valid slashing.
 */
function pickIzarAttesterSlashingIndices(
  attesterSlashing: AttesterSlashing,
  indices: Set<ValidatorIndex>
): AttesterSlashing {
  const {attestation1, attestation2} = attesterSlashing as unknown as AttesterSlashing<ForkPostIzar>;
  const pick = ({attestingIndices, data, signature}: typeof attestation1): typeof attestation1 => ({
    attestingIndices: attestingIndices.filter((index) => indices.has(index)),
    data,
    signature: signature.filter((_, i) => indices.has(attestingIndices[i])),
  });
  return {attestation1: pick(attestation1), attestation2: pick(attestation2)} as unknown as AttesterSlashing;
}

function isSlashableAtEpoch(validator: phase0.Validator, epoch: Epoch): boolean {
  return !validator.slashed && validator.activationEpoch <= epoch && epoch < validator.withdrawableEpoch;
}
