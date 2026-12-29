import {BeaconConfig} from "@lodestar/config";
import {ForkName, ForkPostElectra, isForkPostElectra} from "@lodestar/params";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {RootHex, SingleAttestation, Slot, sszTypesFor} from "@lodestar/types";
import {toHex, toRootHex} from "@lodestar/utils";
import {
  getAttesterIndexFromSingleAttestationSerialized,
  getBlockRootFromSingleAttestationSerialized,
  getCommitteeIndexFromSingleAttestationSerialized,
  getSlotFromSingleAttestationSerialized,
} from "../../../util/sszBytes.js";
import {INSTRUMENTATION_SCOPE, INSTRUMENTATION_VERSION, ObservationLossReason} from "./exporter.js";
import {VOTE_HOOKS} from "./guard.js";
import {TelemetrySession} from "./session.js";
import {
  ClEvent,
  ClockReading,
  Closed,
  GOSSIP_ID_RULE,
  Message,
  Missing,
  NOT_EXPOSED,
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
const MAX_TRACKED_ATTESTATION = 16384;
/** The epoch lengths the contract supports */
const MAX_SLOTS_PER_EPOCH = 64;
/** Gossip checks refuse a vote older than the previous epoch before they find it known */
const PUBLISHED_ROOT_EPOCHS = 2;
const MAX_PUBLISHED_ROOTS = 16384;
/** The reasons of the observation-loss counter every event of the profile can lose an observation for */
const LOSS_REASONS = ["capacity", "other"] as const;

export type VoteKind = "single_attestation";

/** The effective vote slot sampling of a profile, as its context declares it */
export type VoteSamplingPolicy = {slotsPerEpoch: number; slotPositions: number[]};

export type VoteTelemetryOpts = {
  /** The operator's reference to the mapping of this deployment */
  deploymentRef: string;
  clientCommit: string;
  genesisTime: number;
  slotDurationMs: number;
  /** The slot of the receiver's own clock, which bounds the receipt window */
  getCurrentSlot: () => Slot;
  /** The deployment's reference to the producer of every vote the API is handed, the origin of their publications */
  attestationProducer?: string;
};

/**
 * The identity of a sampled vote: its claims, the indices as uint64 decimal strings, and the root of
 * the whole signed container, null where it is not computed
 */
export type VoteIdentity = {
  kind: VoteKind;
  slot: Slot;
  committeeIndex: string;
  attesterIndex: string;
  beaconBlockRoot: RootHex;
  signedVoteRoot: RootHex | null;
};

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
 * Parses a `--telemetry-attestation-slots` value: zero-based slot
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

/**
 * The identity of a vote read from the fixed offsets of its serialized `SingleAttestation`, without
 * decoding or hashing it. Null unless `data` has the size of one and its indices fit in 32 bits.
 */
export function getVoteFromSingleAttestationSerialized(fork: ForkName, data: Uint8Array): VoteIdentity | null {
  const slot = getSlotFromSingleAttestationSerialized(fork, data);
  const committeeIndex = getCommitteeIndexFromSingleAttestationSerialized(fork, data);
  const attesterIndex = getAttesterIndexFromSingleAttestationSerialized(fork, data);
  const beaconBlockRoot = getBlockRootFromSingleAttestationSerialized(fork, data);
  if (slot === null || committeeIndex === null || attesterIndex === null || beaconBlockRoot === null) return null;
  return {
    kind: "single_attestation",
    slot,
    committeeIndex: String(committeeIndex),
    attesterIndex: String(attesterIndex),
    beaconBlockRoot,
    signedVoteRoot: null,
  };
}

/** The identity of a vote the API was handed, with the root of the whole signed container */
function getVoteFromSingleAttestation(
  fork: ForkPostElectra,
  attestation: SingleAttestation<ForkPostElectra>
): VoteIdentity {
  return {
    kind: "single_attestation",
    slot: attestation.data.slot,
    committeeIndex: String(attestation.committeeIndex),
    attesterIndex: String(attestation.attesterIndex),
    beaconBlockRoot: toRootHex(attestation.data.beaconBlockRoot),
    signedVoteRoot: toRootHex(sszTypesFor(fork).SingleAttestation.hashTreeRoot(attestation)),
  };
}

/** The fork digest a gossip topic names, `0x` hex, or null if the topic is not of that form */
export function getForkDigestFromTopic(topic: string): string | null {
  const parts = topic.split("/");
  return parts.length >= 3 && /^[0-9a-f]{8}$/.test(parts[2]) ? `0x${parts[2]}` : null;
}

/**
 * Publication and receipt of sampled single attestations, plus the effective attestation subnet history.
 *
 * https://github.com/ethDreamer/pq-measurement-spec/blob/fbd01887e8869c4a4c8415082b25b15324648a5e/spec/cl-attestation.md
 */
export class VoteTelemetry {
  private readonly context: TelemetryRecord;
  private readonly contextId = "cl-attestation-context-1";
  private readonly summaryTimeoutNs: bigint;
  private readonly slotPositions: Set<number>;
  private readonly getCurrentSlot: () => Slot;
  private readonly attribution: {role: "originator" | "api_submission"; origin: RecordData};
  private readonly receipts = new Map<string, {expires: Slot; suppressed: boolean}>();
  private incompleteUntil = 0;
  private latestReceiptSlot = 0;
  /** What closes each open publication at a shutdown */
  private readonly openPublications = new Set<() => void>();
  /** The last sequence seen of each subscription stream, to count records lost on the way here */
  private readonly subscriptionSeqs = new Map<string, number>();
  /** By signed root, the slot of each vote handed off for publication, oldest first */
  private readonly publishedRoots = new Map<RootHex, Slot>();

  constructor(
    private readonly config: BeaconConfig,
    private readonly kind: VoteKind,
    private readonly sampling: VoteSamplingPolicy,
    opts: VoteTelemetryOpts,
    private readonly session: TelemetrySession
  ) {
    if (sampling.slotsPerEpoch < 1 || sampling.slotsPerEpoch > MAX_SLOTS_PER_EPOCH) {
      throw Error(`The telemetry contract supports epochs of 1 through ${MAX_SLOTS_PER_EPOCH} slots`);
    }
    this.summaryTimeoutNs = BigInt(SUMMARY_TIMEOUT_SLOTS * opts.slotDurationMs) * 1_000_000n;
    this.slotPositions = new Set(sampling.slotPositions);
    this.getCurrentSlot = opts.getCurrentSlot;
    this.attribution =
      opts.attestationProducer === undefined
        ? {role: "api_submission", origin: {basis: "unknown"}}
        : {role: "originator", origin: {basis: "configured_producer", reference: opts.attestationProducer}};
    const events = [
      ClEvent.context,
      ClEvent.objectPublication,
      ClEvent.objectReceived,
      ClEvent.attestationSubscription,
    ];
    session.registerEvents(events);
    session.registerHooks(VOTE_HOOKS);
    for (const event of events) {
      for (const reason of LOSS_REASONS) this.countLoss(event, reason, 0);
    }
    this.countLoss(ClEvent.objectReceived, "withheld", 0);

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
        gossip_id_rule: GOSSIP_ID_RULE,
        deployment_ref: opts.deploymentRef,
        clock: {
          source_process_id: session.processId,
          wall_resolution_ns: "1000000",
          monotonic_resolution_ns: "1",
          monotonic_origin: "process.hrtime.bigint() when the telemetry of the process began",
        },
        coverage: [getVoteCoverage(kind, opts.attestationProducer)],
        limits: {
          dedup_slots: DEDUP_SLOTS,
          max_tracked_receipts: MAX_TRACKED_ATTESTATION,
          summary_timeout_slots: SUMMARY_TIMEOUT_SLOTS,
        },
        attestation_sampling: samplingPolicy,
        attestation_subscriptions: {
          status: "available",
          description:
            "The beacon_attestation subscribe and unsubscribe calls into gossipsub, of AttnetsService and " +
            "of the core topics of a fork, on the network thread: each call that changed the effective set, " +
            "and a snapshot of the fork digest's subscriptions read from the transport's own topic list when " +
            "its stream begins and at the epoch event of AttnetsService. Every fork digest active when " +
            "AttnetsService starts or at an epoch begins its stream there with a snapshot, empty when nothing " +
            "is subscribed, any other at its first subscribe. A stream no longer tracked once its fork digest " +
            "is inactive with nothing subscribed resumes with a snapshot that continues its sequence. Clocks are read on the " +
            "network thread, which shares the process clocks. The sequence is assigned there, so a record " +
            "lost on the way to the exporter leaves a gap, which is counted as an observation loss with " +
            "reason other when seen. An epoch snapshot that corrects a drift from the tracked set " +
            "skips one sequence number, so the correction is counted the same way.",
        },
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
    this.countLoss(ClEvent.objectReceived, "other");
  }

  /**
   * A vote of this kind came from gossip. `slot` is read from the serialized bytes before this is
   * called, so an unsampled vote costs nothing more; `read` runs for a sampled vote only, after the
   * receipt is timed, and gives null for an identity it cannot read. `subnet` is the subnet of the
   * topic the attestation came on. `at` is when gossipsub delivered it, on the network thread;
   * without it, now.
   */
  voteReceived(
    topic: string,
    gossipId: string,
    slot: Slot,
    subnet: number | null,
    read: () => VoteIdentity | null,
    at?: ClockReading
  ): void {
    this.session.guard("votes.received", () => {
      if (!this.isSampled(slot)) return;
      const received = at === undefined ? this.session.now() : this.session.pointOf(at);
      const forkDigest = getForkDigestFromTopic(topic);
      if (forkDigest === null) {
        this.countLoss(ClEvent.objectReceived, "other");
        return;
      }
      if (!this.takeReceiptBudget(`${topic}:${gossipId}:${subnet}`)) return;
      const vote = read();
      if (vote === null) {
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
          attestation_subnet: subnet ?? {missing: "not_exposed"},
        },
        received
      );
    });
  }

  attestationPublication(attestation: SingleAttestation, subnet: number): PqPublishObserver | undefined {
    return this.session.guard("votes.publication", () => {
      const slot = attestation.data.slot;
      const boundary = this.config.getForkBoundaryAtEpoch(computeEpochAtSlot(slot));
      const {fork} = boundary;
      if (!isForkPostElectra(fork)) return undefined;
      return this.votePublication(
        slot,
        this.config.forkBoundary2ForkDigestHex(boundary),
        () => getVoteFromSingleAttestation(fork, attestation as SingleAttestation<ForkPostElectra>),
        subnet
      );
    });
  }

  /**
   * The gossip checks of the API found the vote it was handed already known, a vote of its validator
   * for the same target epoch seen before. Only a copy of a vote handed off for publication before is
   * a duplicate whose publication is suppressed on this node, before the call; any other has no record.
   */
  attestationKnown(attestation: SingleAttestation): void {
    this.session.guard("votes.known", () => {
      const slot = attestation.data.slot;
      if (!this.isSampled(slot)) return;
      const handoff = this.session.now();
      const fork = this.config.getForkName(slot);
      if (!isForkPostElectra(fork)) return;
      const vote = getVoteFromSingleAttestation(fork, attestation as SingleAttestation<ForkPostElectra>);
      if (vote.signedVoteRoot === null || !this.publishedRoots.has(vote.signedVoteRoot)) return;
      // Refused before it was encoded for a topic
      const object = getVoteObject(NOT_EXPOSED, vote);
      const at = this.session.now();
      this.emit(
        ClEvent.objectPublication,
        {
          publication: this.session.newRef("cl-vote-publication"),
          object_kind: this.kind,
          object,
          message: {missing: "not_exposed"},
          ...this.attribution,
          handoff,
          invoked: NOT_REACHED,
          result: {outcome: "duplicate_suppressed", stage: "local", at, reason: "duplicate"},
          closed: {at, cause: "resolved"},
          attestation_subnet: {missing: "not_exposed"},
        },
        at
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
    decode: () => VoteIdentity,
    subnet?: number
  ): PqPublishObserver | undefined {
    const hook = "votes.publication";
    return this.session.guard(hook, () => {
      if (!this.isSampled(slot)) return undefined;
      if (!this.session.takeSummarySlot()) {
        this.countLoss(ClEvent.objectPublication, "capacity");
        return undefined;
      }
      const observer = this.session.guard(hook, () => this.publication(`0x${forkDigestHex}`, decode, subnet ?? null));
      if (observer === undefined) {
        this.session.releaseSummarySlot();
        this.countLoss(ClEvent.objectPublication, "other");
        return undefined;
      }
      return this.session.publishObserver(hook, () => observer);
    });
  }

  /** An effective attestation subnet subscription change or snapshot, observed on the network thread */
  attnetSubscription = (update: AttnetSubscriptionUpdate): void => {
    this.session.guard("votes.attnetSubscription", () => {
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

  private countLoss(event: ClEvent, reason: ObservationLossReason, count = 1): void {
    this.session.guard("votes.countLoss", () => this.session.metrics?.observationLosses.inc({event, reason}, count));
  }

  /** Expiry is in insertion order. After capacity loss we cannot prove a new key is a first delivery. */
  private takeReceiptBudget(key: string): boolean {
    const slot = Math.max(this.latestReceiptSlot, this.getCurrentSlot());
    this.latestReceiptSlot = slot;
    for (const [id, entry] of this.receipts) {
      if (entry.expires > slot) break;
      this.receipts.delete(id);
    }
    const previous = this.receipts.get(key);
    if (previous && !previous.suppressed) return false;
    const expires = slot + DEDUP_SLOTS;
    if (!previous && this.receipts.size >= MAX_TRACKED_ATTESTATION) {
      this.incompleteUntil = expires;
      this.countLoss(ClEvent.objectReceived, "capacity");
      return false;
    }
    const suppressed = previous !== undefined || slot < this.incompleteUntil;
    if (previous) this.receipts.delete(key);
    this.receipts.set(key, {expires, suppressed});
    if (suppressed) this.countLoss(ClEvent.objectReceived, "withheld");
    return !suppressed;
  }

  private publication(forkDigest: string, decode: () => VoteIdentity, subnet: number | null): PqPublishObserver {
    const publication = this.session.newRef("cl-vote-publication");
    const handoff = this.session.now();
    const vote = decode();
    this.notePublishedRoot(vote);
    const object = getVoteObject(forkDigest, vote);
    let invoked: Point = NOT_REACHED;
    let topic: string | null = null;
    let message: Message | Missing<"not_exposed"> = {missing: "not_exposed"};
    let isClosed = false;
    let expiry: NodeJS.Timeout | undefined;

    const close = (result: PublicationResult, cause: Closed["cause"], closed = this.session.now()): void => {
      if (isClosed) return;
      isClosed = true;
      clearTimeout(expiry);
      this.openPublications.delete(interrupt);
      this.session.releaseSummarySlot();
      this.emit(
        ClEvent.objectPublication,
        {
          publication,
          object_kind: this.kind,
          object,
          message,
          ...this.attribution,
          handoff,
          invoked,
          result,
          closed: {at: closed, cause},
          attestation_subnet: subnet ?? {missing: "not_exposed"},
        },
        closed
      );
    };
    const interrupt = (): void => {
      close({outcome: invoked === NOT_REACHED ? "unknown" : "pending"}, "interrupted");
    };
    // A timer can run up to a millisecond early, so it closes only once two slots have passed on the monotonic clock
    const armExpiry = (delayNs: bigint): void => {
      expiry = setTimeout(
        () =>
          this.session.guard("votes.publicationExpiry", () => {
            const remainingNs = BigInt(handoff.mono_ns) + this.summaryTimeoutNs - BigInt(this.session.now().mono_ns);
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
    this.openPublications.add(interrupt);

    return {
      requested: (requestedTopic) => {
        // Read on the network thread, its point comes back with the result
        invoked = NOT_EXPOSED;
        topic = requestedTopic;
      },
      returned: (recipients, observation) => {
        const closed = this.session.now();
        if (observation !== undefined) {
          invoked = this.session.pointOf(observation.invoked);
          if (topic !== null && observation.msgId !== null) message = {topic, gossip_id: observation.msgId};
        }
        const at = observation === undefined ? NOT_EXPOSED : this.session.pointOf(observation.returned);
        const reason = recipients === 0 ? "accepted_zero_recipients" : "none";
        close({outcome: "accepted", stage: "network", at, reason}, "resolved", closed);
      },
      failed: (e, clocks) => {
        const closed = this.session.now();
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
        const message = e instanceof Error ? e.message : "";
        const reason = /NoPeers|InsufficientPeers/.test(message) ? "no_peers" : "other";
        close({outcome: "failed", stage: "network", at, reason}, "resolved", closed);
      },
    };
  }

  private notePublishedRoot({slot, signedVoteRoot}: VoteIdentity): void {
    if (signedVoteRoot === null) return;
    const oldestSlot = this.getCurrentSlot() - PUBLISHED_ROOT_EPOCHS * this.sampling.slotsPerEpoch;
    for (const [root, rootSlot] of this.publishedRoots) {
      if (rootSlot >= oldestSlot && this.publishedRoots.size < MAX_PUBLISHED_ROOTS) break;
      this.publishedRoots.delete(root);
    }
    this.publishedRoots.delete(signedVoteRoot);
    this.publishedRoots.set(signedVoteRoot, slot);
  }

  private emit(event: ClEvent, data: RecordData, at: ReturnType<TelemetrySession["now"]>): TelemetryRecord {
    return this.session.emit(event, this.contextId, data, at);
  }
}

function getVoteObject(forkDigest: string | Missing<"not_exposed">, vote: VoteIdentity): RecordData {
  return {
    kind: vote.kind,
    fork_digest: forkDigest,
    slot: vote.slot,
    committee_index: vote.committeeIndex,
    attester_index: vote.attesterIndex,
    beacon_block_root: vote.beaconBlockRoot,
    signed_vote_root: vote.signedVoteRoot ?? {missing: "not_exposed"},
  };
}

function getVoteCoverage(kind: VoteKind, attestationProducer: string | undefined): RecordData {
  return {
    object_kind: kind,
    hooks: {
      handoff: hook(
        "available",
        "The submitPoolAttestationsV2 API handler, on the main thread, one vote at a time, after the gossip " +
          "checks of the vote and before Network.publishBeaconAttestation. The signed root of the vote is " +
          "computed there, after the handoff is timed. The validator client submits over HTTP and its signing " +
          "time is not captured. A vote the gossip checks find already known, of a validator with a vote for " +
          "the same target epoch seen before, is handed off there. When its signed root is among those of the " +
          `votes handed off for publication in the last two epochs, at most ${MAX_PUBLISHED_ROOTS} kept, the ` +
          "earliest handed off evicted first, it is closed at once as a local duplicate_suppressed, duplicate, " +
          "with the call not reached and its fork digest and route not exposed. Any other, a different vote of the validator or one first seen on gossip, has no record. " +
          (attestationProducer === undefined
            ? "Every vote is an api_submission of unknown origin."
            : "Every vote the API is handed is attributed to the producer the operator configured for this node " +
              "with --telemetry-attestation-producer: originator, with that configured_producer origin.")
      ),
      network_result: hook(
        "available",
        "Eth2Gossipsub.publishObserved on the network thread: invoked is read immediately before gossipsub's " +
          "publish, which compresses and sends the message, and the result immediately after it returns or " +
          "throws, both clocks together; the record closes on the main thread when the result is back there. " +
          "The call returns the number of recipients, accepted_zero_recipients when it is zero, which is also " +
          "what a duplicate gossipsub suppressed returns, and a publish to no subscribed peer under " +
          "--network.allowPublishToZeroPeers, which otherwise throws. A call that throws is failed, no_peers " +
          "when gossipsub says so. A failure of the hop to the network thread, as it closes, tells nothing of " +
          "the publish: unknown, interrupted, with the invocation not exposed, as is the invocation of a " +
          "publication still open at its expiry. A failure of serialization is a local encode_error with the " +
          "call not reached. The message of an accepted publication carries the gossip id gossipsub computed " +
          "for it in that publish; a publication that failed has none exposed."
      ),
      receipt: hook(
        "available",
        "Eth2Gossipsub.onGossipsubMessage, on the network thread, when gossipsub delivers the message after its " +
          "decompression and deduplication: both clocks are read together there, before the yield to the event " +
          "loop and the hop to the main thread. The record is made at NetworkProcessor.onPendingGossipsubMessage, " +
          "on the main thread, before any gate, queue or decoding. " +
          "The slot is read from the serialized bytes to decide sampling. A sampled vote then has its slot, outer " +
          "committee index, attester index and block root read from their fixed offsets in the bytes, without " +
          "decoding or hashing: a receipt is identified by its gossip id, its signed_vote_root is not exposed. " +
          "A sampled vote whose slot, route or identity cannot be read, an index beyond 32 bits included, is " +
          "counted as an observation loss with reason other, and one beyond the declared receipt budget with " +
          "reason capacity. A delivery whose first receipt cannot be proven, of a new key in the window after " +
          "such a capacity loss or of a key withheld before, keeps a recovery marker and is counted with reason " +
          "withheld. The budget window is counted on the receiver's clock."
      ),
      decode: hook(
        "not_exposed",
        "The vote the gossip handler decodes for validation is not measured: this profile emits no processing " +
          "events. The telemetry does not decode a received vote."
      ),
      validation: hook(
        "not_exposed",
        "Gossip validation runs in the beacon_attestation handler. This profile emits no processing events."
      ),
      import: hook("not_applicable", "An individual vote is not imported on its own"),
      payload_available: hook("not_applicable", "A vote carries no payload data"),
      execution_validation: hook("not_applicable", "A vote is not validated by the execution engine"),
    },
    receipt_after_decompression: "yes",
    receipt_after_deduplication: "yes",
    receipt_after_validation_queue: "no",
    receive_sources: ["gossip"],
    publication_roles: [attestationProducer === undefined ? "api_submission" : "originator"],
    receipt_identity: "gossip_id",
  };
}

function hook(status: "available" | "not_exposed" | "not_applicable", description: string): RecordData {
  return {status, description};
}
