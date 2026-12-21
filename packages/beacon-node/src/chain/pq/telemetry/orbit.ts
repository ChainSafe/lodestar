import {BeaconConfig} from "@lodestar/config";
import {
  MAX_ATTESTATION_SIGNATURES_PER_BLOCK,
  MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK,
  MAX_ORBIT_ATTESTATION_SIGNATURES_PER_BLOCK,
  XMSS_SIGNATURE_SIZE,
  isForkPostIzar,
} from "@lodestar/params";
import {
  AttestationSignatureStats,
  ClockPoint,
  IBeaconStateView,
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
} from "@lodestar/state-transition";
import {RootHex, Slot, ValidatorIndex} from "@lodestar/types";
import {toHex, toRootHex} from "@lodestar/utils";
import type {IBlockInput} from "../../blocks/blockInput/index.js";
import {BlockError, BlockErrorCode} from "../../errors/index.js";
import type {IzarPackingBudget} from "../../opPools/izarAttestationPool.js";
import {type ClJobAttempts, type ClTelemetry, type ClTelemetryOpts, isAborted} from "./cl.js";
import {INSTRUMENTATION_SCOPE, INSTRUMENTATION_VERSION} from "./exporter.js";
import {ORBIT_HOOKS} from "./guard.js";
import {TelemetrySession} from "./session.js";
import {NOT_APPLICABLE, NOT_EXPOSED, NOT_REACHED, OrbitEvent, Point, RecordData, TelemetryRecord} from "./types.js";

const CONTEXT_ANNOUNCE_INTERVAL_MS = 10 * 60 * 1000;
/** The observations of this family that can be lost, by their event and why */
const OBSERVATION_LOSSES = [
  [OrbitEvent.proposalAttempt, "capacity"],
  [OrbitEvent.proposalAttempt, "other"],
  [OrbitEvent.blockVerification, "capacity"],
] as const;

// These native failures precede the attestations in process_block.zig and process_operations.zig. The stats
// of a block without attestation signatures cannot tell whether its transition failed before them.
const BEFORE_ATTESTATION_VERIFICATION = new Set([
  "outdatedSlot",
  "InvalidProposerIndex",
  "InvalidBlockSignature",
  "InvalidBlockForkForState",
  "InvalidBlockTypeForFork",
  "ParentExecutionRequestsNotEmpty",
  "PreIzarParentRequestsNotEmpty",
  "ParentExecutionRequestsRootMismatch",
  "InvalidBuilderPendingPaymentIndex",
  "BuilderNotAdded",
  "BlockSlotMismatch",
  "BlockNotNewerThanLatestHeader",
  "BlockProposerIndexMismatch",
  "BlockParentRootMismatch",
  "BlockProposerSlashed",
  "InvalidNextWithdrawalBuilderIndex",
  "InvalidNextWithdrawalValidatorIndex",
  "TooManyBlobCommitments",
  "SelfBuildNonZeroAmount",
  "SelfBuildNonZeroSignature",
  "BuilderNotActive",
  "InvalidBuilderVersion",
  "BuilderInsufficientBalance",
  "InvalidBidSignature",
  "BidSlotMismatch",
  "ExecutionPayloadBidAtGenesis",
  "BidParentBlockHashMismatch",
  "BidBlockHashEqualsParent",
  "BidParentBlockRootMismatch",
  "BidPrevRandaoMismatch",
  "EpochTooFar",
  "InvalidVrfProof",
  "InvalidSignatureCounts",
  "InvalidProposerSlashingSlotMismatch",
  "InvalidProposerSlashingProposerIndexMismatch",
  "InvalidProposerSlashingProposerIndexOutOfRange",
  "InvalidProposerSlashingHeadersEqual",
  "InvalidProposerSlashingProposerNotSlashable",
  "InvalidProposerSlashingSignature",
  "InvalidAttesterSlashingNotSlashable",
  "InvalidAttesterSlashingAttestationInvalid",
  "InvalidAttesterSlashingNoSlashableValidators",
  "SlashingsCacheUninitialized",
  "PreviousTargetUnslashedBalanceUnderflow",
  "CurrentTargetUnslashedBalanceUnderflow",
  "AttestingSetNotFound",
]);

type VerificationOutcome = "valid" | "invalid" | "failed" | "not_reached" | "unknown";

/**
 * The outcome of the ordinary signature phase of a transition that verified signatures and threw `error`. A failed
 * xmssVerify throws at once, so that a phase that verified every position passed before the failure.
 */
function failedTransitionPhase(
  stats: AttestationSignatureStats,
  inputSignatures: number | undefined,
  error: unknown
): VerificationOutcome {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const message = error instanceof Error ? error.message : "";
  if (code === "InvalidSignature" && message.includes("attestation.signature slot=")) return "invalid";
  if (stats.started !== null) return stats.freshVerifications === stats.inputSignatures ? "valid" : "failed";
  if ((inputSignatures ?? stats.inputSignatures) > 0) return "not_reached";
  const beforeAttestations =
    (typeof code === "string" && BEFORE_ATTESTATION_VERIFICATION.has(code)) ||
    (code === "PubkeyNotFound" && message.includes("proposer_index="));
  return beforeAttestations ? "not_reached" : "unknown";
}

/** `error` leaves the block of `input` to sync, until its own parent or the payload of that parent is known */
function isDeferredBy(error: unknown, input: IBlockInput): boolean {
  if (!(error instanceof BlockError)) return false;
  const {type} = error;
  return (
    (type.code === BlockErrorCode.PARENT_BLOCK_UNKNOWN || type.code === BlockErrorCode.PARENT_PAYLOAD_UNKNOWN) &&
    type.parentRoot === toRootHex(input.getBlock().message.parentRoot)
  );
}

/** The production of a block for a proposal, whose builds share its one packing */
export type OrbitProposal = {
  setProposer(state: IBeaconStateView): void;
  startPacking(): {budget: IzarPackingBudget; finish(completed: boolean): void};
  /** Begins a build of a candidate, which is its own attempt */
  build(): OrbitBuild | undefined;
};

export type OrbitBuild = {
  /** Closes with the root of the candidate it assembled, or without one when it failed */
  close(root?: RootHex): void;
  /** Closes it for `error`: cancelled when the shutdown aborted it, failed otherwise */
  fail(error: unknown): void;
};

export type OrbitVerification = {
  inputSignatures?: number;
  /** Closes it before its signatures, at an early gate or a defer: `error` is what ended the attempt there */
  close(outcome: "not_reached", stats?: null, error?: unknown): void;
  /** Closes it at the end of its transition, whose `stats` are null when it verified no signatures */
  close(outcome: "valid" | "error", stats: AttestationSignatureStats | null, error?: unknown): void;
  /** Ends it without a record: its block was skipped as known or finalized and never entered validation */
  discard(): void;
};

export type OrbitContextOpts = Pick<ClTelemetryOpts, "deploymentRef" | "clientCommit" | "genesisTime">;
type OrbitHook = {status: "available" | "not_exposed" | "not_applicable"; description: string};
/** What the hooks of a process observe, and where */
export type OrbitHooks = {duty: OrbitHook; packing: OrbitHook; verification: OrbitHook};

/** The contexts of the orbit family a process emits, one for each fork its records are of */
export class OrbitContexts {
  private readonly contexts = new Map<string, TelemetryRecord>();

  constructor(
    private readonly config: BeaconConfig,
    private readonly opts: OrbitContextOpts,
    private readonly session: TelemetrySession,
    private readonly hooks: OrbitHooks
  ) {
    this.get(computeStartSlotAtEpoch(config.IZAR_FORK_EPOCH));
    const announce = setInterval(() => {
      for (const context of this.contexts.values()) session.reannounce(context);
    }, CONTEXT_ANNOUNCE_INTERVAL_MS);
    announce.unref();
    session.onClose(() => clearInterval(announce));
  }

  /** The id of the context of the fork of `slot`, which is established the first time */
  get(slot: Slot): string {
    const boundary = this.config.getForkBoundaryAtEpoch(computeEpochAtSlot(slot));
    const digest = toHex(this.config.forkBoundary2ForkDigest(boundary));
    const id = `orbit-context-${digest}`;
    if (!this.contexts.has(id)) {
      const context = this.session.emit(
        OrbitEvent.context,
        id,
        {
          chain: {
            genesis_validators_root: toHex(this.config.genesisValidatorsRoot),
            genesis_time_unix_seconds: this.opts.genesisTime,
            slot_duration_ns: String(BigInt(this.config.getSlotDurationMs(boundary.fork)) * 1_000_000n),
          },
          fork_digest: digest,
          client_revision: this.opts.clientCommit,
          instrumentation_revision: `${INSTRUMENTATION_SCOPE}/${INSTRUMENTATION_VERSION}`,
          deployment_ref: this.opts.deploymentRef,
          clock: {
            source_process_id: this.session.processId,
            wall_resolution_ns: "1000000",
            monotonic_resolution_ns: "1",
            monotonic_origin: "process.hrtime.bigint() at telemetry session start",
          },
          hooks: this.hooks,
          signature_limits: {
            total: MAX_ATTESTATION_SIGNATURES_PER_BLOCK,
            orbit: MAX_ORBIT_ATTESTATION_SIGNATURES_PER_BLOCK,
            attester_slashing: MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK,
            xmss_signature_bytes: XMSS_SIGNATURE_SIZE,
          },
        },
        this.session.now()
      );
      this.contexts.set(id, context);
    }
    return id;
  }
}

/** Beacon-node hooks of https://github.com/ethDreamer/pq-measurement-spec/blob/fbd01887/spec/orbit.md */
export class OrbitTelemetry {
  private readonly contexts: OrbitContexts;
  private readonly open = new Set<() => void>();

  constructor(
    config: BeaconConfig,
    private readonly opts: ClTelemetryOpts,
    private readonly session: TelemetrySession
  ) {
    session.registerEvents([OrbitEvent.context, OrbitEvent.proposalAttempt, OrbitEvent.blockVerification]);
    session.registerHooks(ORBIT_HOOKS);
    for (const [event, reason] of OBSERVATION_LOSSES) session.metrics?.observationLosses.inc({event, reason}, 0);
    this.contexts = new OrbitContexts(config, opts, session, {
      duty: {
        status: "not_applicable",
        description: "The validator client owns proposal duties. The BN receives no duty reference.",
      },
      packing: {
        status: "available",
        description:
          "One attempt per chain.produceBlock call of produceBlockV4: the build of the local engine payload, and the build of the best bid once one arrives. Both carry the one packing of produceCommonBlockBody they share, as it stands when the build closes. The head supplies the proposer index if the production state is unavailable. Timing includes the synchronous IzarAttestationPool.getAttestationsForBlock and its metrics timer. Entry fixes the view. Candidates count as eligible after the committee and participation checks, before the orbit cap excludes them. The scope is snapshot when every candidate of the pool was examined, examined when the signature cap or the attestation cap stopped the examination with candidates left. A build closes, selected or not, when produceBlockWrapper has assembled its candidate and its root, when it fails, cancelled, shutdown when the shutdown aborts it, or after two slots.",
      },
      verification: {
        status: "available",
        description:
          "Block import and API consensus checks. Native stateTransition verifies ordinary XMSS inline, one xmssVerify per position, without a result cache, and none of a trusted block. started is read at the first signature-specific preparation of the first ordinary attestation, finished after the last xmssVerify returns or fails, on CLOCK_REALTIME, floored to the declared millisecond, and CLOCK_MONOTONIC, the clock of process.hrtime.bigint(). The interval includes the per-attestation work between verifications: validation, attesting indices and participation updates. fresh_verifications counts the xmssVerify calls begun, a failing one included. Close at transition return before state-root checks, early gate or interruption. A block whose parent or parent payload is unknown is not_reached, deferred when unknown block sync or the publishBlock API keeps it for a retry, otherwise early_gate, as in range sync, which downloads the batch again. One whose job the shutdown aborts before the phase is not_reached, cancelled. A transition failure after the last verification leaves the phase valid, another one once signature work began is failed/other with finished not exposed. The failure of a block without attestation signatures is not_reached for a check known to precede the attestations, otherwise unknown. A block skipped as known or finalized has no record. cl_processing is the gossip attempt that handed the block to the block processor or the sync retry of a deferred one, otherwise not_exposed.",
      },
    });
    session.onClose(() => {
      for (const close of this.open) close();
    });
  }

  proposal(slot: Slot, parentRoot: RootHex, getHeadProposer: () => ValidatorIndex): OrbitProposal | undefined {
    const session = this.session;
    return session.guard("orbit.proposal", () => {
      const context = this.contexts.get(slot);
      // After an epoch boundary the head can no longer look up the previous slot's proposer.
      let proposerIndex = session.guard("orbit.proposal.headProposer", getHeadProposer);
      let packing: RecordData = {
        started: NOT_REACHED,
        finished: NOT_REACHED,
        selection_cut: NOT_REACHED,
        outcome: "not_reached",
        eligible: {scope: "not_reached", core: NOT_REACHED, orbit: NOT_REACHED},
        selected: {core: NOT_REACHED, orbit: NOT_REACHED},
        attester_slashing: {selected: NOT_REACHED, reserved: NOT_REACHED},
        ordinary_limit: NOT_REACHED,
      };
      const build = (): OrbitBuild | undefined => {
        const attempt = session.newRef("orbit-proposal");
        if (!session.takeSummarySlot()) {
          session.metrics?.observationLosses.inc({event: OrbitEvent.proposalAttempt, reason: "capacity"});
          return undefined;
        }
        const finish = (cause: "resolved" | "expired" | "shutdown", root?: RootHex): void => {
          session.guard("orbit.proposal.close", () => {
            if (!this.open.delete(interrupt)) return;
            clearTimeout(timeout);
            session.releaseSummarySlot();
            if (proposerIndex === undefined) {
              session.metrics?.observationLosses.inc({event: OrbitEvent.proposalAttempt, reason: "other"});
              return;
            }
            const at = session.now();
            const outcome =
              cause === "expired"
                ? "unknown"
                : cause === "shutdown"
                  ? "cancelled"
                  : root === undefined
                    ? "failed"
                    : "built";
            session.emit(
              OrbitEvent.proposalAttempt,
              context,
              {
                attempt,
                slot,
                proposer_index: proposerIndex,
                parent_root: parentRoot,
                duty: NOT_EXPOSED,
                closed: {at, cause: cause === "expired" ? "expired" : "resolved"},
                outcome,
                reason: outcome === "failed" ? "construction" : outcome === "cancelled" ? "shutdown" : "none",
                candidate_root: root ?? (cause === "expired" ? NOT_EXPOSED : NOT_REACHED),
                packing,
              },
              at
            );
          });
        };
        const interrupt = (): void => finish("shutdown");
        const timeout = setTimeout(() => finish("expired"), 2 * this.opts.slotDurationMs);
        timeout.unref();
        this.open.add(interrupt);
        return {
          close: (root) => finish("resolved", root),
          fail: (error) => finish(isAborted(error) ? "shutdown" : "resolved"),
        };
      };
      return {
        build: () => session.guard("orbit.proposal.build", build),
        setProposer(state) {
          proposerIndex =
            session.guard("orbit.proposal.proposer", () => state.getBeaconProposer(slot)) ?? proposerIndex;
        },
        startPacking() {
          const started = session.guard("orbit.packing.start", () => session.now()) ?? NOT_EXPOSED;
          const budget = {
            slashingSignatures: 0,
            signatureBudget: 0,
            orbitBudget: 0,
            eligibleCore: 0,
            eligibleOrbit: 0,
            stoppedEarly: false,
          };
          const finish = (completed: boolean): void => {
            session.guard("orbit.packing.finish", () => {
              const finished = session.now();
              const ordinaryLimit = Math.max(0, MAX_ATTESTATION_SIGNATURES_PER_BLOCK - budget.slashingSignatures);
              const orbit = MAX_ORBIT_ATTESTATION_SIGNATURES_PER_BLOCK - budget.orbitBudget;
              const core = ordinaryLimit - budget.signatureBudget - orbit;
              packing = {
                ...packing,
                started,
                selection_cut: started,
                finished,
                outcome: completed ? "completed" : "failed",
                eligible: completed
                  ? {
                      scope: budget.stoppedEarly ? "examined" : "snapshot",
                      core: budget.eligibleCore,
                      orbit: budget.eligibleOrbit,
                    }
                  : {scope: "not_exposed", core: NOT_EXPOSED, orbit: NOT_EXPOSED},
                selected: completed ? {core, orbit} : {core: NOT_REACHED, orbit: NOT_REACHED},
                attester_slashing: {selected: budget.slashingSignatures, reserved: budget.slashingSignatures},
                ordinary_limit: ordinaryLimit,
              };
            });
          };
          return {budget, finish};
        },
      };
    });
  }

  /**
   * The verification attempts of the decoded blocks of a job. `clAttempts` gives, by block, the CL
   * processing attempt that handed it over: another processing of the block shares its root, not its cause.
   * `retainsUnknownParent` when the caller keeps a block whose parent is unknown for a later retry, which defers it.
   */
  verifications(
    inputs: IBlockInput[],
    cl: ClTelemetry | null,
    clAttempts?: ClJobAttempts,
    retainsUnknownParent = false
  ): Map<IBlockInput, OrbitVerification> {
    const attempts = new Map<IBlockInput, OrbitVerification>();
    const session = this.session;
    for (const input of inputs) {
      session.guard("orbit.verification", () => {
        if (!isForkPostIzar(input.forkName) || !input.hasBlock() || attempts.has(input)) return;
        const context = this.contexts.get(input.slot);
        const attempt = session.newRef("orbit-verification");
        const clProcessing = cl === null ? NOT_APPLICABLE : (clAttempts?.get(input) ?? NOT_EXPOSED);
        if (!session.takeSummarySlot()) {
          session.metrics?.observationLosses.inc({event: OrbitEvent.blockVerification, reason: "capacity"});
          return;
        }
        const close = (
          outcome: "valid" | "not_reached" | "error" | "interrupted",
          stats: AttestationSignatureStats | null = null,
          error?: unknown
        ): void => {
          session.guard("orbit.verification.close", () => {
            if (!attempts.delete(input)) return;
            this.open.delete(interrupt);
            session.releaseSummarySlot();
            const at = session.now();
            const count = verification.inputSignatures;
            const result: VerificationOutcome =
              stats === null
                ? "not_reached"
                : outcome === "valid"
                  ? "valid"
                  : failedTransitionPhase(stats, count, error);
            const clock = (point: ClockPoint | null): Point =>
              point === null ? NOT_APPLICABLE : session.pointAt(point.wallNs, point.monotonicNs);
            const phase: RecordData =
              stats === null || result === "not_reached"
                ? {
                    outcome: "not_reached",
                    reason:
                      outcome === "interrupted" || isAborted(error)
                        ? "cancelled"
                        : retainsUnknownParent && isDeferredBy(error, input)
                          ? "deferred"
                          : "early_gate",
                    started: NOT_REACHED,
                    finished: NOT_REACHED,
                    counts_coverage: "not_reached",
                    fresh_verifications: NOT_REACHED,
                    cache_hits: NOT_REACHED,
                  }
                : {
                    outcome: result,
                    reason: result === "invalid" ? "invalid_signature" : result === "failed" ? "other" : "none",
                    started: clock(stats.started),
                    finished: result === "failed" ? NOT_EXPOSED : clock(stats.finished),
                    counts_coverage: "complete",
                    fresh_verifications: stats.freshVerifications,
                    cache_hits: 0,
                  };
            session.emit(
              OrbitEvent.blockVerification,
              context,
              {
                attempt,
                slot: input.slot,
                block_root: input.blockRootHex,
                cl_processing: clProcessing,
                closed: {at, cause: result === "unknown" ? "interrupted" : "resolved"},
                input_signatures: count ?? NOT_EXPOSED,
                ...phase,
              },
              at
            );
          });
        };
        const interrupt = (): void => close("interrupted");
        const verification: OrbitVerification = {
          close,
          discard: () => {
            if (!attempts.delete(input)) return;
            this.open.delete(interrupt);
            session.releaseSummarySlot();
          },
        };
        this.open.add(interrupt);
        attempts.set(input, verification);
      });
    }
    return attempts;
  }
}
