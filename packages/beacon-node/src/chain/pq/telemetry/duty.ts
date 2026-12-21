import {routes} from "@lodestar/api";
import {BeaconConfig} from "@lodestar/config";
import {GENESIS_SLOT, isForkPostIzar} from "@lodestar/params";
import {IClock, computeEpochAtSlot, computeTimeAtSlotMs, isIzarUpgradeEpoch} from "@lodestar/state-transition";
import {Epoch, RootHex, Slot, ValidatorIndex} from "@lodestar/types";
import {toPubkeyHex} from "@lodestar/utils";
import type {ProposalDutyObserver, ProposalObserver, ProposalStep} from "@lodestar/validator";
import {ORBIT_DUTY_HOOKS} from "./guard.js";
import {OrbitContextOpts, OrbitContexts} from "./orbit.js";
import {TelemetrySession} from "./session.js";
import {Closed, NOT_EXPOSED, NOT_REACHED, OrbitEvent, Ref, TimePoint} from "./types.js";

/** A revision still open this many slots after the start of its slot is closed as it stands */
const EXPIRY_SLOTS = 2;

type DutyOutcome = "published" | "failed" | "cancelled" | "superseded" | "missed_deadline" | "unknown";

/** The step a proposal acting on a revision reached last, `null` while none does */
type RevisionStep = "started" | ProposalStep | "publishing" | null;

const FAILURE_REASONS: Record<Exclude<RevisionStep, null>, string> = {
  started: "other",
  signing: "signing",
  construction: "construction",
  selection: "other",
  publishing: "publication",
};

type Revision = {
  key: string;
  pubkey: string;
  duty: Ref;
  revision: number;
  epoch: Epoch;
  slot: Slot;
  proposerIndex: ValidatorIndex;
  dependentRoot: RootHex;
  step: RevisionStep;
  /** Whether the beacon node was asked to produce its block */
  constructed: boolean;
  /** The root of the block it signed */
  blockRoot: RootHex | null;
  expiry: NodeJS.Timeout;
};

export type OrbitDutyTelemetryOpts = OrbitContextOpts;

/**
 * Validator client hooks of https://github.com/ethDreamer/pq-measurement-spec/blob/fbd01887/spec/orbit.md:
 * the proposal duties of Izar slots this client schedules, each revision of one and how it ends.
 */
export class OrbitDutyTelemetry implements ProposalDutyObserver {
  private readonly contexts: OrbitContexts;
  /** The open revision of each duty, by its slot and proposer */
  private readonly open = new Map<string, Revision>();
  /** The duties a proposal acted on, which a later fetch of their epoch does not schedule again */
  private readonly proposed = new Map<string, Slot>();
  private closed = false;

  constructor(
    private readonly config: BeaconConfig,
    private readonly clock: IClock,
    opts: OrbitDutyTelemetryOpts,
    private readonly session: TelemetrySession,
    signal: AbortSignal
  ) {
    session.registerEvents([OrbitEvent.context, OrbitEvent.dutyScheduled, OrbitEvent.dutyCompleted]);
    session.registerHooks(ORBIT_DUTY_HOOKS);
    this.contexts = new OrbitContexts(config, opts, session, {
      duty: {
        status: "available",
        description:
          "BlockDutiesService.pollBeaconProposers as it handles the proposer duties of the beacon node, those of local validators that are doppelganger safe, from the current slot on. A duty is a slot and proposer. The same duty under a new dependent root supersedes its revision, schedule_changed at the Izar upgrade epoch, which redraws its proposers, and reorg otherwise. A duty no longer returned is cancelled, reorg under a new dependent root outside that epoch and other otherwise. A fetch with the same dependent root revises nothing, and a duty a proposal acts on is revised no more. Removing a key cancels its duties, other. BlockProposingService.createAndPublishBlockGloas closes it: failed by the step that threw, signing for the RANDAO reveal or the block, construction for produceBlockV4 and other for the checks of the block produced. A success status of publishBlockV2 is published: by the beacon-APIs a beacon node answers one once the block passed its broadcast validation and was broadcast, and Lodestar's only after its gossip publish call returned, or for a block it already knows, which it does not publish again. A 400 of the only beacon node, a refusal before the broadcast by the beacon-APIs and in Lodestar, is failed, publication, its CL publication not reached. Any other failure of the publication, a 5xx that can follow the broadcast, a failed request or a 400 of one of several beacon nodes, another of which may have published, leaves the revision open, unknown at its expiry. The beacon node exposes no proposal attempt, CL publication or invocation time. A produceBlockV4 reaching the client's request timeout, one slot unless --http.requestTimeout sets it, abandons the proposal: missed_deadline at its start plus that timeout, or failed, construction, with fallback nodes or retries, which restart a request. A publication that times out stays open. A revision open two slots after its slot starts expires. Shutdown cancels a revision, or leaves it unknown once its publication is requested.",
      },
      packing: {status: "not_applicable", description: "The beacon node packs the block the validator client proposes"},
      verification: {status: "not_applicable", description: "The validator client verifies no blocks"},
    });
    const shutdown = (): void => this.shutdown();
    // Before the requests it aborts fail, which would be told of as failures of their proposals
    signal.addEventListener("abort", shutdown, {once: true});
    session.onClose(shutdown);
  }

  onProposerDuties(epoch: Epoch, dependentRoot: RootHex, duties: routes.validator.ProposerDuty[]): void {
    this.session.guard("orbit.duty.discovered", () => {
      if (this.closed) return;
      const currentSlot = this.clock.getCurrentSlot();
      for (const [key, slot] of this.proposed) {
        if (slot < currentSlot) this.proposed.delete(key);
      }
      const fetched = new Map<string, routes.validator.ProposerDuty>();
      for (const duty of duties) {
        if (
          duty.slot <= GENESIS_SLOT ||
          computeEpochAtSlot(duty.slot) !== epoch ||
          !isForkPostIzar(this.config.getForkName(duty.slot))
        ) {
          continue;
        }
        fetched.set(getDutyKey(duty.slot, toPubkeyHex(duty.pubkey)), duty);
      }
      const known = this.session.now();
      // The Izar upgrade redraws the proposers of its epoch, which the last block before it decides
      const redrawn = isIzarUpgradeEpoch(this.config, epoch);
      for (const revision of this.open.values()) {
        if (revision.epoch !== epoch || revision.step !== null || fetched.has(revision.key)) continue;
        const reason = revision.dependentRoot === dependentRoot || redrawn ? "other" : "reorg";
        this.complete(revision, "cancelled", reason, known);
      }
      for (const [key, duty] of fetched) {
        // A duty of a slot already begun is no longer acted on, the one a proposal acts on stays as it is
        if (duty.slot < currentSlot) continue;
        const revision = this.open.get(key);
        if (revision === undefined) {
          if (!this.proposed.has(key)) this.schedule(key, duty, dependentRoot, known, null);
        } else if (revision.step === null && revision.dependentRoot !== dependentRoot) {
          this.complete(revision, "superseded", redrawn ? "schedule_changed" : "reorg", known);
          this.schedule(key, duty, dependentRoot, known, revision);
        }
      }
    });
  }

  onDutiesRemoved(pubkey: string): void {
    this.session.guard("orbit.duty.removed", () => {
      const at = this.session.now();
      for (const revision of this.open.values()) {
        if (revision.step === null && revision.pubkey === pubkey) {
          this.complete(revision, "cancelled", "other", at);
        }
      }
    });
  }

  onProposal(slot: Slot, pubkey: string): ProposalObserver | undefined {
    return this.session.guard("orbit.duty.proposal", () => {
      const key = getDutyKey(slot, pubkey);
      const revision = this.open.get(key);
      if (this.closed || revision === undefined) return undefined;
      revision.step = "started";
      this.proposed.set(key, slot);
      const guard = (fn: () => void): void => {
        this.session.guard("orbit.duty.proposal", fn);
      };
      return {
        reached: (step) =>
          guard(() => {
            if (step === "construction") revision.constructed = true;
            revision.step = step;
          }),
        publishing: (blockRoot) =>
          guard(() => {
            revision.blockRoot = blockRoot;
            revision.step = "publishing";
          }),
        published: () => guard(() => this.complete(revision, "published", "none", this.session.now())),
        refused: () => guard(() => this.complete(revision, "failed", "publication", this.session.now())),
        timedOut: (deadlineMs) =>
          guard(() =>
            this.complete(revision, "missed_deadline", "deadline", this.session.now(), "resolved", deadlineMs)
          ),
        failed: () =>
          guard(() => {
            // Another failure of the publication can follow the broadcast of the block
            if (revision.step === "publishing") return;
            this.complete(revision, "failed", FAILURE_REASONS[revision.step ?? "started"], this.session.now());
          }),
      };
    });
  }

  private schedule(
    key: string,
    duty: routes.validator.ProposerDuty,
    dependentRoot: RootHex,
    known: TimePoint,
    previous: Revision | null
  ): void {
    const {slot} = duty;
    const expiry = setTimeout(
      () =>
        this.session.guard("orbit.duty.expire", () =>
          this.complete(revision, "unknown", "none", this.session.now(), "expired")
        ),
      Math.max(0, this.clock.msToSlot(slot + EXPIRY_SLOTS))
    );
    expiry.unref();
    const revision: Revision = {
      key,
      pubkey: toPubkeyHex(duty.pubkey),
      duty: previous?.duty ?? this.session.newRef("orbit-duty"),
      revision: previous === null ? 0 : previous.revision + 1,
      epoch: computeEpochAtSlot(slot),
      slot,
      proposerIndex: duty.validatorIndex,
      dependentRoot,
      step: null,
      constructed: false,
      blockRoot: null,
      expiry,
    };
    this.open.set(key, revision);
    const scheduledMs = computeTimeAtSlotMs(this.config, slot, this.clock.genesisTime * 1000);
    this.session.emit(
      OrbitEvent.dutyScheduled,
      this.contexts.get(slot),
      {
        duty: revision.duty,
        revision: revision.revision,
        slot,
        proposer_index: revision.proposerIndex,
        known,
        scheduled_publish_unix_ns: String(BigInt(scheduledMs) * 1_000_000n),
      },
      known
    );
  }

  private complete(
    revision: Revision,
    outcome: DutyOutcome,
    reason: string,
    at: TimePoint,
    cause: Closed["cause"] = "resolved",
    deadlineMs?: number
  ): void {
    if (this.open.get(revision.key) !== revision) return;
    this.open.delete(revision.key);
    clearTimeout(revision.expiry);
    // A refused publication is refused before its broadcast
    const publishing = revision.step === "publishing" && outcome !== "failed";
    this.session.emit(
      OrbitEvent.dutyCompleted,
      this.contexts.get(revision.slot),
      {
        duty: revision.duty,
        revision: revision.revision,
        slot: revision.slot,
        proposer_index: revision.proposerIndex,
        closed: {at, cause},
        outcome,
        reason,
        proposal_attempt: revision.constructed ? NOT_EXPOSED : NOT_REACHED,
        // A block being signed may have been signed by the time the proposal is no longer observed, a RANDAO
        // reveal being signed precedes its block
        block_root:
          revision.blockRoot ??
          (revision.step === "signing" && revision.constructed && outcome !== "failed" ? NOT_EXPOSED : NOT_REACHED),
        cl_publication: publishing ? NOT_EXPOSED : NOT_REACHED,
        published_at: publishing ? NOT_EXPOSED : NOT_REACHED,
        ...(deadlineMs === undefined ? {} : {deadline_unix_ns: String(BigInt(Math.floor(deadlineMs)) * 1_000_000n)}),
      },
      at
    );
  }

  private shutdown(): void {
    this.session.guard("orbit.duty.shutdown", () => {
      if (this.closed) return;
      this.closed = true;
      const at = this.session.now();
      for (const revision of this.open.values()) {
        if (revision.step === "publishing") {
          this.complete(revision, "unknown", "none", at, "interrupted");
        } else {
          this.complete(revision, "cancelled", "shutdown", at);
        }
      }
    });
  }
}

function getDutyKey(slot: Slot, pubkey: string): string {
  return `${slot}:${pubkey}`;
}
