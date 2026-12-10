import {NativeForkChoice, ProtoBlock} from "@lodestar/fork-choice";
import {
  type NativeAttestationCode,
  type NativeAttestationResults,
  gossipValidation,
  nativeAttestationCode,
} from "@lodestar/native/gossip-validation";
import {ForkName, ForkSeq} from "@lodestar/params";
import {
  IBeaconStateView,
  NativeBeaconStateView,
  computeEpochAtSlot,
  createIndexedSignatureSetFromComponents,
} from "@lodestar/state-transition";
import {Epoch, RootHex, SingleAttestation, ValidatorIndex, phase0, ssz} from "@lodestar/types";
import {Logger, fromHex, toRootHex} from "@lodestar/utils";
import {Metrics} from "../../metrics/index.js";
import type {NativeAttestationRef} from "../../network/processor/types.js";
import {getShufflingDependentRoot} from "../../util/dependentRoot.js";
import {getCommitteeIndexFromSingleAttestationSerialized} from "../../util/sszBytes.js";
import {AttestationError, AttestationErrorCode, GossipAction} from "../errors/index.js";
import {IBeaconChain} from "../interface.js";
import {RegenCaller} from "../regen/index.js";
import {SeenAttesters} from "../seenCache/seenAttesters.js";
import {ShufflingStateListener} from "../shufflingCache.js";
import {BatchResult, GossipAttestation, Step0Result, validateGossipAttestationsSameAttData} from "./attestation.js";

/** Size of an electra `SingleAttestation`, the only format the native path reads. */
const SINGLE_ATTESTATION_SIZE = 240;
const MAX_MISMATCH_WARNINGS = 20;
/**
 * Shadow mode runs native batches on the libuv pool, which BLS back-pressure does not see. Past
 * this many in flight, batches are not compared.
 */
const MAX_IN_FLIGHT_BATCHES = 64;
/** Concurrent `supplyShuffling` regens, as many as the shuffling cache allows TypeScript validation. */
const MAX_SUPPLIES = 2;

type NativeMode = "shadow" | "on";
type Window = {latestSlot: number; earliestEpoch: number};
type AttestationResult = BatchResult["results"][number];

const missingShufflingError = Error("No kept shuffling for the voted block's chain");
const undecidableError = Error("Native validation could not decide the attestation");

const nativeErrorCodes: Record<NativeAttestationCode, AttestationErrorCode | null> = {
  [nativeAttestationCode.valid]: null,
  [nativeAttestationCode.undecidable]: null,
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
  [nativeAttestationCode.unknownBlock]: AttestationErrorCode.UNKNOWN_OR_PREFINALIZED_BEACON_BLOCK_ROOT,
  [nativeAttestationCode.missingShuffling]: AttestationErrorCode.MISSING_STATE_TO_VERIFY_ATTESTATION,
};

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
 * Validates gossip `SingleAttestation`s, the format since electra, on native threads, against snapshots
 * of the native fork choice store, rebuilt as it changes, and of the shufflings kept from the native
 * states the shuffling cache processes. Those include states off the head's chain, so votes for
 * blocks there validate natively too.
 *
 * The native checks mirror `validateGossipAttestationsSameAttData` and decide every attestation the
 * gossip queue hands them; what the snapshot cannot support is ignored. A batch missing a kept
 * shuffling is validated once more after `supplyShuffling`. Native code rechecks
 * acceptances against the live store before handing them back. In `on` mode the TypeScript path
 * validates what native validation does not decide: batches before a snapshot is published,
 * and forks before electra. In `shadow` mode the TypeScript verdicts are used and native ones, run
 * beside them, are only compared.
 */
export class NativeAttestationValidator {
  private closed = false;
  private mismatchWarnings = 0;
  private inFlight = 0;
  /** In-flight `supplyShuffling` regens by `${epoch}:${decisionRoot}`. */
  private readonly supplies = new Map<string, Promise<void>>();
  private readonly shufflingListener: ShufflingStateListener = {
    has: (epoch, decisionRoot) => gossipValidation.hasShuffling(epoch, fromHex(decisionRoot)),
    onState: (state) => this.cacheShufflings(state),
  };

  constructor(
    private readonly chain: IBeaconChain,
    forkChoice: NativeForkChoice,
    readonly mode: NativeMode,
    private readonly logger: Logger,
    private readonly metrics: Metrics | null
  ) {
    try {
      gossipValidation.attach(forkChoice.nativeStore, chain.opts.maxSkipSlots ?? -1);
      chain.shufflingCache.setStateListener(this.shufflingListener);
      this.cacheShufflings(chain.getHeadState());
    } catch (e) {
      logger.warn("Failed to attach native gossip validation, using the JS path", {}, e as Error);
    }
    // Native seen attesters exist from the first move; the clock's epoch event moves them on.
    if (chain.seenAttesters instanceof NativeSeenAttesters) {
      gossipValidation.advanceSeen(Math.max(chain.clock.currentEpoch, 0));
    }
  }

  /**
   * Regenerates the state holding the shuffling of `epoch` for votes for `blockRoot` unless the
   * native cache keeps it, and hands that state to both caches.
   */
  async supplyShuffling(epoch: Epoch, blockRoot: Uint8Array): Promise<void> {
    if (this.closed) return;
    const metric = this.metrics?.nativeGossipValidation.shufflingMisses;
    const root = toRootHex(blockRoot);
    try {
      const block = this.chain.forkChoice.getBlockHexDefaultStatus(root);
      if (block === null) {
        metric?.inc({supply: "unknown_block"});
        return;
      }
      const dependentRoot = getShufflingDependentRoot(
        this.chain.forkChoice,
        epoch,
        computeEpochAtSlot(block.slot),
        block
      );
      if (this.shufflingListener.has(epoch, dependentRoot)) {
        metric?.inc({supply: "cached"});
        return;
      }
      const key = `${epoch}:${dependentRoot}`;
      let supply = this.supplies.get(key);
      if (supply === undefined) {
        if (this.supplies.size >= MAX_SUPPLIES) {
          metric?.inc({supply: "busy"});
          return;
        }
        supply = this.regenShuffling(epoch, dependentRoot, block).finally(() => this.supplies.delete(key));
        this.supplies.set(key, supply);
      }
      await supply;
      // Native code refuses epochs it already pruned.
      metric?.inc({supply: this.shufflingListener.has(epoch, dependentRoot) ? "supplied" : "refused"});
    } catch (e) {
      metric?.inc({supply: "failed"});
      this.logger.debug("No shuffling for native gossip validation", {epoch, root}, e as Error);
    }
  }

  private async regenShuffling(epoch: Epoch, dependentRoot: RootHex, block: ProtoBlock): Promise<void> {
    const state = await this.chain.regenShufflingState(epoch, block, RegenCaller.validateGossipAttestation);
    const decisionRoot = state.getShufflingDecisionRoot(epoch);
    if (decisionRoot !== dependentRoot) {
      throw Error(`Shuffling decision root mismatch epoch=${epoch} expected=${dependentRoot} actual=${decisionRoot}`);
    }
    this.chain.shufflingCache.processState(state);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.chain.shufflingCache.setStateListener(null);
    try {
      gossipValidation.detach();
    } catch (e) {
      this.logger.debug("Failed to detach native gossip validation", {}, e as Error);
    }
  }

  /** Attestations the gossip queue did not hand to native validation. */
  async validate(fork: ForkName, attestations: GossipAttestation[]): Promise<BatchResult> {
    const seq = ForkSeq[fork];
    if (this.mode !== "shadow" || attestations.length === 0 || seq < ForkSeq.electra) {
      return validateGossipAttestationsSameAttData(fork, this.chain, attestations);
    }
    const native = this.runNative(seq, attestations);
    const result = await validateGossipAttestationsSameAttData(fork, this.chain, attestations);
    native
      .then((nativeResult) => {
        if (nativeResult !== null) this.compare(attestations, result, nativeResult);
      })
      .catch((e) => this.logger.debug("Failed to compare native gossip attestation verdicts", {}, e as Error));
    return result;
  }

  private readonly cacheShufflings = (state: IBeaconStateView): void => {
    if (this.closed || !(state instanceof NativeBeaconStateView)) return;
    try {
      gossipValidation.cacheShufflings(state.binding as Parameters<typeof gossipValidation.cacheShufflings>[0]);
    } catch (e) {
      this.logger.debug("Failed to cache shufflings for native gossip validation", {}, e as Error);
    }
  };

  /** Clock bounds of the attestation propagation range. */
  window(): Window {
    const {clock, config} = this.chain;
    const disparitySec = config.MAXIMUM_GOSSIP_CLOCK_DISPARITY / 1000;
    return {
      latestSlot: Math.max(clock.slotWithFutureTolerance(disparitySec), 0),
      earliestEpoch: Math.max(computeEpochAtSlot(clock.slotWithPastTolerance(disparitySec)) - 1, 0),
    };
  }

  /** Shadow mode. Resolves with null when native validation is busy or failed. */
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

  /** Verdicts for attestations a native worker validated from the gossip queue, seen attester check included. */
  applyQueued(attestations: GossipAttestation[], refs: NativeAttestationRef[]): BatchResult {
    const seenAttesters = this.chain.seenAttesters;
    const native = refs[0].results;
    const results = new Array<AttestationResult>(attestations.length);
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

    let signatures = 0;
    let undecidable = 0;
    for (const [i, attestation] of attestations.entries()) {
      const j = refs[i].index;
      const code = native.codes[j] as NativeAttestationCode;
      if (code === nativeAttestationCode.undecidable) undecidable++;
      if (code === nativeAttestationCode.attestationAlreadyKnown) {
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

    this.metrics?.nativeGossipValidation.messages.inc({path: "native"}, attestations.length - undecidable);
    if (undecidable > 0) this.metrics?.nativeGossipValidation.messages.inc({path: "undecidable"}, undecidable);
    return {results, batchableBls: signatures >= this.chain.opts.minSameMessageSignatureSetsToBatch};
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
      case nativeAttestationCode.unknownBlock:
        return new AttestationError(GossipAction.IGNORE, {
          code: AttestationErrorCode.UNKNOWN_OR_PREFINALIZED_BEACON_BLOCK_ROOT,
          root: toRootHex(getData().beaconBlockRoot),
        });
      case nativeAttestationCode.missingShuffling:
        return new AttestationError(GossipAction.IGNORE, {
          code: AttestationErrorCode.MISSING_STATE_TO_VERIFY_ATTESTATION,
          error: missingShufflingError,
        });
      case nativeAttestationCode.undecidable:
        return new AttestationError(GossipAction.IGNORE, {
          code: AttestationErrorCode.MISSING_STATE_TO_VERIFY_ATTESTATION,
          error: undecidableError,
        });
      default:
        throw Error(`Unexpected native attestation code ${code}`);
    }
  }

  /** Shadow mode: counts where the native verdict differs from the TypeScript one. */
  private compare(attestations: GossipAttestation[], ts: BatchResult, native: NativeAttestationResults): void {
    const metrics = this.metrics?.nativeGossipValidation;
    for (const [i, attestation] of attestations.entries()) {
      const code = native.codes[i] as NativeAttestationCode;
      if (code === nativeAttestationCode.undecidable) {
        metrics?.messages.inc({path: "undecidable"});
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
