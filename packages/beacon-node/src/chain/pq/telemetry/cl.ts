import {BeaconConfig} from "@lodestar/config";
import {BUILDER_INDEX_SELF_BUILD, ForkAll, isForkPostGloas} from "@lodestar/params";
import {
  ExecutionPayloadEnvelope,
  RootHex,
  SignedBeaconBlock,
  SignedExecutionPayloadEnvelope,
  Slot,
} from "@lodestar/types";
import {TimeoutError, isErrorAborted, toHex, toRootHex} from "@lodestar/utils";
import type {ExecutionEngineOpts} from "../../../execution/engine/index.js";
import {ExecutionPayloadStatus, NewPayloadCallFailure} from "../../../execution/engine/interface.js";
import {isQueueErrorAborted} from "../../../util/queue/index.js";
import type {IBlockInput} from "../../blocks/blockInput/index.js";
import {PayloadError, PayloadErrorCode} from "../../blocks/importExecutionPayload.js";
import {
  BlockError,
  BlockErrorCode,
  ExecutionPayloadEnvelopeErrorCode,
  GossipAction,
  GossipActionError,
  isBlockErrorAborted,
} from "../../errors/index.js";
import {INSTRUMENTATION_SCOPE, INSTRUMENTATION_VERSION} from "./exporter.js";
import {CL_HOOKS, TelemetryHook} from "./guard.js";
import {TelemetrySession} from "./session.js";
import {
  ADMISSION_NOT_APPLICABLE,
  ADMISSION_NOT_REACHED,
  ADMISSION_UNKNOWN,
  Admission,
  ClEvent,
  ClockReading,
  Closed,
  GOSSIP_ID_RULE,
  Message,
  Missing,
  NOT_APPLICABLE,
  NOT_EXPOSED,
  NOT_REACHED,
  Point,
  PqPublishObserver,
  PublicationResult,
  RecordData,
  Ref,
  TelemetryRecord,
  TimePoint,
} from "./types.js";

const CONTEXT_ID = "cl-context-1";
/** A collector that lost its connection needs the context of the records that follow again */
const CONTEXT_ANNOUNCE_INTERVAL_MS = 10 * 60 * 1000;
/** A summary still open this many slots after it began is closed as it stands */
const SUMMARY_TIMEOUT_SLOTS = 2;
/** The contract fixes both: the window a first delivery is told from a later one in, and what is tracked at once */
const DEDUP_SLOTS = 64;
const MAX_TRACKED = 4096;
/** The observations of this family that can be lost, by their event and why */
const OBSERVATION_LOSSES = [
  [ClEvent.objectReceived, "capacity"],
  [ClEvent.objectReceived, "withheld"],
  [ClEvent.objectProcessed, "capacity"],
  [ClEvent.objectPublication, "capacity"],
] as const;
/** Split-envelope profiles use only import on blocks, other fork models need an agreement of their own */
const BLOCK_SCOPE =
  "Only blocks of slots from gloas on are recorded, the split-envelope model of this profile, with no data availability or execution of their own.";
/** `BUILDER_INDEX_SELF_BUILD` as the uint64 it is on the wire */
const BUILDER_INDEX_SELF_BUILD_UINT64 = "18446744073709551615";

export type ClObjectKind = "beacon_block" | "execution_payload_envelope";
type ClMessage = Message | Missing<"not_exposed" | "not_applicable">;
type Receipt = Ref | Missing<"not_exposed">;
type RelatedRef = Ref | Missing<"not_exposed" | "not_applicable">;
/** By block of a job of the block processor, the CL attempt it is processed for */
export type ClJobAttempts = ReadonlyMap<IBlockInput, RelatedRef>;
/** By block of a job of the block processor, the retry of a deferred attempt the job is */
export type ClJobRetries = ReadonlyMap<IBlockInput, ClGossipAttempt>;

const MESSAGE_NOT_EXPOSED: ClMessage = {missing: "not_exposed"};
const REF_NOT_EXPOSED: RelatedRef = {missing: "not_exposed"};
const REF_NOT_APPLICABLE: RelatedRef = {missing: "not_applicable"};
const ROOT_NOT_EXPOSED = {missing: "not_exposed"};

/** The delivery and the attempt the later results of an object belong to */
type Owner = {receipt: RelatedRef; attempt: RelatedRef; message: ClMessage};

/** What the API was handed of an object before it publishes it */
type Submission = {blockRoot: RootHex | null; locallyProduced: boolean};

export type ClTelemetryOpts = {
  /** The operator's reference to the mapping of this deployment */
  deploymentRef: string;
  clientCommit: string;
  genesisTime: number;
  slotDurationMs: number;
  getCurrentSlot: () => number;
  /** Only an engine of mode http, the default, validates payloads with an execution client */
  executionEngineMode?: ExecutionEngineOpts["mode"];
};

export function getBlockObject(block: SignedBeaconBlock<ForkAll>["message"], blockRoot: RootHex | null): RecordData {
  return {
    kind: "beacon_block",
    slot: block.slot,
    beacon_block_root: blockRoot ?? ROOT_NOT_EXPOSED,
    proposer_index: block.proposerIndex,
  };
}

/** The root of the signed envelope is not one this node computes, so it is not given */
export function getEnvelopeObject(envelope: ExecutionPayloadEnvelope): RecordData {
  return {
    kind: "execution_payload_envelope",
    slot: envelope.payload.slotNumber,
    beacon_block_root: toRootHex(envelope.beaconBlockRoot),
    builder_index:
      envelope.builderIndex === BUILDER_INDEX_SELF_BUILD
        ? BUILDER_INDEX_SELF_BUILD_UINT64
        : String(envelope.builderIndex),
    execution_block_hash: toRootHex(envelope.payload.blockHash),
    signed_envelope_root: ROOT_NOT_EXPOSED,
  };
}

/**
 * The `eth.cl.*` measurement events of this node: the signed blocks and signed payload envelopes it
 * publishes, takes from gossip and imports.
 *
 * Every time point is a reading of the wall clock and of the monotonic clock taken where it is
 * made, never one derived from the other.
 */
export class ClTelemetry {
  private readonly context: TelemetryRecord;
  private readonly summaryTimeoutNs: bigint;
  private readonly hasExecutionClient: boolean;
  /** By the bytes of the message, which the network processor and the gossip handler both hold */
  private readonly attempts = new WeakMap<Uint8Array, ClGossipAttempt>();
  /** The attempts admitted and not closed, oldest first */
  private readonly open = new Set<ClGossipAttempt>();
  /** Set for the deadline of the oldest open attempt, or earlier */
  private expiryTimer: NodeJS.Timeout | null = null;
  private readonly openPublications = new Set<() => void>();
  private readonly receipts = new Map<string, {expires: number; receipt: Receipt}>();
  private latestReceiptSlot = 0;
  private incompleteUntil = 0;
  /** By the signed object the chain imports */
  private readonly owners = new WeakMap<object, Owner>();
  /** By the signed block a gossip attempt left to sync, that attempt */
  private readonly deferred = new WeakMap<object, ClGossipAttempt>();
  /** By block, the gossip attempt that handed it to the block processor, until a job of it is pushed */
  private readonly handOvers = new WeakMap<IBlockInput, RelatedRef>();
  private readonly submissions = new WeakMap<object, Submission>();
  /** The signed envelopes whose data was found available, a decision told once */
  private readonly dataAvailable = new WeakSet<SignedExecutionPayloadEnvelope>();
  /** The signed envelopes whose payload was imported, a success told once */
  private readonly imported = new WeakSet<SignedExecutionPayloadEnvelope>();

  constructor(
    private readonly config: BeaconConfig,
    private readonly opts: ClTelemetryOpts,
    private readonly session: TelemetrySession
  ) {
    this.summaryTimeoutNs = BigInt(SUMMARY_TIMEOUT_SLOTS * opts.slotDurationMs) * 1_000_000n;
    this.hasExecutionClient = (opts.executionEngineMode ?? "http") === "http";
    session.registerEvents(Object.values(ClEvent));
    session.registerHooks(CL_HOOKS);
    for (const [event, reason] of OBSERVATION_LOSSES) session.metrics?.observationLosses.inc({event, reason}, 0);

    this.context = this.emit(
      ClEvent.context,
      {
        chain: {
          genesis_validators_root: toHex(config.genesisValidatorsRoot),
          genesis_time_unix_seconds: opts.genesisTime,
          slot_duration_ns: String(BigInt(opts.slotDurationMs) * 1_000_000n),
        },
        client_revision: opts.clientCommit,
        instrumentation_revision: `${INSTRUMENTATION_SCOPE}/${INSTRUMENTATION_VERSION}`,
        protocol: "gossipsub",
        protocol_variant: "whole-object-default",
        gossip_id_rule: GOSSIP_ID_RULE,
        deployment_ref: opts.deploymentRef,
        clock: {
          source_process_id: session.processId,
          // Date.now()
          wall_resolution_ns: "1000000",
          monotonic_resolution_ns: "1",
          monotonic_origin: "process.hrtime.bigint() when the telemetry of the process began",
        },
        coverage: [
          getCoverage("beacon_block", this.hasExecutionClient),
          getCoverage("execution_payload_envelope", this.hasExecutionClient),
        ],
        limits: {
          dedup_slots: DEDUP_SLOTS,
          max_tracked_receipts: MAX_TRACKED,
          summary_timeout_slots: SUMMARY_TIMEOUT_SLOTS,
        },
      },
      this.now()
    );

    const announce = setInterval(() => session.reannounce(this.context), CONTEXT_ANNOUNCE_INTERVAL_MS);
    announce.unref();
    session.onClose(() => {
      clearInterval(announce);
      if (this.expiryTimer !== null) clearTimeout(this.expiryTimer);
      for (const attempt of this.open) attempt.expire("interrupted");
      for (const close of this.openPublications) close();
    });
  }

  now(): TimePoint {
    return this.session.now();
  }

  newRef(kind: string): Ref {
    return this.session.newRef(kind);
  }

  emit(event: ClEvent, data: RecordData, at: TimePoint): TelemetryRecord {
    return this.session.emit(event, CONTEXT_ID, data, at);
  }

  guard<T>(hook: TelemetryHook, fn: () => T): T | undefined {
    return this.session.guard(hook, fn);
  }

  /**
   * A message of `kind` came from gossip, with the bytes the gossip handler will be given. `at` is
   * when gossipsub delivered it, on the network thread; without it, now.
   */
  received(kind: ClObjectKind, topic: string, gossipId: string, data: Uint8Array, at?: ClockReading): void {
    this.guard("cl.received", () => {
      const received = at === undefined ? this.now() : this.session.pointOf(at);
      const message = {topic, gossip_id: gossipId};
      const key = `${kind}:${topic}:${gossipId}`;
      const slot = Math.max(this.latestReceiptSlot, this.opts.getCurrentSlot());
      this.latestReceiptSlot = slot;
      // Nondecreasing receiver slots keep the earliest expiry at the front of the map.
      for (const [id, entry] of this.receipts) {
        if (entry.expires > slot) break;
        this.receipts.delete(id);
      }
      const previous = this.receipts.get(key);
      let receipt: Receipt = {missing: "not_exposed"};
      if (previous && "id" in previous.receipt) {
        receipt = previous.receipt;
      } else if (!previous && this.receipts.size >= MAX_TRACKED) {
        this.incompleteUntil = slot + DEDUP_SLOTS;
        this.session.metrics?.observationLosses.inc({event: ClEvent.objectReceived, reason: "capacity"});
      } else {
        const suppressed = previous !== undefined || slot < this.incompleteUntil;
        if (previous) this.receipts.delete(key);
        if (!suppressed) receipt = this.newRef("cl-receipt");
        this.receipts.set(key, {expires: slot + DEDUP_SLOTS, receipt});
        if (suppressed) {
          this.session.metrics?.observationLosses.inc({event: ClEvent.objectReceived, reason: "withheld"});
        } else {
          this.emit(
            ClEvent.objectReceived,
            {receipt, object_kind: kind, message, source: "gossip", received},
            received
          );
        }
      }
      const attempt = new ClGossipAttempt(this, kind, message, receipt);
      attempt.begin(received);
      this.attempts.set(data, attempt);
    });
  }

  /** The attempt at the message of gossip with these bytes, if it is a block or an envelope and its receipt was seen */
  attempt(data: Uint8Array): ClGossipAttempt | undefined {
    return this.attempts.get(data);
  }

  /** The message of gossip with these bytes is taken up again after its hold: a fresh attempt on its first receipt */
  retry(data: Uint8Array): void {
    this.guard("cl.retry", () => {
      const previous = this.attempts.get(data);
      if (previous !== undefined) this.attempts.set(data, previous.again());
    });
  }

  /** Tracks an attempt until it closes, within the pending summaries the process shares */
  track(attempt: ClGossipAttempt, begun: TimePoint): boolean {
    if (this.open.size >= MAX_TRACKED || !this.session.takeSummarySlot()) {
      this.session.metrics?.observationLosses.inc({event: ClEvent.objectProcessed, reason: "capacity"});
      return false;
    }
    this.restartHorizon(attempt, begun);
    return true;
  }

  /** The two slots of an open attempt count from `at` on: its start, then its submission */
  restartHorizon(attempt: ClGossipAttempt, at: TimePoint): void {
    // Each horizon starts now, so reinsertion keeps the set ordered by deadline
    this.open.delete(attempt);
    attempt.horizonMonoNs = BigInt(at.mono_ns);
    this.open.add(attempt);
    this.scheduleExpiry();
  }

  untrack(attempt: ClGossipAttempt): void {
    if (this.open.delete(attempt)) this.session.releaseSummarySlot();
  }

  /** What this node imports of `object` from here on belongs to this delivery and attempt */
  own(object: object, owner: Owner): void {
    this.owners.set(object, owner);
  }

  relatedAttempt(signedBlock: SignedBeaconBlock<ForkAll>): RelatedRef {
    return this.owners.get(signedBlock)?.attempt ?? REF_NOT_EXPOSED;
  }

  /** `signedBlock` was left to sync by `attempt`: what the block processor later does with it retries that attempt */
  awaitRetry(signedBlock: object, attempt: ClGossipAttempt): void {
    this.deferred.set(signedBlock, attempt);
  }

  /**
   * The blocks of a job about to be pushed to the block processor that retry a deferred attempt:
   * their fresh attempts, which the hooks of that job are given. Jobs of the same block can overlap.
   */
  blockRetries(blocks: IBlockInput[]): Map<IBlockInput, ClGossipAttempt> {
    const retries = new Map<IBlockInput, ClGossipAttempt>();
    this.guard("cl.blockRetry", () => {
      for (const blockInput of blocks) {
        const block = blockInput.getBlock();
        const deferred = this.deferred.get(block);
        if (deferred === undefined) continue;
        const retry = deferred.again(getBlockObject(block.message, blockInput.blockRootHex));
        retry.onSubmitted();
        retries.set(blockInput, retry);
      }
    });
    return retries;
  }

  /** The gossip handler hands `blockInput`, which `attempt` processed, to the block processor */
  handOver(blockInput: IBlockInput, attempt: ClGossipAttempt): void {
    this.handOvers.set(blockInput, attempt.ref);
  }

  /**
   * By block of a job about to be pushed to the block processor, the CL attempt it is processed for:
   * its retry, or the gossip attempt that handed it over. A block without either has none.
   */
  jobAttempts(blocks: IBlockInput[], retries: ClJobRetries): Map<IBlockInput, RelatedRef> {
    const attempts = new Map<IBlockInput, RelatedRef>();
    this.guard("cl.handOver", () => {
      for (const blockInput of blocks) {
        const handedOver = this.handOvers.get(blockInput);
        this.handOvers.delete(blockInput);
        const attempt = retries.get(blockInput)?.ref ?? handedOver;
        if (attempt !== undefined) attempts.set(blockInput, attempt);
      }
    });
    return attempts;
  }

  /** The block processor begins the job of `blocks`, whose retries are `retries` */
  blocksValidating(blocks: IBlockInput[], retries?: ClJobRetries): void {
    this.guard("cl.blockRetry", () => {
      for (const blockInput of blocks) retries?.get(blockInput)?.onValidationStart();
    });
  }

  /** `blocks` of the job with `retries` passed their verification: the job imports them */
  blocksVerified(blocks: IBlockInput[], retries?: ClJobRetries): void {
    this.guard("cl.blockRetry", () => {
      for (const blockInput of blocks) {
        const retry = retries?.get(blockInput);
        if (retry === undefined) continue;
        const block = blockInput.getBlock();
        this.own(block, retry.owner);
        retry.onAccepted(block, () => getBlockObject(block.message, blockInput.blockRootHex));
      }
    });
  }

  /** The job of `blocks` is over: a retry of `retries` it did not settle was skipped, as a block known or finalized */
  blocksSettled(blocks: IBlockInput[], isImported: (blockRootHex: RootHex) => boolean, retries?: ClJobRetries): void {
    this.guard("cl.blockRetry", () => {
      for (const blockInput of blocks) {
        retries?.get(blockInput)?.settle("ignored", isImported(blockInput.blockRootHex) ? "duplicate" : "other");
      }
    });
  }

  /**
   * The API is about to publish and import `object`. `blockRoot` is that of a block, which the API
   * has computed. `locallyProduced` when this node built it for a proposer of its own: its later
   * results have no receipt to belong to, while one handed over by a caller came from a delivery
   * this node does not see.
   */
  noteSubmission(object: object, blockRoot: RootHex | null, locallyProduced: boolean): void {
    this.guard("cl.noteSubmission", () => {
      this.submissions.set(object, {blockRoot, locallyProduced});
      const ref = locallyProduced ? REF_NOT_APPLICABLE : REF_NOT_EXPOSED;
      this.owners.set(object, {receipt: ref, attempt: ref, message: MESSAGE_NOT_EXPOSED});
    });
  }

  blockPublication(signedBlock: SignedBeaconBlock<ForkAll>): PqPublishObserver {
    return this.session.publishObserver("cl.blockPublication", () => {
      if (!this.isMeasuredBlock(signedBlock.message.slot)) return undefined;
      const submission = this.submissions.get(signedBlock);
      return this.publication(
        "beacon_block",
        getBlockObject(signedBlock.message, submission?.blockRoot ?? null),
        signedBlock.message.slot,
        submission
      );
    });
  }

  envelopePublication(signedEnvelope: SignedExecutionPayloadEnvelope): PqPublishObserver {
    return this.session.publishObserver("cl.envelopePublication", () =>
      this.publication(
        "execution_payload_envelope",
        getEnvelopeObject(signedEnvelope.message),
        signedEnvelope.message.payload.slotNumber,
        this.submissions.get(signedEnvelope)
      )
    );
  }

  /** `signedBlock` is in fork choice */
  blockImported(signedBlock: SignedBeaconBlock<ForkAll>, blockRoot: RootHex): void {
    this.guard("cl.blockImported", () => {
      if (!this.isMeasuredBlock(signedBlock.message.slot)) return;
      this.stage(
        "beacon_block",
        getBlockObject(signedBlock.message, blockRoot),
        signedBlock,
        "import",
        "success",
        "none"
      );
    });
  }

  /**
   * The processing of `blocks` in one job, with `retries`, ended with `e`. Those not in fork choice
   * by `isImported` were not imported: the block `e` names by what it says, the others as an error
   * of their job.
   */
  blocksNotImported(
    blocks: IBlockInput[],
    e: unknown,
    isImported: (blockRootHex: RootHex) => boolean,
    retries?: ClJobRetries
  ): void {
    this.guard("cl.blocksNotImported", () => {
      const named = e instanceof BlockError ? e.signedBlock : null;
      for (const blockInput of blocks) {
        const block = blockInput.getBlock();
        if (!this.isMeasuredBlock(block.message.slot) || isImported(blockInput.blockRootHex)) continue;
        const retry = retries?.get(blockInput);
        retry?.settle(...getRetryDisposition(e, block === named));
        const [outcome, reason] = isAborted(e) || block === named ? getImportFailure(e) : ["error", "other"];
        this.stage(
          "beacon_block",
          getBlockObject(block.message, blockInput.blockRootHex),
          block,
          "import",
          outcome,
          reason,
          retry?.owner
        );
      }
    });
  }

  /**
   * The import of `signedEnvelope` threw `e`: a failure, unless its payload is in fork choice by
   * `isImported`, as when a step after the import threw
   */
  envelopeNotImported(
    signedEnvelope: SignedExecutionPayloadEnvelope,
    e: unknown,
    isImported: (blockRootHex: RootHex) => boolean
  ): void {
    this.guard("cl.envelopeNotImported", () => {
      if (isImported(toRootHex(signedEnvelope.message.beaconBlockRoot))) return;
      this.envelopeStage(signedEnvelope, "import", ...getImportFailure(e));
    });
  }

  /** The wait for the data of the payload of `signedEnvelope` ended with all of it there: another wait for it adds none */
  envelopeDataAvailable(signedEnvelope: SignedExecutionPayloadEnvelope): void {
    this.guard("cl.envelopeDataAvailability", () => {
      if (this.dataAvailable.has(signedEnvelope)) return;
      this.dataAvailable.add(signedEnvelope);
      this.envelopeStage(signedEnvelope, "data_availability", "success", "none");
    });
  }

  /** The data of the payload of `signedEnvelope` is all there without a wait: a decision once, later reads add none */
  envelopeDataPresent(signedEnvelope: SignedExecutionPayloadEnvelope): void {
    this.guard("cl.envelopeDataAvailability", () => {
      if (this.dataAvailable.has(signedEnvelope)) return;
      this.dataAvailable.add(signedEnvelope);
      this.envelopeStage(signedEnvelope, "data_availability", "success", "none");
    });
  }

  /** The wait for the data of the payload of `signedEnvelope` ended with `e`: its timeout, an abort or another error */
  envelopeDataUnavailable(signedEnvelope: SignedExecutionPayloadEnvelope, e: unknown): void {
    this.guard("cl.envelopeDataAvailability", () => {
      const [outcome, reason] =
        e instanceof TimeoutError
          ? ["error", "timeout"]
          : isAborted(e)
            ? ["cancelled", "cancelled"]
            : ["error", "other"];
      this.envelopeStage(signedEnvelope, "data_availability", outcome, reason);
    });
  }

  /**
   * Tells of the answer of the execution engine to `newPayload` for the payload of `signedEnvelope`
   * when it comes, whatever is awaited beside it. A call that rejects is not told of, nor any answer
   * of an engine that is no execution client.
   */
  envelopeExecution(
    signedEnvelope: SignedExecutionPayloadEnvelope,
    newPayload: Promise<{status: ExecutionPayloadStatus; callFailure?: NewPayloadCallFailure}>
  ): void {
    if (!this.hasExecutionClient) return;
    void newPayload.then(
      (response) => {
        this.guard("cl.envelopeExecution", () => {
          const disposition = getExecutionDisposition(response);
          if (disposition !== null) this.envelopeStage(signedEnvelope, "execution", ...disposition);
        });
      },
      () => {}
    );
  }

  /** The payload of `signedEnvelope` is in fork choice: a concurrent import that finds it there adds none */
  envelopeImported(signedEnvelope: SignedExecutionPayloadEnvelope): void {
    this.guard("cl.envelopeImported", () => {
      if (this.imported.has(signedEnvelope)) return;
      this.imported.add(signedEnvelope);
      this.envelopeStage(signedEnvelope, "import", "success", "none");
    });
  }

  /** The blocks of the split-envelope model the profile covers, those of slots from gloas on */
  private isMeasuredBlock(slot: Slot): boolean {
    return isForkPostGloas(this.config.getForkName(slot));
  }

  private envelopeStage(
    signedEnvelope: SignedExecutionPayloadEnvelope,
    stage: string,
    outcome: string,
    reason: string
  ): void {
    this.stage(
      "execution_payload_envelope",
      getEnvelopeObject(signedEnvelope.message),
      signedEnvelope,
      stage,
      outcome,
      reason
    );
  }

  private stage(
    kind: ClObjectKind,
    object: RecordData,
    signedObject: object,
    stage: string,
    outcome: string,
    reason: string,
    owner = this.owners.get(signedObject)
  ): void {
    const observed = this.now();
    this.emit(
      ClEvent.objectStage,
      {
        stage_id: this.newRef("cl-stage"),
        object_kind: kind,
        object,
        message: owner?.message ?? MESSAGE_NOT_EXPOSED,
        related_receipt: owner?.receipt ?? REF_NOT_EXPOSED,
        related_attempt: owner?.attempt ?? REF_NOT_EXPOSED,
        stage,
        observed,
        outcome,
        reason,
      },
      observed
    );
  }

  private publication(
    kind: ClObjectKind,
    object: RecordData,
    slot: number,
    submission: Submission | undefined
  ): PqPublishObserver | undefined {
    if (!this.session.takeSummarySlot()) {
      this.session.metrics?.observationLosses.inc({event: ClEvent.objectPublication, reason: "capacity"});
      return undefined;
    }
    const publication = this.newRef("cl-publication");
    const handoff = this.now();
    let invoked: Point = NOT_REACHED;
    let topic: string | null = null;
    let message: ClMessage = MESSAGE_NOT_EXPOSED;
    let isClosed = false;
    let expiry: NodeJS.Timeout | undefined;

    const close = (result: PublicationResult, cause: Closed["cause"], closed = this.now()): void => {
      if (isClosed) return;
      isClosed = true;
      clearTimeout(expiry);
      this.openPublications.delete(interrupt);
      this.session.releaseSummarySlot();
      this.emit(
        ClEvent.objectPublication,
        {
          publication,
          object_kind: kind,
          object,
          message,
          role: submission === undefined ? "unknown" : submission.locallyProduced ? "originator" : "api_submission",
          origin: submission?.locallyProduced
            ? {basis: "local_duty", reference: `proposal:${slot}`}
            : {basis: "unknown"},
          handoff,
          invoked,
          result,
          closed: {at: closed, cause},
        },
        closed
      );
    };
    const interrupt = (): void => {
      this.guard("cl.interrupt", () =>
        close({outcome: invoked === NOT_REACHED ? "unknown" : "pending"}, "interrupted")
      );
    };
    this.openPublications.add(interrupt);
    // A timer can run up to a millisecond early, so it closes only once two slots have passed on the monotonic clock
    const armExpiry = (delayNs: bigint): void => {
      expiry = setTimeout(
        () =>
          this.guard("cl.publicationExpiry", () => {
            const remainingNs = BigInt(handoff.mono_ns) + this.summaryTimeoutNs - BigInt(this.now().mono_ns);
            if (remainingNs > 0n) {
              armExpiry(remainingNs);
            } else {
              close({outcome: invoked === NOT_REACHED ? "unknown" : "pending"}, "expired");
            }
          }),
        Number((delayNs + 999_999n) / 1_000_000n)
      );
      expiry.unref();
    };
    armExpiry(this.summaryTimeoutNs);

    return {
      requested: (requestedTopic) => {
        // Read on the network thread, its point comes back with the result
        invoked = NOT_EXPOSED;
        topic = requestedTopic;
      },
      returned: (recipients, observation) => {
        const closed = this.now();
        if (observation !== undefined) {
          invoked = this.session.pointOf(observation.invoked);
          if (topic !== null && observation.msgId !== null) message = {topic, gossip_id: observation.msgId};
        }
        const at = observation === undefined ? NOT_EXPOSED : this.session.pointOf(observation.returned);
        const reason = recipients === 0 ? "accepted_zero_recipients" : "none";
        close({outcome: "accepted", stage: "network", at, reason}, "resolved", closed);
      },
      failed: (e, clocks) => {
        const closed = this.now();
        const message = e instanceof Error ? e.message : "";
        if (invoked === NOT_REACHED) {
          close({outcome: "failed", stage: "local", at: closed, reason: "encode_error"}, "resolved", closed);
          return;
        }
        // The hop to the network thread failed, which tells nothing of gossipsub's publish
        if (clocks === undefined) {
          close({outcome: "unknown"}, "interrupted", closed);
          return;
        }
        invoked = this.session.pointOf(clocks.invoked);
        const at = this.session.pointOf(clocks.returned);
        if (message.includes("Duplicate")) {
          close({outcome: "duplicate_suppressed", stage: "network", at, reason: "duplicate"}, "resolved", closed);
        } else {
          const reason = /NoPeers|InsufficientPeers/.test(message) ? "no_peers" : "other";
          close({outcome: "failed", stage: "network", at, reason}, "resolved", closed);
        }
      },
    };
  }

  /**
   * Wakes at the deadline of the oldest open attempt. One closed before it wakes the timer early,
   * which then waits for the next.
   */
  private scheduleExpiry(): void {
    const oldest = this.open.values().next().value;
    if (this.expiryTimer !== null || oldest === undefined) return;
    const remainingNs = oldest.horizonMonoNs + this.summaryTimeoutNs - BigInt(this.now().mono_ns);
    const delayMs = remainingNs > 0n ? Number((remainingNs + 999_999n) / 1_000_000n) : 0;
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      this.guard("cl.expireAttempts", () => this.expireAttempts());
      this.guard("cl.expireAttempts", () => this.scheduleExpiry());
    }, delayMs);
    this.expiryTimer.unref();
  }

  private expireAttempts(): void {
    const nowNs = BigInt(this.now().mono_ns);
    for (const attempt of this.open) {
      if (nowNs - attempt.horizonMonoNs < this.summaryTimeoutNs) break;
      attempt.expire();
    }
  }
}

/**
 * A block or an envelope from gossip, from when the network hands it over, a hold releases it or
 * sync processes it again, to what its gates or its validation make of it. Copies and retries
 * share the first receipt.
 */
export class ClGossipAttempt {
  /** What its expiry counts from: when it began, then its submission */
  horizonMonoNs = 0n;
  private attempt: Ref | null = null;
  private submitted: Point = NOT_REACHED;
  private admission: Admission = ADMISSION_NOT_REACHED;
  private decodeStarted: Point = NOT_REACHED;
  private decodeFinished: Point = NOT_REACHED;
  private validationStarted: Point = NOT_REACHED;
  private validationFinished: Point = NOT_REACHED;
  private object: RecordData = {missing: "not_decoded"};
  private closed = false;

  constructor(
    private readonly cl: ClTelemetry,
    private readonly kind: ClObjectKind,
    private readonly message: Message,
    private readonly receipt: Receipt
  ) {}

  /** Begins it at `begun`: its delivery, or its release from a hold. Untracked for want of room, it has no summary. */
  begin(begun: TimePoint): void {
    if (this.cl.track(this, begun)) {
      this.attempt = this.cl.newRef("cl-attempt");
    } else {
      this.closed = true;
    }
  }

  get ref(): RelatedRef {
    return this.attempt ?? REF_NOT_EXPOSED;
  }

  /** What it carries to the results of the object it processed */
  get owner(): Owner {
    return {receipt: this.receipt, attempt: this.ref, message: this.message};
  }

  /** A fresh attempt at the same delivery, begun now: of the object already decoded into `object`, if given */
  again(object?: RecordData): ClGossipAttempt {
    const attempt = new ClGossipAttempt(this.cl, this.kind, this.message, this.receipt);
    if (object !== undefined) {
      attempt.decodeStarted = NOT_APPLICABLE;
      attempt.decodeFinished = NOT_APPLICABLE;
      attempt.object = object;
    }
    attempt.begin(this.cl.now());
    return attempt;
  }

  /** It is about to be added to its queue */
  onSubmitted(): void {
    this.cl.guard("cl.attempt.onSubmitted", () => {
      if (this.closed || this.submitted !== NOT_REACHED) return;
      const submitted = this.cl.now();
      this.submitted = submitted;
      this.cl.restartHorizon(this, submitted);
    });
  }

  /** Its queue took it, or refused it as it was added: for want of room, or as it shuts down */
  onQueued(refusal: "queue_full" | "shutdown" | null): void {
    this.cl.guard("cl.attempt.onQueued", () => {
      if (this.closed || this.admission !== ADMISSION_NOT_REACHED || !("mono_ns" in this.submitted)) return;
      const at = this.cl.now();
      if (refusal === null) {
        this.admission = {outcome: "accepted", at};
      } else {
        this.admission = {outcome: "rejected", at, reason: refusal};
        this.close("not_reached", "none");
      }
    });
  }

  /** Taken from its queue and discarded before its handler ran */
  onDropped(): void {
    this.cl.guard("cl.attempt.onDropped", () => this.close("dropped", "other"));
  }

  /** Discarded from its queue as the processor stops, before its handler ran */
  onCancelled(): void {
    this.cl.guard("cl.attempt.onCancelled", () => this.close("cancelled", "cancelled"));
  }

  /** Now, as an acceptance rule is checked before the queue of its topic: the start of the validation it may end */
  startInlineCheck(): TimePoint | undefined {
    return this.cl.guard("cl.attempt.onIgnoredInline", () => this.cl.now());
  }

  /**
   * The acceptance rule checked before the queue from `started` on ignored it: its validation, on a path that no
   * queue dispatches
   */
  onIgnoredInline(started: TimePoint | undefined): void {
    this.cl.guard("cl.attempt.onIgnoredInline", () => {
      this.submitted = NOT_APPLICABLE;
      this.admission = ADMISSION_NOT_APPLICABLE;
      this.validationStarted = started ?? NOT_EXPOSED;
      this.validationFinished = this.cl.now();
      this.close("ignored", "other");
    });
  }

  /** A gate before the queue of its topic ended it, with what the gate made of it */
  onGated(outcome: "rejected" | "ignored" | "dropped", reason: "invalid" | "queue_full" | "other"): void {
    this.cl.guard("cl.attempt.onGated", () => this.close(outcome, reason));
  }

  /** Held before the queue of its topic until its block is known, which releases it as a fresh attempt */
  onHeld(): void {
    this.cl.guard("cl.attempt.onHeld", () => this.close("deferred", "other"));
  }

  /** Its work begins at `at`: a submission not seen is not known, one dispatched before its add returned was taken then */
  private noteWork(at: TimePoint): void {
    if (this.submitted === NOT_REACHED) this.submitted = NOT_EXPOSED;
    if (this.admission === ADMISSION_NOT_REACHED) {
      this.admission = "mono_ns" in this.submitted ? {outcome: "accepted", at} : ADMISSION_UNKNOWN;
    }
  }

  onDecodeStart(): void {
    this.cl.guard("cl.attempt.onDecodeStart", () => {
      const at = this.cl.now();
      this.noteWork(at);
      this.decodeStarted = at;
    });
  }

  onDecodeFailed(): void {
    this.cl.guard("cl.attempt.onDecodeFailed", () => this.failDecode());
  }

  /** It threw `e` before it was decoded: refused on its bytes, or not decodable */
  onNotDecoded(e: unknown): void {
    this.cl.guard("cl.attempt.onNotDecoded", () => {
      if (this.decodeStarted === NOT_REACHED) {
        this.refuse(e);
      } else {
        this.failDecode();
      }
    });
  }

  /** `getObject` gives what the message claims to be, of which nothing is verified yet */
  onDecoded(getObject: () => RecordData): void {
    this.cl.guard("cl.attempt.onDecoded", () => {
      this.decodeFinished = this.cl.now();
      this.object = getObject();
    });
  }

  onValidationStart(): void {
    this.cl.guard("cl.attempt.onValidationStart", () => {
      const at = this.cl.now();
      this.noteWork(at);
      this.validationStarted = at;
    });
  }

  /** Its validation passed. `signedObject` is what the chain imports of it, `getObject` gives its verified identity. */
  onAccepted(signedObject: object, getObject: () => RecordData): void {
    this.cl.guard("cl.attempt.onAccepted", () => {
      this.validationFinished = this.cl.now();
      this.object = getObject();
      // Also when its summary expired or never began: the later results still belong to its refs
      if (this.attempt !== null || "id" in this.receipt) this.cl.own(signedObject, this.owner);
      this.close("accepted", "none");
    });
  }

  /** It was refused with `e`: before its validation began, or by it. `signedBlock` is the block it may leave to sync. */
  onRefused(e: unknown, signedBlock?: object): void {
    this.cl.guard("cl.attempt.onRefused", () => {
      this.refuse(e);
      if (signedBlock !== undefined && e instanceof GossipActionError && isLeftToSync(e.type.code)) {
        this.cl.awaitRetry(signedBlock, this);
      }
    });
  }

  /** Its work ended in `outcome` for `reason` */
  settle(outcome: string, reason: string): void {
    if (this.closed) return;
    if (this.validationStarted !== NOT_REACHED) this.validationFinished = this.cl.now();
    this.close(outcome, reason);
  }

  /** Still open at its expiry: pending once its queue took it or its work began, unknown otherwise */
  expire(cause: "expired" | "interrupted" = "expired"): void {
    this.cl.guard("cl.attempt.expire", () => {
      const isPending =
        this.admission.outcome === "accepted" ||
        this.decodeStarted !== NOT_REACHED ||
        this.validationStarted !== NOT_REACHED;
      this.close(isPending ? "pending" : "unknown", "none", cause);
    });
  }

  /** A decode that fails ends a validation that began before it */
  private failDecode(): void {
    this.decodeFinished = this.cl.now();
    if (this.validationStarted !== NOT_REACHED) this.validationFinished = this.decodeFinished;
    this.close("decode_error", "decode_error");
  }

  private refuse(e: unknown): void {
    if (!(e instanceof GossipActionError)) {
      this.settle("error", "other");
    } else if (e.action === GossipAction.REJECT) {
      this.settle("rejected", "invalid");
    } else {
      this.settle(...getIgnoreDisposition(e.type.code));
    }
  }

  private close(outcome: string, reason: string, cause: Closed["cause"] = "resolved"): void {
    if (this.closed) return;
    this.closed = true;
    this.cl.untrack(this);
    if (this.attempt === null) return;
    const closed = this.cl.now();
    this.cl.emit(
      ClEvent.objectProcessed,
      {
        attempt: this.attempt,
        receipt: this.receipt,
        object_kind: this.kind,
        object: this.object,
        message: this.message,
        decode_started: this.decodeStarted,
        decode_finished: this.decodeFinished,
        validation_started: this.validationStarted,
        validation_finished: this.validationFinished,
        outcome,
        reason,
        submitted: this.submitted,
        admission: this.admission,
        closed: {at: closed, cause},
        // Import, data availability and execution are told by stage records of their own
        ...(this.kind === "beacon_block"
          ? {readiness_gaps: {data_availability: "not_applicable", execution: "not_applicable"}}
          : {}),
      },
      closed
    );
  }
}

/** Null for a status that is no answer of the engine */
function getExecutionDisposition({
  status,
  callFailure,
}: {
  status: ExecutionPayloadStatus;
  callFailure?: NewPayloadCallFailure;
}): [outcome: string, reason: string] | null {
  switch (status) {
    case ExecutionPayloadStatus.VALID:
      return ["valid", "none"];
    case ExecutionPayloadStatus.SYNCING:
      return ["syncing", "none"];
    case ExecutionPayloadStatus.ACCEPTED:
      return ["accepted", "none"];
    case ExecutionPayloadStatus.INVALID:
      return ["invalid", "invalid_object"];
    case ExecutionPayloadStatus.INVALID_BLOCK_HASH:
      return ["invalid", "invalid_block_hash"];
    case ExecutionPayloadStatus.ELERROR:
      return ["error", "rpc_error"];
    case ExecutionPayloadStatus.UNAVAILABLE:
      return callFailure === "timeout"
        ? ["error", "timeout"]
        : callFailure === "aborted"
          ? ["cancelled", "cancelled"]
          : callFailure === "queue_full"
            ? ["error", "other"]
            : ["error", "rpc_error"];
    default:
      return null;
  }
}

/** Work the shutdown ended: an abort, the queue of the work refusing it included */
export function isAborted(e: unknown): boolean {
  return isErrorAborted(e) || isQueueErrorAborted(e) || isBlockErrorAborted(e);
}

/** The codes of a block found invalid in its processing, by itself or by the payloads it builds on */
const INVALID_BLOCK_CODES = new Set<string>([
  BlockErrorCode.STATE_ROOT_MISMATCH,
  BlockErrorCode.INCORRECT_PROPOSER,
  BlockErrorCode.PROPOSAL_SIGNATURE_INVALID,
  BlockErrorCode.INVALID_SIGNATURE,
  BlockErrorCode.INVALID_STATE_ROOT,
  BlockErrorCode.NOT_LATER_THAN_PARENT,
  BlockErrorCode.NON_LINEAR_PARENT_ROOTS,
  BlockErrorCode.NON_LINEAR_SLOTS,
  BlockErrorCode.NON_LINEAR_PAYLOAD_ROOTS,
  BlockErrorCode.ENVELOPE_BLOCK_ROOT_MISMATCH,
  BlockErrorCode.PER_BLOCK_PROCESSING_ERROR,
  BlockErrorCode.KNOWN_BAD_BLOCK,
  BlockErrorCode.BLACKLISTED_BLOCK,
  BlockErrorCode.ATTESTER_SLASHINGS_DISABLED,
  BlockErrorCode.INCORRECT_TIMESTAMP,
  BlockErrorCode.TOO_MUCH_GAS_USED,
  BlockErrorCode.SAME_PARENT_HASH,
  BlockErrorCode.TRANSACTIONS_TOO_BIG,
  BlockErrorCode.EXECUTION_ENGINE_INVALID,
  BlockErrorCode.TOO_MANY_KZG_COMMITMENTS,
  BlockErrorCode.TOO_MANY_SIGNATURES,
  BlockErrorCode.WRONG_SIGNATURE_COUNT,
  BlockErrorCode.BID_PARENT_ROOT_MISMATCH,
  BlockErrorCode.PARENT_EXECUTION_INVALID,
]);

/** The gossip validation of a block hands it to sync for these */
function isLeftToSync(code: string): boolean {
  return code === BlockErrorCode.PARENT_BLOCK_UNKNOWN || code === BlockErrorCode.PARENT_PAYLOAD_UNKNOWN;
}

/** What a retry by sync came to, by the error of its job: `isNamed` when that error is of its block */
function getRetryDisposition(e: unknown, isNamed: boolean): [outcome: string, reason: string] {
  if (isAborted(e)) return ["cancelled", "cancelled"];
  if (!isNamed || !(e instanceof BlockError)) return ["error", "other"];
  switch (e.type.code) {
    case BlockErrorCode.PARENT_BLOCK_UNKNOWN:
    case BlockErrorCode.PARENT_PAYLOAD_UNKNOWN:
      return ["deferred", "unknown_parent"];
    case BlockErrorCode.PRESTATE_MISSING:
      return ["deferred", "other"];
    case BlockErrorCode.WOULD_REVERT_FINALIZED_SLOT:
    case BlockErrorCode.GENESIS_BLOCK:
      return ["ignored", "other"];
  }
  return INVALID_BLOCK_CODES.has(e.type.code) ? ["rejected", "invalid"] : ["error", "other"];
}

/** What a failed import of a block or an envelope came to */
function getImportFailure(e: unknown): [outcome: string, reason: string] {
  if (isAborted(e)) return ["cancelled", "cancelled"];
  if (e instanceof BlockError) {
    if (INVALID_BLOCK_CODES.has(e.type.code)) return ["error", "invalid_object"];
    if (e.type.code === BlockErrorCode.EXECUTION_ENGINE_ERROR) return ["error", "rpc_error"];
  } else if (e instanceof PayloadError) {
    switch (e.type.code) {
      case PayloadErrorCode.EXECUTION_ENGINE_INVALID:
      case PayloadErrorCode.BLOCK_EXECUTION_INVALID:
      case PayloadErrorCode.ENVELOPE_VERIFICATION_ERROR:
      case PayloadErrorCode.INVALID_SIGNATURE:
        return ["error", "invalid_object"];
      case PayloadErrorCode.EXECUTION_ENGINE_ERROR:
        return e.type.execStatus === ExecutionPayloadStatus.INVALID_BLOCK_HASH
          ? ["error", "invalid_object"]
          : ["error", "rpc_error"];
    }
  }
  return ["error", "other"];
}

/**
 * What an ignored message came to: sync takes up one whose parent is unknown, so that one is deferred. A repeat
 * proposal is a block of another root by the same proposer for the same slot, no copy.
 */
function getIgnoreDisposition(code: string): [outcome: string, reason: string] {
  switch (code) {
    case BlockErrorCode.ALREADY_KNOWN:
    case ExecutionPayloadEnvelopeErrorCode.ENVELOPE_ALREADY_KNOWN:
      return ["ignored", "duplicate"];
    case BlockErrorCode.PARENT_BLOCK_UNKNOWN:
    case BlockErrorCode.PARENT_PAYLOAD_UNKNOWN:
    case ExecutionPayloadEnvelopeErrorCode.PARENT_UNKNOWN:
      return ["deferred", "unknown_parent"];
    default:
      return ["ignored", "other"];
  }
}

function getCoverage(kind: ClObjectKind, hasExecutionClient: boolean): RecordData {
  const isBlock = kind === "beacon_block";
  return {
    object_kind: kind,
    hooks: {
      handoff: hook(
        "available",
        isBlock
          ? "Network.publishBeaconBlock on entry, on the main thread, before SSZ serialization. Its only caller is the publishBlock API. " +
              BLOCK_SCOPE
          : "Network.publishSignedExecutionPayloadEnvelope on entry, on the main thread, before SSZ serialization. Its only caller is the publishExecutionPayloadEnvelope API."
      ),
      network_result: hook(
        "available",
        "Eth2Gossipsub.publishObserved on the network thread: invoked is read immediately before gossipsub's " +
          "publish, which compresses and sends the message, and the result immediately after it returns or " +
          "throws, both clocks together; the record closes on the main thread when the result is back there. " +
          "The call returns the number of recipients. Zero can also mean gossipsub suppressed a duplicate, or " +
          "found no subscribed peer under --network.allowPublishToZeroPeers, which otherwise throws. " +
          "A call that throws is failed, no_peers when gossipsub says so, or duplicate_suppressed, duplicate, " +
          "when it refuses a duplicate. A failure of the hop to the network thread, as it closes, tells nothing " +
          "of the publish: unknown, interrupted, with the invocation not exposed, as is the invocation of a " +
          "publication still open at its expiry. A failure of serialization is a local encode_error with the " +
          "call not reached. The message of an accepted publication carries the gossip id gossipsub computed " +
          "for it in that publish; a publication that failed has none exposed."
      ),
      receipt: hook(
        "available",
        "Eth2Gossipsub.onGossipsubMessage, on the network thread, when gossipsub delivers the message after its " +
          "decompression and deduplication: both clocks are read together there, before the yield to the event " +
          "loop and the hop to the main thread. The record is made at NetworkProcessor.onPendingGossipsubMessage, " +
          "on the main thread, before any gate, queue or decoding, where every delivery begins an attempt. " +
          "Blocks and envelopes from req/resp, the API and sync are not instrumented." +
          (isBlock
            ? ` ${BLOCK_SCOPE} A block on a beacon_block topic of an earlier fork has no receipt or attempt.`
            : "")
      ),
      decode: hook(
        "available",
        isBlock
          ? "sszDeserialize in the beacon_block gossip handler, start and return, with its failure"
          : "sszDeserialize in the execution_payload gossip handler, start and return, with its failure. It runs " +
              "inside validation, after the check of the transaction count on the bytes."
      ),
      validation: hook(
        "available",
        (isBlock
          ? "validateBeaconBlock in the beacon_block gossip handler, call to settlement, after decoding: the gossip " +
            "checks and the proposer signature, with their waits for the slot of an early block, the parent state " +
            "and signature verification (inline XMSS at Izar, otherwise BLS). "
          : "From validateGossipExecutionPayloadEnvelopeSerialized, the transaction count against the gas limit " +
            "of the parent payload on the serialized bytes, through decoding to the settlement of " +
            "validateGossipExecutionPayloadEnvelope in the execution_payload gossip handler: the gossip checks and " +
            "the builder signature, including the state lookup and inline XMSS at Izar or BLS before it. ") +
          "Decoding and validation run in the handler, after the queue. An attempt begins at receipt. Before the " +
          "queue, NetworkProcessor.onPendingGossipsubMessage ends it as ignored, other, for a sender found fatal, " +
          "as rejected, invalid, when no slot can be read from the bytes, and as ignored, other, for a slot " +
          (isBlock
            ? "before the gossip range, or after it by the gossip [IGNORE] rule of a future slot, which " +
              "validateBeaconBlock checks again: validation then starts and finishes around that check of the " +
              "slot of the bytes, on a path no queue dispatches, submitted and admission not_applicable. A block " +
              "left to sync for an unknown parent closes as deferred, unknown_parent, its handoff to " +
              "BlockInputSync, which can still discard it or prune it with no retry, unobserved. Every job " +
              "BlockInputSync later gives the block processor for it is a fresh attempt on the same receipt: " +
              "submitted and admitted at BlockProcessor.processBlocksJob, no decode, validation from the start of " +
              "processBlocks to the end of its verification, closed with what the job made of it, and the owner " +
              "of its import. "
            : "out of the gossip range. An envelope whose block is not in fork choice is held: dropped, queue_full, " +
              "at a cap of the hold, dropped, other, for a slot already pruned, otherwise deferred, other. Its " +
              "release on the import of the block is a fresh attempt on the same receipt, while a held message " +
              "pruned 3 slots on or dropped has no further summary. ") +
          "submitted and admission are NetworkProcessor.pushPendingGossipsubMessageToQueue before and after the " +
          "add to the queue of the topic. That queue drops the newest message when full, the one just added, " +
          "which is rejected, queue_full, and never evicts one it took: one dropped on dequeue from a sender found " +
          "fatal since, or by dropAllJobs as gossip is unsubscribed, closes as dropped, other, and one the " +
          "shutdown discards as cancelled. One still open two slots after it began, or after its submission once " +
          "submitted, closes with its expiry: pending once its queue took it, unknown otherwise."
      ),
      import: hook(
        "available",
        isBlock
          ? "importBlock after forkChoice.onBlock returned, before the attestations of the block, the head and any " +
              "event: of every import, from gossip, the API and sync. A job of BlockProcessor, verification and " +
              "import, that ends without a block of it in fork choice is that block's failure at the return: for " +
              "the block its error names, invalid_object when that block is invalid, rpc_error for an execution " +
              "engine error, other otherwise, the other blocks of a range sync segment other. An abort, the queue " +
              "of BlockProcessor refusing the job on shutdown included, is cancelled, and a full queue other. " +
              BLOCK_SCOPE
          : "importExecutionPayload after forkChoice.onExecutionPayload returned, before the head and any event: of " +
              "every import, from gossip, the API and sync. An import that throws is a failure at its return: " +
              "invalid_object when the envelope is invalid, the engine finds it so or its block's payload chain " +
              "is invalid, rpc_error for an engine error, other otherwise, the wait for room in the write queue " +
              "included, cancelled when aborted, the queue of PayloadEnvelopeProcessor refusing it on shutdown " +
              "included. A throw once fork choice holds the payload, of a step after the import, is no failure " +
              "of it. An envelope has one success: a concurrent import, which returns as fork choice already " +
              "holds the payload, adds none. One of a range sync segment aborted before its import began has no record."
      ),
      payload_available: isBlock
        ? hook("not_applicable", "A block carries no payload data of its own from gloas on")
        : hook(
            "available",
            "verifyPayloadsDataAvailability as the wait for the sampled columns of an envelope settles, or at once " +
              "when they are all present: success, error, timeout at its timeout of one slot, cancelled when " +
              "aborted, error, other for another failure. Gossip, the API and unknown block sync run it in " +
              "PayloadEnvelopeProcessor.waitForDataAndImport once the envelope is present, before the execution " +
              "engine and the import, whichever of envelope and data came first. Range sync runs it in " +
              "verifyBlocksInEpoch for the envelopes of a segment, where a failure of the segment aborts the " +
              "other waits, and in processBlocks for the envelopes of blocks already known. Data found " +
              "available is one decision for an envelope: a later read of it, on a retry or for a block already " +
              "known, and a concurrent wait, of range sync and PayloadEnvelopeProcessor at once, add none. An envelope outside the data availability window, as in finalized " +
              "sync, bypasses the decision and has no record."
          ),
      execution_validation: isBlock
        ? hook("not_applicable", "The payload of a block is validated with its envelope from gloas on")
        : hasExecutionClient
          ? hook(
              "available",
              "importExecutionPayload when executionEngine.notifyNewPayload resolves, with the status as the engine " +
                "client returns it, before it is mapped for fork choice. An error response of the engine is error, " +
                "rpc_error, a call that reached its request timeout error, timeout, an aborted one cancelled, one " +
                "the full queue of the engine client refused, never sent, error, other, any other failure of the " +
                "call error, rpc_error. A call that rejects, on arguments it refuses before sending, has no " +
                "record. Retries inside the engine client are not told apart."
            )
          : hook(
              "not_applicable",
              "The execution engine is a mock or disabled, no execution client validates a payload: no execution result is recorded"
            ),
    },
    receipt_after_decompression: "yes",
    receipt_after_deduplication: "yes",
    receipt_after_validation_queue: "no",
    receive_sources: ["gossip"],
    publication_roles: ["originator", "api_submission", "unknown"],
  };
}

function hook(status: "available" | "not_exposed" | "not_applicable", description: string): RecordData {
  return {status, description};
}
