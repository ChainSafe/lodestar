import {routes} from "@lodestar/api";
import {ExecutionStatus, PayloadStatus} from "@lodestar/fork-choice";
import {
  type NativeAttestationCode,
  type NativeAttestationResults,
  gossipValidation,
  nativeAttestationCode,
} from "@lodestar/native/gossip-validation";
import {ForkName, ForkSeq, isForkPostGloas} from "@lodestar/params";
import {
  IBeaconStateView,
  NativeBeaconStateView,
  computeEpochAtSlot,
  createIndexedSignatureSetFromComponents,
} from "@lodestar/state-transition";
import {Epoch, SingleAttestation, ValidatorIndex, phase0, ssz} from "@lodestar/types";
import {Logger, toRootHex} from "@lodestar/utils";
import {Metrics} from "../../metrics/index.js";
import type {NativeAttestationRef} from "../../network/processor/types.js";
import {getCommitteeIndexFromSingleAttestationSerialized} from "../../util/sszBytes.js";
import {ChainEvent} from "../emitter.js";
import {AttestationError, AttestationErrorCode, GossipAction} from "../errors/index.js";
import {IBeaconChain} from "../interface.js";
import {SeenAttesters} from "../seenCache/seenAttesters.js";
import {BatchResult, GossipAttestation, Step0Result, validateGossipAttestationsSameAttData} from "./attestation.js";

/** Size of an electra `SingleAttestation`, the only format the native path reads. */
const SINGLE_ATTESTATION_SIZE = 240;
/** A longer unfinalized tree is left to the TypeScript path rather than copied each block. */
const MAX_PROJECTION_BLOCKS = 16384;
const MAX_MISMATCH_WARNINGS = 20;
/**
 * Native batches run on the libuv pool, which BLS back-pressure does not see. Past this many in
 * flight, batches use the TypeScript path, which does.
 */
const MAX_IN_FLIGHT_BATCHES = 64;

type NativeMode = "shadow" | "on";
type Window = {latestSlot: number; earliestEpoch: number};
type AttestationResult = BatchResult["results"][number];

/** Outcomes native validation reaches only after finding the voted block in its snapshot. */
const afterHeadCheck = new Set<NativeAttestationCode>([
  nativeAttestationCode.valid,
  nativeAttestationCode.tooManySkippedSlots,
  nativeAttestationCode.invalidTargetRoot,
  nativeAttestationCode.committeeIndexOutOfRange,
  nativeAttestationCode.attesterNotInCommittee,
  nativeAttestationCode.invalidSubnetId,
  nativeAttestationCode.prematurelyIndicatedPayloadPresent,
  nativeAttestationCode.executionPayloadNotSeen,
  nativeAttestationCode.executionPayloadOptimistic,
  nativeAttestationCode.executionPayloadInvalid,
]);

const nativeErrorCodes: Record<NativeAttestationCode, AttestationErrorCode | null> = {
  [nativeAttestationCode.valid]: null,
  [nativeAttestationCode.fallback]: null,
  [nativeAttestationCode.nonZeroAttestationDataIndex]: AttestationErrorCode.NON_ZERO_ATTESTATION_DATA_INDEX,
  [nativeAttestationCode.badTargetEpoch]: AttestationErrorCode.BAD_TARGET_EPOCH,
  [nativeAttestationCode.invalidTargetRoot]: AttestationErrorCode.INVALID_TARGET_ROOT,
  [nativeAttestationCode.committeeIndexOutOfRange]: AttestationErrorCode.COMMITTEE_INDEX_OUT_OF_RANGE,
  [nativeAttestationCode.attesterNotInCommittee]: AttestationErrorCode.ATTESTER_NOT_IN_COMMITTEE,
  [nativeAttestationCode.invalidSubnetId]: AttestationErrorCode.INVALID_SUBNET_ID,
  [nativeAttestationCode.futureSlot]: AttestationErrorCode.FUTURE_SLOT,
  [nativeAttestationCode.futureEpoch]: AttestationErrorCode.FUTURE_EPOCH,
  [nativeAttestationCode.pastEpoch]: AttestationErrorCode.PAST_EPOCH,
  [nativeAttestationCode.tooManySkippedSlots]: AttestationErrorCode.TOO_MANY_SKIPPED_SLOTS,
  [nativeAttestationCode.attestationAlreadyKnown]: AttestationErrorCode.ATTESTATION_ALREADY_KNOWN,
  [nativeAttestationCode.invalidPayloadStatusValue]: AttestationErrorCode.INVALID_PAYLOAD_STATUS_VALUE,
  [nativeAttestationCode.prematurelyIndicatedPayloadPresent]:
    AttestationErrorCode.PREMATURELY_INDICATED_PAYLOAD_PRESENT,
  [nativeAttestationCode.executionPayloadNotSeen]: AttestationErrorCode.EXECUTION_PAYLOAD_NOT_SEEN,
  [nativeAttestationCode.executionPayloadOptimistic]: AttestationErrorCode.EXECUTION_PAYLOAD_OPTIMISTIC,
  [nativeAttestationCode.executionPayloadInvalid]: AttestationErrorCode.EXECUTION_PAYLOAD_INVALID,
};

/** Every outcome of a gloas vote for the payload that native validation draws from its snapshot. */
const payloadVoteCodes: ReadonlySet<number> = new Set(
  Object.values(nativeAttestationCode).filter(
    (code) => code !== nativeAttestationCode.fallback && code !== nativeAttestationCode.invalidPayloadStatusValue
  )
);

/** `Projection.FullPayload` in `src/gossip_validation/Projection.zig`. */
const FULL_PAYLOAD_ABSENT = 0;
const FULL_PAYLOAD_VALID = 1;
const FULL_PAYLOAD_SYNCING = 2;
const FULL_PAYLOAD_INVALID = 3;

/**
 * Native seen attesters take u32 values. Callers may pass an epoch or index from an unchecked
 * message or API request, which is beyond any tracked one when it does not fit.
 */
function fitsNative(targetEpoch: Epoch, validatorIndex: ValidatorIndex): boolean {
  return (
    Number.isInteger(targetEpoch) &&
    Number.isInteger(validatorIndex) &&
    targetEpoch >= 0 &&
    validatorIndex >= 0 &&
    targetEpoch <= 0xffffffff &&
    validatorIndex <= 0xffffffff
  );
}

/**
 * Seen attesters shared with native validation of queued attestations, which checks and marks
 * the attesters it accepts on its own threads. Attesters the host accepts are mirrored to it.
 */
export class NativeSeenAttesters extends SeenAttesters {
  isKnown(targetEpoch: Epoch, validatorIndex: ValidatorIndex): boolean {
    return (
      super.isKnown(targetEpoch, validatorIndex) ||
      (fitsNative(targetEpoch, validatorIndex) && gossipValidation.isSeen(targetEpoch, validatorIndex))
    );
  }

  add(targetEpoch: Epoch, validatorIndex: ValidatorIndex): void {
    super.add(targetEpoch, validatorIndex);
    if (fitsNative(targetEpoch, validatorIndex)) gossipValidation.markSeen(targetEpoch, validatorIndex);
  }

  /** Records an attester native validation accepted and already marked. */
  addNative(targetEpoch: Epoch, validatorIndex: ValidatorIndex): void {
    super.add(targetEpoch, validatorIndex);
  }

  prune(currentEpoch: Epoch): void {
    super.prune(currentEpoch);
    gossipValidation.advanceSeen(Math.max(currentEpoch, 0));
  }
}

/**
 * Validates gossip `SingleAttestation`s, the format since electra, on native threads, against a snapshot
 * of fork choice and shufflings that this class publishes after each head change. The shufflings are
 * the head state's and recent ones of other native states the shuffling cache processes, so votes for
 * blocks off the head's chain validate natively too.
 *
 * The native checks mirror `validateGossipAttestationsSameAttData`. What they cannot decide from the
 * snapshot falls back to it, and the seen attester check stays here, between the native structural
 * checks and the signature result, where TypeScript runs it. In `shadow` mode the TypeScript
 * verdicts are used and the native ones are only compared with them.
 */
export class NativeAttestationValidator {
  private publishScheduled = false;
  private closed = false;
  private mismatchWarnings = 0;
  private inFlight = 0;

  constructor(
    private readonly chain: IBeaconChain,
    readonly mode: NativeMode,
    private readonly logger: Logger,
    private readonly metrics: Metrics | null
  ) {
    chain.emitter.on(routes.events.EventType.head, this.schedulePublish);
    chain.emitter.on(routes.events.EventType.block, this.schedulePublish);
    chain.emitter.on(ChainEvent.forkChoiceFinalized, this.schedulePublish);
    chain.emitter.on(routes.events.EventType.executionPayload, this.schedulePublish);
    chain.shufflingCache.setStateListener(this.cacheShufflings);
    this.schedulePublish();
    // Native seen attesters exist from the first move; the clock's epoch event moves them on.
    if (chain.seenAttesters instanceof NativeSeenAttesters) {
      gossipValidation.advanceSeen(Math.max(chain.clock.currentEpoch, 0));
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.chain.emitter.off(routes.events.EventType.head, this.schedulePublish);
    this.chain.emitter.off(routes.events.EventType.block, this.schedulePublish);
    this.chain.emitter.off(ChainEvent.forkChoiceFinalized, this.schedulePublish);
    this.chain.emitter.off(routes.events.EventType.executionPayload, this.schedulePublish);
    this.chain.shufflingCache.setStateListener(null);
    this.clearSnapshot();
  }

  async validate(fork: ForkName, attestations: GossipAttestation[]): Promise<BatchResult> {
    const seq = ForkSeq[fork];
    if (attestations.length === 0 || seq < ForkSeq.electra) {
      return validateGossipAttestationsSameAttData(fork, this.chain, attestations);
    }
    if (this.mode === "shadow") {
      const native = this.runNative(seq, attestations);
      const result = await validateGossipAttestationsSameAttData(fork, this.chain, attestations);
      native
        .then((nativeResult) => {
          if (nativeResult !== null) this.compare(fork, attestations, result, nativeResult);
        })
        .catch((e) => this.logger.debug("Failed to compare native gossip attestation verdicts", {}, e as Error));
      return result;
    }
    const native = await this.runNative(seq, attestations);
    if (native === null) return validateGossipAttestationsSameAttData(fork, this.chain, attestations);
    return this.apply(fork, attestations, native);
  }

  private readonly cacheShufflings = (state: IBeaconStateView): void => {
    if (this.closed || !(state instanceof NativeBeaconStateView)) return;
    try {
      const binding = state.binding as Parameters<typeof gossipValidation.cacheShufflings>[0];
      if (gossipValidation.cacheShufflings(binding)) this.schedulePublish();
    } catch (e) {
      this.logger.debug("Failed to cache shufflings for native gossip validation", {}, e as Error);
    }
  };

  private readonly schedulePublish = (): void => {
    if (this.publishScheduled || this.closed) return;
    this.publishScheduled = true;
    setImmediate(() => {
      this.publishScheduled = false;
      if (!this.closed) this.publish();
    });
  };

  private publish(): void {
    const {forkChoice} = this.chain;
    try {
      const head = this.chain.getHeadState();
      const nodes = forkChoice.getAllNodes();
      if (!(head instanceof NativeBeaconStateView)) {
        this.clearSnapshot();
        return;
      }
      const roots = new Uint8Array(nodes.length * 32);
      const parentRoots = new Uint8Array(nodes.length * 32);
      const targetRoots = new Uint8Array(nodes.length * 32);
      const slots = new Uint32Array(nodes.length);
      const fullPayloads = new Uint8Array(nodes.length);
      // Gloas has a node per payload variant of a block; the snapshot holds a block once.
      const seen = new Set<string>();
      let n = 0;
      for (const node of nodes) {
        if (seen.has(node.blockRoot)) continue;
        seen.add(node.blockRoot);
        // Fork choice treats a block that does not descend from finality as unknown.
        if (forkChoice.getBlockHexDefaultStatus(node.blockRoot) === null) continue;
        if (n === MAX_PROJECTION_BLOCKS) {
          this.clearSnapshot();
          return;
        }
        roots.set(Buffer.from(node.blockRoot.slice(2), "hex"), n * 32);
        parentRoots.set(Buffer.from(node.parentRoot.slice(2), "hex"), n * 32);
        targetRoots.set(Buffer.from(node.targetRoot.slice(2), "hex"), n * 32);
        slots[n] = node.slot;
        fullPayloads[n] = this.fullPayload(node.blockRoot);
        n++;
      }
      gossipValidation.publish(
        head.binding as Parameters<typeof gossipValidation.publish>[0],
        roots.subarray(0, n * 32),
        parentRoots.subarray(0, n * 32),
        targetRoots.subarray(0, n * 32),
        slots.subarray(0, n),
        fullPayloads.subarray(0, n),
        forkChoice.getFinalizedBlock().slot,
        this.chain.opts.maxSkipSlots ?? -1
      );
      this.metrics?.nativeGossipValidation.publishedBlocks.set(n);
    } catch (e) {
      this.logger.debug("Failed to publish native gossip validation snapshot", {}, e as Error);
      this.clearSnapshot();
    }
  }

  /** The state of the block's FULL payload variant, as a gloas vote for the payload checks it. */
  private fullPayload(blockRoot: string): number {
    const full = this.chain.forkChoice.getBlockHex(blockRoot, PayloadStatus.FULL);
    if (full === null) return FULL_PAYLOAD_ABSENT;
    if (full.executionStatus === ExecutionStatus.Syncing) return FULL_PAYLOAD_SYNCING;
    if (full.executionStatus === ExecutionStatus.Invalid) return FULL_PAYLOAD_INVALID;
    return FULL_PAYLOAD_VALID;
  }

  private clearSnapshot(): void {
    try {
      gossipValidation.clear();
    } catch (e) {
      this.logger.debug("Failed to clear native gossip validation snapshot", {}, e as Error);
    }
  }

  /** Clock bounds of the attestation propagation range. */
  window(): Window {
    const {clock, config} = this.chain;
    const disparitySec = config.MAXIMUM_GOSSIP_CLOCK_DISPARITY / 1000;
    return {
      latestSlot: Math.max(clock.slotWithFutureTolerance(disparitySec), 0),
      earliestEpoch: Math.max(computeEpochAtSlot(clock.slotWithPastTolerance(disparitySec)) - 1, 0),
    };
  }

  /** Resolves with null when the whole batch must use the TypeScript path. */
  private async runNative(fork: ForkSeq, attestations: GossipAttestation[]): Promise<NativeAttestationResults | null> {
    if (this.inFlight >= MAX_IN_FLIGHT_BATCHES) {
      this.metrics?.nativeGossipValidation.messages.inc({path: "busy"}, attestations.length);
      return null;
    }
    const messages = new Uint8Array(attestations.length * SINGLE_ATTESTATION_SIZE);
    const subnets = new Uint8Array(attestations.length);
    const known = new Uint8Array(attestations.length);
    for (const [i, attestation] of attestations.entries()) {
      const bytes = attestation.serializedData;
      if (bytes.length !== SINGLE_ATTESTATION_SIZE) return null;
      messages.set(bytes, i * SINGLE_ATTESTATION_SIZE);
      subnets[i] = attestation.subnet;
      // The target epoch equals the slot's for any message that reaches the signature check.
      const attester = Buffer.from(bytes.buffer, bytes.byteOffset + 8, 8).readUIntLE(0, 6);
      known[i] = this.chain.seenAttesters.isKnown(computeEpochAtSlot(attestation.attSlot), attester) ? 1 : 0;
    }
    const {latestSlot, earliestEpoch} = this.window();
    const timer = this.metrics?.nativeGossipValidation.batchTime.startTimer();
    this.inFlight++;
    try {
      return await gossipValidation.validateAttestations(messages, subnets, known, fork, latestSlot, earliestEpoch);
    } catch (e) {
      this.metrics?.nativeGossipValidation.errors.inc();
      this.logger.debug("Native gossip attestation validation failed", {}, e as Error);
      return null;
    } finally {
      this.inFlight--;
      timer?.();
    }
  }

  /**
   * Turns native results into the verdicts `validateGossipAttestationsSameAttData` gives: the seen
   * attester check against the state before the batch, then the signature, then the post-signature
   * seen check and insert in message order.
   */
  private async apply(
    fork: ForkName,
    attestations: GossipAttestation[],
    native: NativeAttestationResults
  ): Promise<BatchResult> {
    const {seenAttesters} = this.chain;
    const results = new Array<AttestationResult>(attestations.length);
    const fallback: number[] = [];
    const window = this.window();
    let data: phase0.AttestationData | null = null;
    const getData = (): phase0.AttestationData => {
      data ??= ssz.phase0.AttestationData.deserialize(attestations[0].serializedData.subarray(16, 144));
      return data;
    };

    const stale = this.staleCodes(fork, native, getData);
    const knownBefore = new Map<number, boolean>();
    for (const [i, attestation] of attestations.entries()) {
      const code = this.code(native, i, stale);
      if (code === nativeAttestationCode.fallback) {
        fallback.push(i);
      } else if (code !== nativeAttestationCode.valid) {
        results[i] = {err: this.toError(code, attestation, native.expectedSubnets[i], window, getData)};
      } else {
        const targetEpoch = getData().target.epoch;
        knownBefore.set(i, seenAttesters.isKnown(targetEpoch, native.validatorIndices[i]));
      }
    }

    let signatures = 0;
    for (const [i, wasKnown] of knownBefore) {
      const attestation = attestations[i];
      const attData = getData();
      const targetEpoch = attData.target.epoch;
      const validatorIndex = native.validatorIndices[i];
      if (wasKnown) {
        results[i] = {
          err: new AttestationError(GossipAction.IGNORE, {
            code: AttestationErrorCode.ATTESTATION_ALREADY_KNOWN,
            targetEpoch,
            validatorIndex,
          }),
        };
        continue;
      }
      signatures++;
      if (!native.signatureValid[i]) {
        results[i] = {err: new AttestationError(GossipAction.REJECT, {code: AttestationErrorCode.INVALID_SIGNATURE})};
        continue;
      }
      if (seenAttesters.isKnown(targetEpoch, validatorIndex)) {
        results[i] = {
          err: new AttestationError(GossipAction.IGNORE, {
            code: AttestationErrorCode.ATTESTATION_ALREADY_KNOWN,
            targetEpoch,
            validatorIndex,
          }),
        };
      } else {
        results[i] = {err: null, result: this.toResult(attestation, native, i, attData)};
      }
      seenAttesters.add(targetEpoch, validatorIndex);
    }

    let batchableBls = signatures >= this.chain.opts.minSameMessageSignatureSetsToBatch;
    if (fallback.length > 0) {
      const sub = await validateGossipAttestationsSameAttData(
        fork,
        this.chain,
        fallback.map((i) => attestations[i])
      );
      for (const [j, i] of fallback.entries()) results[i] = sub.results[j];
      batchableBls ||= sub.batchableBls;
    }
    this.metrics?.nativeGossipValidation.messages.inc({path: "native"}, attestations.length - fallback.length);
    this.metrics?.nativeGossipValidation.messages.inc({path: "fallback"}, fallback.length);
    return {results, batchableBls};
  }

  /**
   * Verdicts for attestations a native worker validated from the gossip queue, seen attester check
   * included. What the worker could not decide goes to `validateGossipAttestationsSameAttData`.
   */
  async applyQueued(
    fork: ForkName,
    attestations: GossipAttestation[],
    refs: NativeAttestationRef[]
  ): Promise<BatchResult> {
    const seenAttesters = this.chain.seenAttesters;
    const native = refs[0].results;
    const results = new Array<AttestationResult>(attestations.length);
    const fallback: number[] = [];
    const window = this.window();
    let data: phase0.AttestationData | null = null;
    const getData = (): phase0.AttestationData => {
      data ??= ssz.phase0.AttestationData.deserialize(attestations[0].serializedData.subarray(16, 144));
      return data;
    };
    const alreadyKnown = (j: number): AttestationError =>
      new AttestationError(GossipAction.IGNORE, {
        code: AttestationErrorCode.ATTESTATION_ALREADY_KNOWN,
        targetEpoch: getData().target.epoch,
        validatorIndex: native.validatorIndices[j],
      });

    const stale = this.staleCodes(fork, native, getData);
    let signatures = 0;
    for (const [i, attestation] of attestations.entries()) {
      const j = refs[i].index;
      const code = this.code(native, j, stale);
      if (code === nativeAttestationCode.fallback) {
        fallback.push(i);
      } else if (code === nativeAttestationCode.attestationAlreadyKnown) {
        results[i] = {err: alreadyKnown(j)};
      } else if (code !== nativeAttestationCode.valid) {
        results[i] = {err: this.toError(code, attestation, native.expectedSubnets[j], window, getData)};
      } else {
        signatures++;
        if (!native.signatureValid[j]) {
          results[i] = {err: new AttestationError(GossipAction.REJECT, {code: AttestationErrorCode.INVALID_SIGNATURE})};
        } else {
          // The native mark decided this attester first. The host adds an attester even when it
          // ignored it as a duplicate, so its set cannot show the host forwarded one.
          if (seenAttesters instanceof NativeSeenAttesters) {
            seenAttesters.addNative(getData().target.epoch, native.validatorIndices[j]);
          }
          results[i] = {err: null, result: this.toResult(attestation, native, j, getData())};
        }
      }
    }

    let batchableBls = signatures >= this.chain.opts.minSameMessageSignatureSetsToBatch;
    if (fallback.length > 0) {
      const sub = await validateGossipAttestationsSameAttData(
        fork,
        this.chain,
        fallback.map((i) => attestations[i])
      );
      for (const [k, i] of fallback.entries()) results[i] = sub.results[k];
      batchableBls ||= sub.batchableBls;
    }
    this.metrics?.nativeGossipValidation.messages.inc({path: "native"}, attestations.length - fallback.length);
    this.metrics?.nativeGossipValidation.messages.inc({path: "fallback"}, fallback.length);
    return {results, batchableBls};
  }

  /**
   * The native codes that may no longer hold because the snapshot they were drawn from is stale,
   * or null when it is current. Fork choice may have pruned the voted block by finality since. For
   * a gloas vote for the payload, every outcome past the payload check also depends on the state
   * of the block's FULL payload, which may have changed. Those messages go to the TypeScript path.
   */
  private staleCodes(
    fork: ForkName,
    native: NativeAttestationResults,
    getData: () => phase0.AttestationData
  ): ReadonlySet<number> | null {
    const decided = native.codes.find(
      (code) => code !== nativeAttestationCode.fallback && code !== nativeAttestationCode.invalidPayloadStatusValue
    );
    if (decided === undefined) return null;
    const data = getData();
    if (!(isForkPostGloas(fork) && data.index === 1)) {
      if (!native.codes.some((code) => afterHeadCheck.has(code as NativeAttestationCode))) return null;
      return this.chain.forkChoice.getBlockDefaultStatus(data.beaconBlockRoot) === null ? afterHeadCheck : null;
    }
    // Native validation reached every such code with the voted block in its snapshot.
    if (this.chain.forkChoice.getBlockDefaultStatus(data.beaconBlockRoot) === null) return payloadVoteCodes;
    // Decided by the index rules, before the payload state.
    if (
      decided === nativeAttestationCode.prematurelyIndicatedPayloadPresent ||
      decided === nativeAttestationCode.nonZeroAttestationDataIndex
    ) {
      return null;
    }
    const snapshotPayload =
      decided === nativeAttestationCode.executionPayloadNotSeen
        ? FULL_PAYLOAD_ABSENT
        : decided === nativeAttestationCode.executionPayloadOptimistic
          ? FULL_PAYLOAD_SYNCING
          : decided === nativeAttestationCode.executionPayloadInvalid
            ? FULL_PAYLOAD_INVALID
            : FULL_PAYLOAD_VALID;
    return this.fullPayload(toRootHex(data.beaconBlockRoot)) !== snapshotPayload ? payloadVoteCodes : null;
  }

  private code(native: NativeAttestationResults, i: number, stale: ReadonlySet<number> | null): NativeAttestationCode {
    const code = native.codes[i] as NativeAttestationCode;
    return stale?.has(code) ? nativeAttestationCode.fallback : code;
  }

  private toResult(
    attestation: GossipAttestation,
    native: NativeAttestationResults,
    i: number,
    data: phase0.AttestationData
  ): Step0Result {
    const signature = attestation.serializedData.slice(144, SINGLE_ATTESTATION_SIZE);
    const validatorIndex = native.validatorIndices[i];
    const committeeIndex = native.committeeIndices[i];
    const singleAttestation: SingleAttestation = {committeeIndex, attesterIndex: validatorIndex, data, signature};
    return {
      attestation: singleAttestation,
      indexedAttestation: {attestingIndices: [validatorIndex], data, signature},
      subnet: attestation.subnet,
      attDataRootHex: toRootHex(native.dataRoot),
      signatureSet: createIndexedSignatureSetFromComponents(validatorIndex, native.signingRoot, signature),
      validatorIndex,
      committeeIndex,
      validatorCommitteeIndex: native.committeePositions[i],
      committeeSize: native.committeeSizes[i],
    };
  }

  private toError(
    code: NativeAttestationCode,
    attestation: GossipAttestation,
    expectedSubnet: number,
    window: Window,
    getData: () => phase0.AttestationData
  ): AttestationError {
    const slot = attestation.attSlot;
    const epoch = computeEpochAtSlot(slot);
    switch (code) {
      case nativeAttestationCode.nonZeroAttestationDataIndex:
        return new AttestationError(GossipAction.REJECT, {code: AttestationErrorCode.NON_ZERO_ATTESTATION_DATA_INDEX});
      case nativeAttestationCode.badTargetEpoch:
        return new AttestationError(GossipAction.REJECT, {code: AttestationErrorCode.BAD_TARGET_EPOCH});
      case nativeAttestationCode.invalidTargetRoot: {
        const head = this.chain.forkChoice.getBlockDefaultStatus(getData().beaconBlockRoot);
        const expected =
          head === null || computeEpochAtSlot(head.slot) > epoch
            ? null
            : computeEpochAtSlot(head.slot) === epoch
              ? head.targetRoot
              : head.blockRoot;
        return new AttestationError(GossipAction.REJECT, {
          code: AttestationErrorCode.INVALID_TARGET_ROOT,
          targetRoot: toRootHex(getData().target.root),
          expected,
        });
      }
      case nativeAttestationCode.committeeIndexOutOfRange:
        return new AttestationError(GossipAction.REJECT, {
          code: AttestationErrorCode.COMMITTEE_INDEX_OUT_OF_RANGE,
          index: getCommitteeIndexFromSingleAttestationSerialized(ForkName.electra, attestation.serializedData) ?? -1,
        });
      case nativeAttestationCode.attesterNotInCommittee:
        return new AttestationError(GossipAction.REJECT, {code: AttestationErrorCode.ATTESTER_NOT_IN_COMMITTEE});
      case nativeAttestationCode.invalidSubnetId:
        return new AttestationError(GossipAction.REJECT, {
          code: AttestationErrorCode.INVALID_SUBNET_ID,
          received: attestation.subnet,
          expected: expectedSubnet,
        });
      case nativeAttestationCode.futureSlot:
        return new AttestationError(GossipAction.IGNORE, {
          code: AttestationErrorCode.FUTURE_SLOT,
          attestationSlot: slot,
          latestPermissibleSlot: window.latestSlot,
        });
      case nativeAttestationCode.futureEpoch:
        return new AttestationError(GossipAction.IGNORE, {
          code: AttestationErrorCode.FUTURE_EPOCH,
          attestationEpoch: epoch,
          currentEpoch: computeEpochAtSlot(window.latestSlot),
        });
      case nativeAttestationCode.pastEpoch:
        return new AttestationError(GossipAction.IGNORE, {
          code: AttestationErrorCode.PAST_EPOCH,
          attestationEpoch: epoch,
          previousEpoch: window.earliestEpoch,
        });
      case nativeAttestationCode.tooManySkippedSlots:
        return new AttestationError(GossipAction.IGNORE, {
          code: AttestationErrorCode.TOO_MANY_SKIPPED_SLOTS,
          headBlockSlot: this.chain.forkChoice.getBlockDefaultStatus(getData().beaconBlockRoot)?.slot ?? -1,
          attestationSlot: slot,
        });
      case nativeAttestationCode.invalidPayloadStatusValue:
        return new AttestationError(GossipAction.REJECT, {
          code: AttestationErrorCode.INVALID_PAYLOAD_STATUS_VALUE,
          attDataIndex: getData().index,
        });
      case nativeAttestationCode.prematurelyIndicatedPayloadPresent:
        return new AttestationError(GossipAction.REJECT, {
          code: AttestationErrorCode.PREMATURELY_INDICATED_PAYLOAD_PRESENT,
        });
      case nativeAttestationCode.executionPayloadNotSeen:
        return new AttestationError(GossipAction.IGNORE, {
          code: AttestationErrorCode.EXECUTION_PAYLOAD_NOT_SEEN,
          beaconBlockRoot: toRootHex(getData().beaconBlockRoot),
        });
      case nativeAttestationCode.executionPayloadOptimistic:
        return new AttestationError(GossipAction.IGNORE, {
          code: AttestationErrorCode.EXECUTION_PAYLOAD_OPTIMISTIC,
          beaconBlockRoot: toRootHex(getData().beaconBlockRoot),
        });
      case nativeAttestationCode.executionPayloadInvalid:
        return new AttestationError(GossipAction.REJECT, {
          code: AttestationErrorCode.EXECUTION_PAYLOAD_INVALID,
          beaconBlockRoot: toRootHex(getData().beaconBlockRoot),
        });
      default:
        throw Error(`Unexpected native attestation code ${code}`);
    }
  }

  /** Shadow mode: counts where the native verdict differs from the TypeScript one. */
  private compare(
    fork: ForkName,
    attestations: GossipAttestation[],
    ts: BatchResult,
    native: NativeAttestationResults
  ): void {
    const metrics = this.metrics?.nativeGossipValidation;
    let data: phase0.AttestationData | null = null;
    const stale = this.staleCodes(fork, native, () => {
      data ??= ssz.phase0.AttestationData.deserialize(attestations[0].serializedData.subarray(16, 144));
      return data;
    });
    for (const [i, attestation] of attestations.entries()) {
      const code = this.code(native, i, stale);
      if (code === nativeAttestationCode.fallback) {
        metrics?.messages.inc({path: "fallback"});
        continue;
      }
      metrics?.messages.inc({path: "native"});
      const tsErr = ts.results[i].err;
      const tsCode = tsErr == null ? "VALID" : tsErr instanceof AttestationError ? tsErr.type.code : "ERROR";
      let nativeVerdict: string;
      if (code === nativeAttestationCode.valid) {
        // Whether TypeScript had seen the attester depends on the seen cache, which native does not read.
        if (tsCode === AttestationErrorCode.ATTESTATION_ALREADY_KNOWN) {
          metrics?.shadowComparisons.inc({result: "skipped"});
          continue;
        }
        nativeVerdict = native.signatureValid[i] ? "VALID" : AttestationErrorCode.INVALID_SIGNATURE;
      } else {
        nativeVerdict = nativeErrorCodes[code] ?? "UNKNOWN";
      }
      if (tsCode === nativeVerdict) {
        metrics?.shadowComparisons.inc({result: "match"});
        continue;
      }
      metrics?.shadowComparisons.inc({result: "mismatch"});
      metrics?.shadowMismatches.inc({typescript: tsCode, native: nativeVerdict});
      const context = {
        slot: attestation.attSlot,
        subnet: attestation.subnet,
        typescript: tsCode,
        native: nativeVerdict,
      };
      if (this.mismatchWarnings < MAX_MISMATCH_WARNINGS) {
        this.mismatchWarnings++;
        this.logger.warn("Native gossip attestation verdict differs", context);
      } else {
        this.logger.debug("Native gossip attestation verdict differs", context);
      }
    }
  }
}
