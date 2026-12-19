import {BeaconConfig} from "@lodestar/config";
import {Slot, gloas, phase0} from "@lodestar/types";
import {toHex, toRootHex} from "@lodestar/utils";
import {INSTRUMENTATION_SCOPE, INSTRUMENTATION_VERSION} from "./exporter.js";
import {TelemetrySession} from "./session.js";
import {
  ClEvent,
  Closed,
  NOT_REACHED,
  Point,
  PqPublishObserver,
  PublicationResult,
  RecordData,
  TelemetryRecord,
} from "./types.js";

const CONTEXT_ANNOUNCE_INTERVAL_MS = 10 * 60 * 1000;
/** A publication still open this many slots after its handoff is closed as it stands */
const SUMMARY_TIMEOUT_SLOTS = 2;
/** The contract fixes both per kind: the first-receipt window and the keys tracked at once */
const DEDUP_SLOTS = 4;
const MAX_TRACKED_PTC = 4096;
const MAX_TRACKED_ATTESTATION = 16384;
/** The epoch lengths the contract supports */
const MAX_SLOTS_PER_EPOCH = 64;
/** The reasons of the observation-loss counter, the contract's bounded vocabulary */
const LOSS_REASONS = ["capacity", "other"] as const;
type LossReason = (typeof LOSS_REASONS)[number];

export type VoteKind = "payload_attestation_message" | "single_attestation";

/** The effective vote slot sampling of a profile, as its context declares it */
export type VoteSamplingPolicy = {slotsPerEpoch: number; slotPositions: number[]};

export type VoteTelemetryOpts = {
  nodeId: string;
  clientCommit: string;
  genesisTime: number;
  slotDurationMs: number;
  /** The slot of the receiver's own clock, which bounds the receipt window */
  getCurrentSlot: () => Slot;
};

export type SingleAttestationValue = {
  committeeIndex: number;
  attesterIndex: number;
  data: phase0.AttestationData;
};

export type PayloadAttestationMessageValue = {
  validatorIndex: number;
  data: gloas.PayloadAttestationData;
};

/** The identity of a sampled vote: its decoded value and the root of the whole signed container */
export type DecodedVote =
  | {kind: "single_attestation"; value: SingleAttestationValue; signedVoteRoot: Uint8Array}
  | {kind: "payload_attestation_message"; value: PayloadAttestationMessageValue; signedVoteRoot: Uint8Array};

/** What the subscription recorder of the network thread observed, clocks read where it ran */
export type AttnetSubscriptionUpdate = {
  forkDigest: string;
  subscriptionSeq: number;
  operation: "snapshot" | "subscribe" | "unsubscribe";
  subnets: number[];
  wallNs: string;
  hrtimeNs: string;
};

/**
 * Parses a `--telemetry-ptc-slots` or `--telemetry-attestation-slots` value: zero-based slot
 * positions in the epoch, comma-separated decimal digits, no duplicates, each below
 * `slotsPerEpoch`. Returns them sorted.
 */
export function parseVoteSlotPositions(input: string, slotsPerEpoch: number): number[] {
  if (input === "") throw Error("Empty slot position list");
  const positions = new Set<number>();
  for (const item of input.split(",")) {
    if (!/^[0-9]+$/.test(item)) throw Error(`Invalid slot position '${item}': ASCII decimal digits only`);
    const position = parseInt(item, 10);
    if (position >= slotsPerEpoch) {
      throw Error(`Slot position ${position} is outside the epoch: 0 through ${slotsPerEpoch - 1}`);
    }
    if (positions.has(position)) throw Error(`Duplicate slot position ${position}`);
    positions.add(position);
  }
  return Array.from(positions).sort((a, b) => a - b);
}

/** Every position of the epoch, the policy of an enabled profile without its flag */
export function allVoteSlotPositions(slotsPerEpoch: number): number[] {
  return Array.from({length: slotsPerEpoch}, (_, position) => position);
}

/** The fork digest a gossip topic names, `0x` hex, or null if the topic is not of that form */
export function getForkDigestFromTopic(topic: string): string | null {
  const parts = topic.split("/");
  return parts.length >= 3 && /^[0-9a-f]{8}$/.test(parts[2]) ? `0x${parts[2]}` : null;
}

/**
 * The timing of individual signed votes of one kind: PTC votes under `cl-ptc`, single
 * attestations under `cl-attestation`. Publication and receipt of the existing `eth.cl` events,
 * on the vote slots the profile's sampling policy selects, plus the effective attestation subnet
 * subscription history for the attestation kind.
 *
 * https://github.com/ethDreamer/pq-measurement-spec/blob/16faded61af4ca9f8073154cb8d1a0fc7c1a4bff/spec/cl-ptc.md
 * https://github.com/ethDreamer/pq-measurement-spec/blob/16faded61af4ca9f8073154cb8d1a0fc7c1a4bff/spec/cl-attestation.md
 */
export class VoteTelemetry {
  private readonly context: TelemetryRecord;
  private readonly contextId: string;
  private readonly summaryTimeoutNs: bigint;
  private readonly slotPositions: Set<number>;
  private readonly maxTrackedReceipts: number;
  private readonly getCurrentSlot: () => Slot;
  /** Receipts counted by the slot of the receiver's clock they arrived in, the declared budget */
  private readonly receiptCounts = new Map<Slot, number>();
  private receiptCountTotal = 0;
  private latestReceiptSlot = 0;
  /** What closes each open publication at a shutdown */
  private readonly openPublications = new Set<() => void>();
  /** The last sequence seen of each subscription stream, to count records lost on the way here */
  private readonly subscriptionSeqs = new Map<string, number>();

  constructor(
    config: BeaconConfig,
    private readonly kind: VoteKind,
    private readonly sampling: VoteSamplingPolicy,
    opts: VoteTelemetryOpts,
    private readonly session: TelemetrySession
  ) {
    if (sampling.slotsPerEpoch < 1 || sampling.slotsPerEpoch > MAX_SLOTS_PER_EPOCH) {
      throw Error(`The telemetry contract supports epochs of 1 through ${MAX_SLOTS_PER_EPOCH} slots`);
    }
    const isAttestation = kind === "single_attestation";
    this.contextId = isAttestation ? "cl-attestation-context-1" : "cl-ptc-context-1";
    this.summaryTimeoutNs = BigInt(SUMMARY_TIMEOUT_SLOTS * opts.slotDurationMs) * 1_000_000n;
    this.slotPositions = new Set(sampling.slotPositions);
    this.maxTrackedReceipts = isAttestation ? MAX_TRACKED_ATTESTATION : MAX_TRACKED_PTC;
    this.getCurrentSlot = opts.getCurrentSlot;
    const events = isAttestation
      ? [ClEvent.context, ClEvent.objectPublication, ClEvent.objectReceived, ClEvent.attestationSubscription]
      : [ClEvent.context, ClEvent.objectPublication, ClEvent.objectReceived];
    session.registerEvents(events);
    for (const event of events) {
      for (const reason of LOSS_REASONS) session.metrics?.observationLosses.inc({event, reason}, 0);
    }

    const samplingPolicy: RecordData = {
      slots_per_epoch: sampling.slotsPerEpoch,
      slot_positions: sampling.slotPositions,
    };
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
          wall_resolution_ns: "1000000",
          monotonic_resolution_ns: "1",
          monotonic_origin: "process.hrtime.bigint() when the telemetry of the process began",
        },
        coverage: [getVoteCoverage(kind)],
        limits: {
          dedup_slots: DEDUP_SLOTS,
          max_tracked_receipts: this.maxTrackedReceipts,
          summary_timeout_slots: SUMMARY_TIMEOUT_SLOTS,
        },
        ...(isAttestation ? {attestation_sampling: samplingPolicy} : {ptc_sampling: samplingPolicy}),
        ...(isAttestation
          ? {
              attestation_subscriptions: {
                status: "available",
                description:
                  "The beacon_attestation subscribe and unsubscribe calls into gossipsub, of AttnetsService and " +
                  "of the core topics of a fork, on the network thread: each call that changed the effective set, " +
                  "and a snapshot of the fork digest's subscriptions read from the transport's own topic list when " +
                  "its stream begins and at the first subscription work of each epoch. Clocks are read on the " +
                  "network thread, which shares the process clocks. The sequence is assigned there, so a record " +
                  "lost on the way to the exporter leaves a gap, which is counted as an observation loss with " +
                  "reason other when seen. An epoch snapshot that corrects a drift from the tracked set " +
                  "skips one sequence number, so the correction is counted the same way.",
              },
            }
          : {}),
      },
      this.session.now()
    );

    const announce = setInterval(() => session.reannounce(this.context), CONTEXT_ANNOUNCE_INTERVAL_MS);
    announce.unref();
    session.onClose(() => {
      clearInterval(announce);
      for (const close of this.openPublications) close();
      this.openPublications.clear();
    });
  }

  /** Whether the profile measures votes of `slot`, by its position in the epoch */
  isSampled(slot: Slot): boolean {
    return this.slotPositions.has(slot % this.sampling.slotsPerEpoch);
  }

  /** A sampled delivery was observed and nothing could be made of it: an unreadable slot or route */
  countReceiptLoss(): void {
    this.session.metrics?.observationLosses.inc({event: ClEvent.objectReceived, reason: "other"});
  }

  /**
   * A vote of this kind came from gossip. `slot` is read from the serialized bytes before this is
   * called, so an unsampled vote costs nothing more; `decode` runs for a sampled vote only, after
   * the receipt is timed. `subnet` is the subnet of the topic the attestation came on.
   */
  voteReceived(topic: string, gossipId: string, slot: Slot, subnet: number | null, decode: () => DecodedVote): void {
    this.session.guard("votes.received", () => {
      if (!this.isSampled(slot)) return;
      const received = this.session.now();
      const forkDigest = getForkDigestFromTopic(topic);
      if (forkDigest === null) {
        this.countLoss(ClEvent.objectReceived, "other");
        return;
      }
      if (!this.takeReceiptBudget()) {
        this.countLoss(ClEvent.objectReceived, "capacity");
        return;
      }
      let vote: DecodedVote;
      try {
        vote = decode();
      } catch (_e) {
        this.countLoss(ClEvent.objectReceived, "other");
        return;
      }
      this.emit(
        ClEvent.objectReceived,
        {
          receipt: this.session.newRef("cl-vote-receipt"),
          object_kind: this.kind,
          message: {topic, gossip_id: gossipId},
          source: "gossip",
          received,
          object: getVoteObject(forkDigest, vote),
          ...(this.kind === "single_attestation" ? {attestation_subnet: subnet ?? {missing: "not_exposed"}} : {}),
        },
        received
      );
    });
  }

  /**
   * The API is about to publish a vote of this kind, handed to it by a validator client. The
   * observer rides into the network's publish, which stamps the invocation and the result;
   * nothing is observed of an unsampled vote. `decode` is read once, at the handoff. `subnet` is
   * the subnet an attestation is published on.
   */
  votePublication(
    slot: Slot,
    forkDigestHex: string,
    decode: () => DecodedVote,
    subnet?: number
  ): PqPublishObserver | undefined {
    if (!this.isSampled(slot)) return undefined;
    if (!this.session.takeSummarySlot()) {
      this.countLoss(ClEvent.objectPublication, "capacity");
      return undefined;
    }
    const hook = "votes.publication";
    const observer = this.session.guard(hook, () => this.publication(`0x${forkDigestHex}`, decode(), subnet ?? null));
    if (observer === undefined) {
      this.session.releaseSummarySlot();
      this.countLoss(ClEvent.objectPublication, "other");
      return undefined;
    }
    return {
      requested: (topic, data) => {
        this.session.guard(hook, () => observer.requested(topic, data));
      },
      returned: (recipients) => {
        this.session.guard(hook, () => observer.returned(recipients));
      },
      failed: (e) => {
        this.session.guard(hook, () => observer.failed(e));
      },
    };
  }

  /** An effective attestation subnet subscription change or snapshot, observed on the network thread */
  attnetSubscription = (update: AttnetSubscriptionUpdate): void => {
    this.session.guard("votes.attnetSubscription", () => {
      if (this.kind !== "single_attestation") return;
      const lastSeq = this.subscriptionSeqs.get(update.forkDigest);
      const expectedSeq = lastSeq === undefined ? 0 : lastSeq + 1;
      if (update.subscriptionSeq > expectedSeq) {
        this.countLoss(ClEvent.attestationSubscription, "other", update.subscriptionSeq - expectedSeq);
      }
      this.subscriptionSeqs.set(update.forkDigest, update.subscriptionSeq);
      const observed = this.session.pointAt(BigInt(update.wallNs), BigInt(update.hrtimeNs));
      this.emit(
        ClEvent.attestationSubscription,
        {
          fork_digest: update.forkDigest,
          subscription_seq: update.subscriptionSeq,
          operation: update.operation,
          subnets: update.subnets,
          observed,
        },
        observed
      );
    });
  };

  private countLoss(event: ClEvent, reason: LossReason, count = 1): void {
    this.session.metrics?.observationLosses.inc({event, reason}, count);
  }

  /**
   * Books a receipt against the declared budget. The window is counted on the receiver's own
   * clock, never on a slot a vote claims, so no claim can stop the pruning.
   */
  private takeReceiptBudget(): boolean {
    const receiverSlot = this.getCurrentSlot();
    if (receiverSlot > this.latestReceiptSlot) {
      this.latestReceiptSlot = receiverSlot;
      for (const [countedSlot, count] of this.receiptCounts) {
        if (countedSlot <= this.latestReceiptSlot - DEDUP_SLOTS) {
          this.receiptCounts.delete(countedSlot);
          this.receiptCountTotal -= count;
        }
      }
    }
    if (this.receiptCountTotal >= this.maxTrackedReceipts) return false;
    this.receiptCounts.set(receiverSlot, (this.receiptCounts.get(receiverSlot) ?? 0) + 1);
    this.receiptCountTotal++;
    return true;
  }

  private publication(forkDigest: string, vote: DecodedVote, subnet: number | null): PqPublishObserver {
    const publication = this.session.newRef("cl-vote-publication");
    const handoff = this.session.now();
    const object = getVoteObject(forkDigest, vote);
    let invoked: Point = NOT_REACHED;
    let isClosed = false;

    const close = (result: PublicationResult, cause: Closed["cause"]): void => {
      if (isClosed) return;
      isClosed = true;
      clearTimeout(expiry);
      this.openPublications.delete(interrupt);
      this.session.releaseSummarySlot();
      const closed = "at" in result ? result.at : this.session.now();
      this.emit(
        ClEvent.objectPublication,
        {
          publication,
          object_kind: this.kind,
          object,
          message: {missing: "not_exposed"},
          role: "api_submission",
          origin: {basis: "unknown"},
          handoff,
          invoked,
          result,
          closed: {at: closed, cause},
          ...(this.kind === "single_attestation" ? {attestation_subnet: subnet ?? {missing: "not_exposed"}} : {}),
        },
        closed
      );
    };
    const interrupt = (): void => {
      close({outcome: invoked === NOT_REACHED ? "unknown" : "pending"}, "interrupted");
    };
    this.openPublications.add(interrupt);
    const expiry = setTimeout(
      () =>
        this.session.guard("votes.publicationExpiry", () =>
          close({outcome: invoked === NOT_REACHED ? "unknown" : "pending"}, "expired")
        ),
      Number(this.summaryTimeoutNs / 1_000_000n)
    );
    expiry.unref();

    return {
      requested: () => {
        invoked = this.session.now();
      },
      returned: (recipients) =>
        close(
          {
            outcome: "accepted",
            stage: "network",
            at: this.session.now(),
            reason: recipients === 0 ? "accepted_zero_recipients" : "none",
          },
          "resolved"
        ),
      failed: (e) => {
        if (invoked === NOT_REACHED) {
          close({outcome: "failed", stage: "local", at: this.session.now(), reason: "encode_error"}, "resolved");
        } else {
          const message = e instanceof Error ? e.message : "";
          const reason = /NoPeers|InsufficientPeers/.test(message) ? "no_peers" : "other";
          close({outcome: "failed", stage: "network", at: this.session.now(), reason}, "resolved");
        }
      },
    };
  }

  private emit(event: ClEvent, data: RecordData, at: ReturnType<TelemetrySession["now"]>): TelemetryRecord {
    return this.session.emit(event, this.contextId, data, at);
  }
}

function getVoteObject(forkDigest: string, vote: DecodedVote): RecordData {
  if (vote.kind === "single_attestation") {
    const {value, signedVoteRoot} = vote;
    return {
      kind: "single_attestation",
      fork_digest: forkDigest,
      slot: value.data.slot,
      committee_index: String(value.committeeIndex),
      attester_index: String(value.attesterIndex),
      beacon_block_root: toRootHex(value.data.beaconBlockRoot),
      signed_vote_root: toRootHex(signedVoteRoot),
    };
  }
  const {value, signedVoteRoot} = vote;
  return {
    kind: "payload_attestation_message",
    fork_digest: forkDigest,
    slot: value.data.slot,
    validator_index: String(value.validatorIndex),
    beacon_block_root: toRootHex(value.data.beaconBlockRoot),
    payload_present: value.data.payloadPresent,
    blob_data_available: value.data.blobDataAvailable,
    signed_vote_root: toRootHex(signedVoteRoot),
  };
}

function getVoteCoverage(kind: VoteKind): RecordData {
  const isAttestation = kind === "single_attestation";
  return {
    object_kind: kind,
    hooks: {
      handoff: hook(
        "available",
        isAttestation
          ? "The submitPoolAttestationsV2 API handler, on the main thread, one vote at a time, after the gossip " +
              "checks of the vote and before Network.publishBeaconAttestation. The validator client submits over " +
              "HTTP; its signing time is not captured."
          : "The submitPoolPayloadAttestations API handler, on the main thread, one vote at a time, after the " +
              "gossip checks of the vote and before Network.publishPayloadAttestationMessage. The validator " +
              "client submits over HTTP; its signing time is not captured."
      ),
      network_result: hook(
        "available",
        "Network.publishGossip around the call that hands the serialized message to the network worker thread: " +
          "invoked is stamped after SSZ serialization, immediately before that call, and the result when it " +
          "settles, holding the hop to the worker and back, snappy compression and gossipsub's publish. The call " +
          "returns the number of recipients, accepted_zero_recipients when it is zero, which is also what a " +
          "duplicate gossipsub suppressed returns. A call that throws is failed, no_peers when gossipsub says so. " +
          "A failure of serialization is a local encode_error with the call not reached. The gossip id is " +
          "computed on the worker and is not exposed on a publication."
      ),
      receipt: hook(
        "available",
        "NetworkProcessor.onPendingGossipsubMessage, on the main thread: when the network worker has handed the " +
          "message over, after gossipsub's decompression and deduplication, before any gate, queue or decoding. " +
          "The slot is read from the serialized bytes to decide sampling; a sampled vote is then decoded and its " +
          "signed root computed synchronously at the hook, after the receipt is timed, bounded by the size of " +
          "one vote. A sampled vote whose slot, route or identity cannot be read is counted as an observation " +
          "loss with reason other, and one beyond the declared receipt budget with reason capacity. The budget " +
          "window is counted on the receiver's clock."
      ),
      decode: hook(
        "not_exposed",
        "The vote the gossip handler decodes for validation is not measured: this profile emits no processing " +
          "events. The telemetry decodes its own copy of a sampled vote after the receipt point."
      ),
      validation: hook(
        "not_exposed",
        isAttestation
          ? "Gossip validation runs in the beacon_attestation handler and is not measured: this profile emits no " +
              "processing events."
          : "Gossip validation runs in the payload_attestation_message handler and is not measured: this profile " +
              "emits no processing events."
      ),
      import: hook("not_applicable", "An individual vote is not imported on its own"),
      payload_available: hook("not_applicable", "A vote carries no payload data"),
      execution_validation: hook("not_applicable", "A vote is not validated by the execution engine"),
    },
    receipt_after_decompression: "yes",
    receipt_after_deduplication: "yes",
    receipt_after_validation_queue: "no",
    receive_sources: ["gossip"],
    publication_roles: ["api_submission"],
    receipt_identity: "gossip_id",
  };
}

function hook(status: "available" | "not_exposed" | "not_applicable", description: string): RecordData {
  return {status, description};
}
