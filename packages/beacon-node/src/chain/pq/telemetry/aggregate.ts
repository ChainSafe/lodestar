import {createHash} from "node:crypto";
import {izar, ssz} from "@lodestar/types";
import {toHex, toRootHex} from "@lodestar/utils";
import {AttestationErrorCode, GossipAction, GossipActionError} from "../../errors/index.js";
import {InsertOutcome} from "../../opPools/types.js";
import type {PqTelemetry} from "./telemetry.js";
import {
  ADMISSION_ACCEPTED,
  ADMISSION_NOT_APPLICABLE,
  ADMISSION_UNKNOWN,
  AggregateMessage,
  NOT_APPLICABLE,
  NOT_EXPOSED,
  NOT_REACHED,
  Point,
  PqEvent,
  Reason,
  RecordData,
  Ref,
  TimePoint,
} from "./types.js";

const MESSAGE_DOMAIN_VALID_SNAPPY = Buffer.from("01000000", "hex");
/** A record carries the aggregation bits of a committee of up to this many */
const MAX_AGGREGATION_BITS = 2048;

/**
 * The message id gossipsub gives a message that decompresses, from altair on.
 *
 * https://github.com/ethereum/consensus-specs/blob/v1.7.0-alpha.10/specs/altair/p2p-interface.md#topics-and-messages
 */
export function getGossipId(topic: string, data: Uint8Array): string {
  const topicBytes = Buffer.from(topic);
  const topicLength = Buffer.alloc(8);
  topicLength.writeBigUInt64LE(BigInt(topicBytes.length));
  const hash = createHash("sha256")
    .update(MESSAGE_DOMAIN_VALID_SNAPPY)
    .update(topicLength)
    .update(topicBytes)
    .update(data)
    .digest();
  return toHex(hash.subarray(0, 20));
}

/**
 * What an aggregate claims, and its sizes. `sszBytes` is the length of the signed aggregate as
 * gossip carries it (or null for waggle, which carries a header and proof chunks), `committee`
 * what is known of the committee it was read against.
 */
export function getAggregateMetadata(
  {aggregate, proof}: Pick<izar.AggregateAndProof, "aggregate" | "proof">,
  sszBytes: number | null,
  committee: RecordData
): RecordData {
  const {aggregationBits, committeeBits, data} = aggregate;
  const bitLength = aggregationBits.bitLen;
  return {
    metadata_status: "decoded",
    vote: {
      slot: data.slot,
      committee_index: committeeBits.getSingleTrueBit() ?? {missing: "invalid_committee_bits"},
      attestation_data_root: toRootHex(ssz.izar.Attestation.fields.data.hashTreeRoot(data)),
      signers: aggregationBits.getTrueBitIndexes().length,
      aggregation_bits:
        bitLength > MAX_AGGREGATION_BITS
          ? {bit_length: bitLength, missing: "limit_exceeded"}
          : {bit_length: bitLength, ssz: toHex(ssz.izar.Attestation.fields.aggregationBits.serialize(aggregationBits))},
      committee,
    },
    sizes: {
      ssz_bytes: sszBytes === null ? NOT_EXPOSED : sszBytes,
      compressed_payload_bytes: NOT_EXPOSED,
      proof_bytes: proof.length,
    },
  };
}

type WaggleReceipt = {
  tracking: Ref;
  reconstruction_ready: TimePoint;
  waggle_progress?: RecordData;
};

/**
 * An aggregate from the network, from when it is handed over to what validation and the pool make
 * of it. One dropped before its validation begins has a receipt and no summary.
 */
export class PqAggregateAttempt {
  private readonly attempt: Ref;
  private queued: Point = NOT_REACHED;
  private started: Point = NOT_REACHED;
  private finished: Point = NOT_REACHED;
  private decoded: {
    aggregateAndProof: Pick<izar.AggregateAndProof, "aggregate" | "proof">;
    sszBytes: number | null;
  } | null = null;
  private committee: RecordData = {missing: "not_exposed"};
  private proofVerifyNs: bigint | null = null;
  private ended = false;

  constructor(
    private readonly telemetry: PqTelemetry,
    private readonly message: AggregateMessage,
    waggleReceipt?: WaggleReceipt
  ) {
    this.attempt = telemetry.newRef("aggregate");
    const received = telemetry.now();
    telemetry.emit(PqEvent.aggregateReceived, {message, attempt: this.attempt, received, ...waggleReceipt}, received);
  }

  onQueued(): void {
    this.telemetry.guard("pq.aggregate.onQueued", () => {
      this.queued = this.telemetry.now();
    });
  }

  onMalformed(): void {
    this.telemetry.guard("pq.aggregate.onMalformed", () =>
      this.end("decode", "rejected", "decode_error", "not_applicable", null, NOT_REACHED, {
        metadata_status: "malformed",
      })
    );
  }

  /** `sszBytes` is the length of the gossip message decoded from, or null on waggle */
  onValidationStart(
    aggregateAndProof: izar.SignedAggregateAndProof | Pick<izar.AggregateAndProof, "aggregate" | "proof">,
    sszBytes: number | null
  ): void {
    this.telemetry.guard("pq.aggregate.onValidationStart", () => {
      const decoded = "message" in aggregateAndProof ? aggregateAndProof.message : aggregateAndProof;
      this.decoded = {aggregateAndProof: decoded, sszBytes};
      this.started = this.telemetry.now();
    });
  }

  /** Times `verify`, the check of its proof, and gives what `verify` gives */
  async timeProofVerify(verify: () => Promise<boolean>): Promise<boolean> {
    const started = process.hrtime.bigint();
    try {
      return await verify();
    } finally {
      this.proofVerifyNs = process.hrtime.bigint() - started;
    }
  }

  /** Its validation passed, against a committee of `committeeMembers` */
  onValidated(committeeMembers: number): void {
    this.telemetry.guard("pq.aggregate.onValidated", () => {
      this.finished = this.telemetry.now();
      this.committee = {members: committeeMembers, state_root: NOT_EXPOSED};
    });
  }

  /** Its validation threw `e` */
  onRefused(e: unknown): void {
    this.telemetry.guard("pq.aggregate.onRefused", () => {
      this.finished = this.telemetry.now();
      if (!(e instanceof GossipActionError)) {
        this.end("validation", "error", "other", "not_applicable", null, NOT_REACHED);
      } else if (e.action === GossipAction.REJECT) {
        this.end("validation", "rejected", "invalid", "not_applicable", null, NOT_REACHED);
      } else {
        this.end("validation", "ignored", ignoreReason(e.type.code), "not_applicable", null, NOT_REACHED);
      }
    });
  }

  /** What the pool a proposer packs from made of it */
  onPool(outcome: InsertOutcome): void {
    this.telemetry.guard("pq.aggregate.onPool", () => {
      switch (outcome) {
        case InsertOutcome.Aggregated:
        case InsertOutcome.NewData: {
          const usable = this.telemetry.now();
          if (this.decoded) this.telemetry.noteProof(this.decoded.aggregateAndProof.proof, this.message);
          this.end("validation", "accepted", "none", "inserted", null, usable);
          break;
        }
        case InsertOutcome.AlreadyKnown:
          this.end("validation", "accepted", "none", "already_available", "already_covered", NOT_APPLICABLE);
          break;
        default:
          this.end("validation", "accepted", "none", "not_inserted", "other", NOT_REACHED);
      }
    });
  }

  /** It passed validation and did not reach the pool */
  onPoolError(): void {
    this.telemetry.guard("pq.aggregate.onPoolError", () =>
      this.end("validation", "accepted", "none", "error", "pool_error", NOT_REACHED)
    );
  }

  private end(
    decisionStage: "decode" | "validation",
    outcome: "accepted" | "rejected" | "ignored" | "error",
    reason: Reason,
    poolOutcome: "inserted" | "already_available" | "not_inserted" | "not_applicable" | "error",
    poolReason: Reason | null,
    usable: Point,
    metadata: RecordData = {metadata_status: "not_decoded"}
  ): void {
    if (this.ended) return;
    this.ended = true;
    const closed = this.telemetry.now();
    // Only the queue hook can have failed to see a gossipsub submission; waggle runs inline with no queue
    const inline = this.message.transport === "waggle";
    const submitted = inline ? NOT_APPLICABLE : this.queued === NOT_REACHED ? NOT_EXPOSED : this.queued;
    const admission = inline
      ? ADMISSION_NOT_APPLICABLE
      : submitted === NOT_EXPOSED
        ? ADMISSION_UNKNOWN
        : ADMISSION_ACCEPTED;
    this.telemetry.emit(
      PqEvent.aggregateProcessed,
      {
        message: this.message,
        attempt: this.attempt,
        receipt_attempt: this.attempt,
        submitted,
        admission,
        started: this.started,
        finished: this.finished,
        usable,
        outcome,
        decision_stage: decisionStage,
        reason,
        pool_outcome: poolOutcome,
        ...(poolReason === null ? {} : {pool_reason: poolReason}),
        ...(this.proofVerifyNs === null
          ? {}
          : {proof_verify_ns: String(this.proofVerifyNs), proof_verify_scope: "caller"}),
        ...(this.decoded
          ? getAggregateMetadata(this.decoded.aggregateAndProof, this.decoded.sszBytes, this.committee)
          : metadata),
        closed: {at: closed, cause: "resolved"},
      },
      closed
    );
  }
}

function ignoreReason(code: string): Reason {
  switch (code) {
    case AttestationErrorCode.ATTESTERS_ALREADY_KNOWN:
      return "already_covered";
    case AttestationErrorCode.AGGREGATOR_ALREADY_KNOWN:
      return "duplicate";
    case AttestationErrorCode.UNKNOWN_OR_PREFINALIZED_BEACON_BLOCK_ROOT:
    case AttestationErrorCode.MISSING_STATE_TO_VERIFY_ATTESTATION:
      return "missing_state";
    default:
      return "other";
  }
}
