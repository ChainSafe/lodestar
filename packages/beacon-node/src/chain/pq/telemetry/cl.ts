import {BeaconConfig} from "@lodestar/config";
import {BUILDER_INDEX_SELF_BUILD} from "@lodestar/params";
import {RootHex, SignedBeaconBlock, gloas} from "@lodestar/types";
import {toHex, toRootHex} from "@lodestar/utils";
import {ExecutionPayloadStatus} from "../../../execution/engine/interface.js";
import {
  BlockErrorCode,
  ExecutionPayloadEnvelopeErrorCode,
  GossipAction,
  GossipActionError,
} from "../../errors/index.js";
import {INSTRUMENTATION_SCOPE, INSTRUMENTATION_VERSION} from "./exporter.js";
import {TelemetrySession} from "./session.js";
import {
  ClEvent,
  Message,
  Missing,
  NOT_APPLICABLE,
  NOT_EXPOSED,
  NOT_REACHED,
  Point,
  PqPublishObserver,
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
/** `BUILDER_INDEX_SELF_BUILD` as the uint64 it is on the wire */
const BUILDER_INDEX_SELF_BUILD_UINT64 = "18446744073709551615";

export type ClObjectKind = "beacon_block" | "execution_payload_envelope";
type ClMessage = Message | Missing<"not_exposed" | "not_applicable">;
type RelatedRef = Ref | Missing<"not_exposed" | "not_applicable">;

const MESSAGE_NOT_EXPOSED: ClMessage = {missing: "not_exposed"};
const REF_NOT_EXPOSED: RelatedRef = {missing: "not_exposed"};
const REF_NOT_APPLICABLE: RelatedRef = {missing: "not_applicable"};
const ROOT_NOT_EXPOSED = {missing: "not_exposed"};

/** The delivery and the attempt the later results of an object belong to */
type Owner = {receipt: RelatedRef; attempt: RelatedRef; message: ClMessage};

/** What the API was handed of an object before it publishes it */
type Submission = {blockRoot: RootHex | null; locallyProduced: boolean};

export type ClTelemetryOpts = {
  nodeId: string;
  clientCommit: string;
  genesisTime: number;
  slotDurationMs: number;
};

export function getBlockObject(block: SignedBeaconBlock["message"], blockRoot: RootHex | null): RecordData {
  return {
    kind: "beacon_block",
    slot: block.slot,
    beacon_block_root: blockRoot ?? ROOT_NOT_EXPOSED,
    proposer_index: block.proposerIndex,
  };
}

/** The root of the signed envelope is not one this node computes, so it is not given */
export function getEnvelopeObject(envelope: gloas.ExecutionPayloadEnvelope): RecordData {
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
  /** By the bytes of the message, which the network processor and the gossip handler both hold */
  private readonly attempts = new WeakMap<Uint8Array, ClGossipAttempt>();
  /** The attempts admitted and not closed, oldest first */
  private readonly open = new Set<ClGossipAttempt>();
  /** By the signed object the chain imports */
  private readonly owners = new WeakMap<object, Owner>();
  private readonly submissions = new WeakMap<object, Submission>();

  constructor(
    config: BeaconConfig,
    opts: ClTelemetryOpts,
    private readonly session: TelemetrySession
  ) {
    this.summaryTimeoutNs = BigInt(SUMMARY_TIMEOUT_SLOTS * opts.slotDurationMs) * 1_000_000n;
    session.registerEvents(Object.values(ClEvent));
    session.metrics?.observationLosses.inc({event: ClEvent.objectProcessed, reason: "capacity"}, 0);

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
        gossip_id_rule: "sha256(MESSAGE_DOMAIN_VALID_SNAPPY + uint64(len(topic)) + topic + uncompressed)[:20], 0x hex",
        deployment_ref: `deployment:${opts.nodeId}`,
        clock: {
          source_process_id: session.processId,
          // Date.now()
          wall_resolution_ns: "1000000",
          monotonic_resolution_ns: "1",
          monotonic_origin: "process.hrtime.bigint() when the telemetry of the process began",
        },
        coverage: [getCoverage("beacon_block"), getCoverage("execution_payload_envelope")],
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
    const expire = setInterval(() => this.guard("cl.expireAttempts", () => this.expireAttempts()), opts.slotDurationMs);
    expire.unref();
    session.onClose(() => {
      clearInterval(announce);
      clearInterval(expire);
    });
  }

  now(): TimePoint {
    return this.session.nowPaired();
  }

  newRef(kind: string): Ref {
    return this.session.newRef(kind);
  }

  emit(event: ClEvent, data: RecordData, at: TimePoint): TelemetryRecord {
    return this.session.emit(event, CONTEXT_ID, data, at);
  }

  guard<T>(hook: string, fn: () => T): T | undefined {
    return this.session.guard(hook, fn);
  }

  /** A message of `kind` came from gossip, with the bytes the gossip handler will be given */
  received(kind: ClObjectKind, topic: string, gossipId: string, data: Uint8Array): void {
    this.guard("cl.received", () => {
      this.attempts.set(data, new ClGossipAttempt(this, kind, {topic, gossip_id: gossipId}));
    });
  }

  /** The attempt at the message of gossip with these bytes, if it is a block or an envelope and its receipt was seen */
  attempt(data: Uint8Array): ClGossipAttempt | undefined {
    return this.attempts.get(data);
  }

  /** Tracks an attempt until it closes. False when as many are open as may be tracked. */
  track(attempt: ClGossipAttempt): boolean {
    if (this.open.size >= MAX_TRACKED) {
      this.session.metrics?.observationLosses.inc({event: ClEvent.objectProcessed, reason: "capacity"});
      return false;
    }
    this.open.add(attempt);
    return true;
  }

  untrack(attempt: ClGossipAttempt): void {
    this.open.delete(attempt);
  }

  /** What this node imports of `object` from here on belongs to this delivery and attempt */
  own(object: object, owner: Owner): void {
    this.owners.set(object, owner);
  }

  /**
   * The API is about to publish and import `object`. `blockRoot` is that of a block, which the API
   * has computed. `locallyProduced` when this node built it for a proposer of its own.
   */
  noteSubmission(object: object, blockRoot: RootHex | null, locallyProduced: boolean): void {
    this.guard("cl.noteSubmission", () => {
      this.submissions.set(object, {blockRoot, locallyProduced});
      this.owners.set(object, {receipt: REF_NOT_APPLICABLE, attempt: REF_NOT_APPLICABLE, message: MESSAGE_NOT_EXPOSED});
    });
  }

  blockPublication(signedBlock: SignedBeaconBlock): PqPublishObserver {
    return this.session.publishObserver("cl.blockPublication", () => {
      const submission = this.submissions.get(signedBlock);
      return this.publication(
        "beacon_block",
        getBlockObject(signedBlock.message, submission?.blockRoot ?? null),
        signedBlock.message.slot,
        submission
      );
    });
  }

  envelopePublication(signedEnvelope: gloas.SignedExecutionPayloadEnvelope): PqPublishObserver {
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
  blockImported(signedBlock: SignedBeaconBlock, blockRoot: RootHex): void {
    this.guard("cl.blockImported", () =>
      this.stage(
        "beacon_block",
        getBlockObject(signedBlock.message, blockRoot),
        signedBlock,
        "import",
        "success",
        "none"
      )
    );
  }

  /** The wait for the data of the payload of `signedEnvelope` ended: with all of it, or at its timeout */
  envelopeDataAvailability(signedEnvelope: gloas.SignedExecutionPayloadEnvelope, available: boolean): void {
    this.guard("cl.envelopeDataAvailability", () =>
      this.envelopeStage(
        signedEnvelope,
        "data_availability",
        available ? "success" : "error",
        available ? "none" : "timeout"
      )
    );
  }

  /**
   * Tells of the answer of the execution engine to `newPayload` for the payload of `signedEnvelope`
   * when it comes, whatever is awaited beside it. A call that rejects is not told of.
   */
  envelopeExecution(
    signedEnvelope: gloas.SignedExecutionPayloadEnvelope,
    newPayload: Promise<{status: ExecutionPayloadStatus}>
  ): void {
    void newPayload.then(
      ({status}) => {
        this.guard("cl.envelopeExecution", () => {
          const disposition = getExecutionDisposition(status);
          if (disposition !== null) this.envelopeStage(signedEnvelope, "execution", ...disposition);
        });
      },
      () => {}
    );
  }

  /** The payload of `signedEnvelope` is in fork choice */
  envelopeImported(signedEnvelope: gloas.SignedExecutionPayloadEnvelope): void {
    this.guard("cl.envelopeImported", () => this.envelopeStage(signedEnvelope, "import", "success", "none"));
  }

  private envelopeStage(
    signedEnvelope: gloas.SignedExecutionPayloadEnvelope,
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
    reason: string
  ): void {
    const observed = this.now();
    const owner = this.owners.get(signedObject);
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
  ): PqPublishObserver {
    const publication = this.newRef("cl-publication");
    const handoff = this.now();
    let invoked: Point = NOT_REACHED;
    let closed = false;

    const close = (returned: Point, outcome: string, reason: string): void => {
      if (closed) return;
      closed = true;
      clearTimeout(expiry);
      const terminal = this.now();
      this.emit(
        ClEvent.objectPublished,
        {
          publication,
          object_kind: kind,
          object,
          // The id of a message is gossipsub's to compute, on the network thread
          message: MESSAGE_NOT_EXPOSED,
          role: submission === undefined ? "unknown" : submission.locallyProduced ? "originator" : "api_submission",
          origin: submission?.locallyProduced
            ? {basis: "local_duty", reference: `proposal:${slot}`}
            : {basis: "unknown"},
          handoff,
          invoked,
          returned,
          terminal,
          outcome,
          reason,
        },
        terminal
      );
    };
    const expiry = setTimeout(
      () => this.guard("cl.publicationExpiry", () => close(NOT_EXPOSED, "not_observed", "timeout")),
      Number(this.summaryTimeoutNs / 1_000_000n)
    );
    expiry.unref();

    return {
      requested: () => {
        invoked = this.now();
      },
      returned: () => close(this.now(), "accepted", "none"),
      failed: (e) => {
        const message = e instanceof Error ? e.message : "";
        if (invoked === NOT_REACHED) {
          close(NOT_REACHED, "failed", "encode_error");
        } else if (message.includes("Duplicate")) {
          close(this.now(), "duplicate_suppressed", "duplicate");
        } else {
          close(this.now(), "failed", /NoPeers|InsufficientPeers/.test(message) ? "no_peers" : "other");
        }
      },
    };
  }

  private expireAttempts(): void {
    const nowNs = BigInt(this.now().mono_ns);
    for (const attempt of this.open) {
      if (nowNs - attempt.admittedMonoNs < this.summaryTimeoutNs) break;
      attempt.expire();
    }
  }
}

/**
 * A block or an envelope from gossip, from when the network hands it over to what its validation
 * makes of it. Its receipt is recorded as this is made. One never queued has no summary.
 */
export class ClGossipAttempt {
  admittedMonoNs = 0n;
  private readonly receipt: Ref;
  private attempt: Ref | null = null;
  private admitted: TimePoint | null = null;
  private decodeStarted: Point = NOT_REACHED;
  private decodeFinished: Point = NOT_REACHED;
  private validationStarted: Point = NOT_REACHED;
  private validationFinished: Point = NOT_REACHED;
  private object: RecordData = {missing: "not_decoded"};
  private closed = false;

  constructor(
    private readonly cl: ClTelemetry,
    private readonly kind: ClObjectKind,
    private readonly message: Message
  ) {
    this.receipt = cl.newRef("cl-receipt");
    const received = cl.now();
    cl.emit(
      ClEvent.objectReceived,
      {receipt: this.receipt, object_kind: kind, message, source: "gossip", received},
      received
    );
  }

  /** It went into the queue of its topic, or its handler began without one */
  onAdmitted(): void {
    this.cl.guard("cl.attempt.onAdmitted", () => this.admit());
  }

  private admit(): void {
    if (this.admitted !== null || this.closed) return;
    const admitted = this.cl.now();
    if (!this.cl.track(this)) {
      this.closed = true;
      return;
    }
    this.admitted = admitted;
    this.admittedMonoNs = BigInt(admitted.mono_ns);
    this.attempt = this.cl.newRef("cl-attempt");
  }

  onDecodeStart(): void {
    this.cl.guard("cl.attempt.onDecodeStart", () => {
      this.admit();
      this.decodeStarted = this.cl.now();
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
      this.validationStarted = this.cl.now();
    });
  }

  /** Its validation passed. `signedObject` is what the chain imports of it, `getObject` gives its verified identity. */
  onAccepted(signedObject: object, getObject: () => RecordData): void {
    this.cl.guard("cl.attempt.onAccepted", () => {
      this.validationFinished = this.cl.now();
      this.object = getObject();
      if (this.attempt !== null && !this.closed) {
        this.cl.own(signedObject, {receipt: this.receipt, attempt: this.attempt, message: this.message});
      }
      this.close("accepted", "none");
    });
  }

  /** It was refused with `e`: before its validation began, or by it */
  onRefused(e: unknown): void {
    this.cl.guard("cl.attempt.onRefused", () => this.refuse(e));
  }

  expire(): void {
    this.cl.guard("cl.attempt.expire", () => this.close("expired", "timeout"));
  }

  private failDecode(): void {
    this.decodeFinished = this.cl.now();
    this.close("decode_error", "decode_error");
  }

  private refuse(e: unknown): void {
    if (this.validationStarted !== NOT_REACHED) this.validationFinished = this.cl.now();
    if (!(e instanceof GossipActionError)) {
      this.close("error", "other");
    } else if (e.action === GossipAction.REJECT) {
      this.close("rejected", "invalid");
    } else {
      const [outcome, reason] = getIgnoreDisposition(e.type.code);
      this.close(outcome, reason);
    }
  }

  private close(outcome: string, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.cl.untrack(this);
    if (this.attempt === null || this.admitted === null) return;
    const terminal = this.cl.now();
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
        terminal,
        outcome,
        reason,
        // What comes after validation is told by a stage record of its own, not sampled here
        readiness:
          this.kind === "beacon_block"
            ? {
                imported: NOT_EXPOSED,
                payload_available: NOT_APPLICABLE,
                execution_validated: NOT_APPLICABLE,
                execution_status: "not_applicable",
              }
            : {
                imported: NOT_EXPOSED,
                payload_available: NOT_EXPOSED,
                execution_validated: NOT_EXPOSED,
                execution_status: "not_observed",
              },
        admitted: this.admitted,
      },
      terminal
    );
  }
}

/** Null for a status that is no answer of the engine */
function getExecutionDisposition(status: ExecutionPayloadStatus): [outcome: string, reason: string] | null {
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
    case ExecutionPayloadStatus.UNAVAILABLE:
      return ["error", "rpc_error"];
    default:
      return null;
  }
}

/** What an ignored message came to: sync takes up one whose block or parent is unknown, so that one is deferred */
function getIgnoreDisposition(code: string): [outcome: string, reason: string] {
  switch (code) {
    case BlockErrorCode.ALREADY_KNOWN:
    case BlockErrorCode.REPEAT_PROPOSAL:
    case ExecutionPayloadEnvelopeErrorCode.ENVELOPE_ALREADY_KNOWN:
      return ["ignored", "duplicate"];
    case BlockErrorCode.PARENT_BLOCK_UNKNOWN:
    case BlockErrorCode.PARENT_PAYLOAD_UNKNOWN:
    case ExecutionPayloadEnvelopeErrorCode.PARENT_UNKNOWN:
      return ["deferred", "unknown_parent"];
    case ExecutionPayloadEnvelopeErrorCode.BLOCK_ROOT_UNKNOWN:
      return ["deferred", "other"];
    default:
      return ["ignored", "other"];
  }
}

function getCoverage(kind: ClObjectKind): RecordData {
  const isBlock = kind === "beacon_block";
  return {
    object_kind: kind,
    hooks: {
      handoff: hook(
        "available",
        isBlock
          ? "Network.publishBeaconBlock on entry, on the main thread, before SSZ serialization. Its only caller is the publishBlock API."
          : "Network.publishSignedExecutionPayloadEnvelope on entry, on the main thread, before SSZ serialization. Its only caller is the publishExecutionPayloadEnvelope API."
      ),
      network_result: hook(
        "available",
        "Network.publishGossip around the call that hands the serialized message to the network worker thread: " +
          "invoked to returned holds the hop to the worker and back, snappy compression and gossipsub's publish. " +
          "A call that returns is reported accepted whatever its recipients: zero recipients are not told from a " +
          "duplicate gossipsub suppressed. A failure of serialization closes as encode_error with the call not " +
          "reached. The gossip id is computed on the worker and is not exposed on a publication."
      ),
      receipt: hook(
        "available",
        "NetworkProcessor.onPendingGossipsubMessage, on the main thread: when the network worker has handed the " +
          "message over, after gossipsub's decompression and deduplication, before any gate, queue or decoding. " +
          "Blocks and envelopes from req/resp, the API and sync are not instrumented."
      ),
      decode: hook(
        "available",
        isBlock
          ? "sszDeserialize in the beacon_block gossip handler, start and return, with its failure"
          : "sszDeserialize in the execution_payload gossip handler, start and return, with its failure. " +
              "validateGossipExecutionPayloadEnvelopeSerialized, a check of the bytes, runs before it and is in " +
              "neither decode nor validation: a message it refuses closes with both not reached."
      ),
      validation: hook(
        "available",
        (isBlock
          ? "validateBeaconBlock in the beacon_block gossip handler, call to settlement: the gossip checks and the " +
            "proposer signature. "
          : "validateGossipExecutionPayloadEnvelope in the execution_payload gossip handler, call to settlement: " +
            "the gossip checks and the builder signature. ") +
          "The first attempt of a message only: one left to sync for an unknown block or parent closes as deferred " +
          "and what sync later does with it is not measured. admitted is NetworkProcessor.pushPendingGossipsubMessageToQueue. " +
          "A message dropped by a gate before the queue has a receipt and no summary. One dropped from a full queue, " +
          "or still waiting two slots after admission, closes as expired."
      ),
      import: hook(
        "available",
        isBlock
          ? "importBlock after forkChoice.onBlock returned, before the attestations of the block, the head and any " +
              "event: of every import, from gossip, the API and sync. Success only: an import that fails has no record."
          : "importExecutionPayload after forkChoice.onExecutionPayload returned, before the head and any event: of " +
              "every import, from gossip, the API and sync. Success only: an import that fails has no record."
      ),
      payload_available: isBlock
        ? hook("not_applicable", "A block carries no payload data of its own from gloas on")
        : hook(
            "available",
            "PayloadEnvelopeProcessor.waitForDataAndImport when verifyPayloadsDataAvailability settles: all sampled " +
              "columns present, or its timeout of one slot. It runs once the envelope is present, before the " +
              "execution engine and the import, whichever of envelope and data came first. Range sync awaits " +
              "data in verifyBlocksInEpoch, which is not exposed."
          ),
      execution_validation: isBlock
        ? hook("not_applicable", "The payload of a block is validated with its envelope from gloas on")
        : hook(
            "available",
            "importExecutionPayload when executionEngine.notifyNewPayload resolves, with the status as the engine " +
              "client returns it, before it is mapped for fork choice. A call that rejects has no record. Retries " +
              "inside the engine client are not told apart."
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
