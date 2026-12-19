import os from "node:os";
import {BeaconConfig} from "@lodestar/config";
import {ForkName} from "@lodestar/params";
import {computeEpochAtSlot, computeTimeAtSlot} from "@lodestar/state-transition";
import {CommitteeIndex, RootHex, Slot, izar, ssz} from "@lodestar/types";
import {toHex, toRootHex} from "@lodestar/utils";
import {PUSH_PHASE_MS, REQUEST_DELAY_MS} from "../../../network/waggle/aggregateDissemination.js";
import {waggleTopicAtBoundary} from "../../../network/waggle/eth2Waggle.js";
import {PqAggregateAttempt, getAggregateMetadata, getGossipId} from "./aggregate.js";
import {INSTRUMENTATION_SCOPE, INSTRUMENTATION_VERSION} from "./exporter.js";
import {TelemetrySession} from "./session.js";
import {PqTrafficBatch, TRAFFIC_BUCKETS, TRAFFIC_BUCKET_NS} from "./traffic.js";
import {
  AggregateMessage,
  DutyOutcome,
  MergeWorkload,
  NOT_EXPOSED,
  NOT_REACHED,
  OperationOutcome,
  PqEvent,
  PqPublishObserver,
  PublicationResult,
  ReadyKind,
  Reason,
  RecordData,
  Ref,
  TelemetryRecord,
  TimePoint,
  WaggleAggregateMessage,
  WaggleCompletedTelemetry,
  WaggleIncompleteEvent,
  WaggleProgressRaw,
  WagglePublishObserver,
  Workload,
} from "./types.js";

const CONTEXT_ID = "context-1";
/** A collector that lost its connection needs the context of the records that follow again */
const CONTEXT_ANNOUNCE_INTERVAL_MS = 10 * 60 * 1000;
/** Duties and merge sequences of slots this far behind the newest are forgotten */
const SLOTS_RETAINED = 64;

const TRAFFIC_RX_SCOPE = {
  code_location:
    "gossipsub handleReceivedRpc, wrapped by Eth2Gossipsub on the network thread: every message of a decoded RPC, " +
    "before the graylist, the allowed topics, deduplication and decompression",
  payload_encoding: "compressed",
  copy_basis: "all_received_copies",
};
const TRAFFIC_TX_SCOPE = {
  code_location:
    "gossipsub sendRpc and sendRpcInBatch, wrapped by Eth2Gossipsub on the network thread: every message of an RPC " +
    "a peer's outbound stream took, of a publish, a forward or an answer to IWANT",
  payload_encoding: "compressed",
  copy_basis: "per_recipient",
};

type Duty = {
  kind: "committee" | "proposal";
  slot: Slot;
  completed: boolean;
  /** What is known of it for the record of how it ends */
  fields: RecordData;
};

/** The attestations of a block, as the pool hands them to its producer */
type PackedAttestations = {
  attestations: izar.Attestation[];
  proof: Uint8Array;
  source: "prepared" | "merged" | "empty" | "late";
};

export type PqTelemetryOpts = {
  nodeId: string;
  clientCommit: string;
  proverLogInvRate: number;
  genesisTime: number;
  /** The committees of a slot, as of the head */
  getCommitteesPerSlot: (slot: Slot) => number;
};

/**
 * The `pq.*` measurement events of this node: its duties as an aggregator and a proposer, the
 * proofs it makes for them, and the aggregates it takes from gossip and publishes.
 *
 * A proof is timed around the call into the leanVM addon, which holds whatever the proof waited
 * behind another: the addon does not expose when the prover itself starts and ends.
 */
export class PqTelemetry {
  readonly processId: string;
  private readonly context: TelemetryRecord;
  private readonly metrics: TelemetrySession["metrics"];
  private readonly duties = new Map<string, Duty>();
  /** What made a proof the pool holds: an operation of this node, or a message from gossip */
  private readonly proofSources = new WeakMap<Uint8Array, Ref | AggregateMessage>();
  /** By the bytes of the message, which the network processor and the gossip handler both hold */
  private readonly aggregateAttempts = new WeakMap<Uint8Array, PqAggregateAttempt>();
  private readonly mergeAttempts = new Map<Slot, number>();

  constructor(
    private readonly config: BeaconConfig,
    private readonly opts: PqTelemetryOpts,
    private readonly session: TelemetrySession
  ) {
    this.processId = session.processId;
    this.metrics = session.metrics;
    session.registerEvents(Object.values(PqEvent));
    this.metrics?.observationLosses.inc({event: PqEvent.aggregateTraffic, reason: "capacity"}, 0);

    this.context = this.emit(PqEvent.context, {
      network: config.CONFIG_NAME,
      genesis_root: toHex(config.genesisValidatorsRoot),
      genesis_unix_ns: msToNs(opts.genesisTime * 1000),
      slot_ns: msToNs(config.getSlotComponentDurationMs(ForkName.izar, 10_000)),
      client_commit: opts.clientCommit,
      proof_parameters: {log_inverse_rate: opts.proverLogInvRate},
      hardware_ref: `host:${os.hostname()}`,
      metrics_node_ref: opts.nodeId,
      // leanVM starts a thread per core
      effective_prover_threads: os.availableParallelism(),
      schedule_ref: `config:${config.CONFIG_NAME}`,
      aggregate_transports: {
        gossipsub: {
          // The name Lighthouse gives the same rule: records join across clients by it
          identity_rule: "ethereum-altair:sha256(domain4||topic_len_le_u64||topic||uncompressed_ssz)[0..20]",
          receipt: {
            code_location:
              "NetworkProcessor.onPendingGossipsubMessage, on the main thread: after the network worker handed the " +
              "message over, before any gate",
            decompression: "before",
            deduplication: "before",
          },
          incomplete_receive: {
            coverage: "not_applicable",
            code_location: "not applicable: gossipsub delivers a message whole",
          },
          publish: {
            code_location:
              "Network.publishGossip on the main thread, around the call that hands the serialized message to the " +
              "network worker: invoked to the result holds the hop to the worker and back, snappy compression and " +
              "gossipsub's publish. Invocation only: a message that cannot be serialized has no record. The call " +
              "returns the number of peers gossipsub sent the message to, accepted_zero_recipients when it is " +
              "zero, which is also what a duplicate gossipsub suppressed returns. A call that throws is failed, " +
              "no_peers when gossipsub says so",
            acceptance: "peer_queue",
            origin_dispatch:
              "unavailable: gossipsub sends in the network worker, which does not report when a peer's outbound " +
              "stream took the message",
          },
        },
        waggle: {
          identity_rule: "woof-aggregate-id-v1",
          receipt: {
            code_location:
              "subscribePqAggregateEvents on NetworkEvent.pqAggregateCompleted, on the main thread: after the " +
              "network worker reassembled the proof and handed the header and proof over, before deserialization " +
              "and full aggregate validation",
            decompression: "before",
            deduplication: "before",
          },
          incomplete_receive: {
            coverage: "observed",
            code_location:
              "AggregateDissemination on the network worker, via NetworkEvent.pqAggregateIncomplete: proof " +
              "reassembly failure (failed/assembly_error), rejected header (failed/invalid), tracking expiry " +
              "(expired/timeout), and competing header drop, local publish of the same aggregate or the topic " +
              "engine stopping on unsubscribe (cancelled/cancelled). A receive still open when the node closes " +
              "is right-censored: the exporter closes before the network, so its cancelled record is dropped " +
              "and counted as shutdown",
          },
          publish: {
            code_location:
              "Network.publishPqAggregate on the main thread captures handoff before header serialization and the " +
              "worker hop; Eth2Waggle.publishPqAggregate on the network worker captures invoked and result around " +
              "AggregateDissemination.publishLocalAggregate, or failed/local/no_topic if no waggle topic is " +
              "subscribed",
            acceptance: "origin_admission",
            origin_dispatch:
              "unavailable: waggle pushes chunks asynchronously in the network worker after publishLocalAggregate returns",
          },
          reconstruction: {
            coverage: "observed",
            code_location:
              "AggregateDissemination.processChunk on the network worker, stamped when the final validated proof " +
              "chunk is retained before proofFromChunks, header serialization, advertisement or pushing",
            condition: "Validated signed header and all 64 inclusion-verified proof chunks retained",
          },
          piece_progress: {
            coverage: "observed",
            code_location:
              "AggregateDissemination.onHeaderVerdict (header_ready) and AggregateDissemination.processChunk " +
              "(first_valid_piece and per-index offsets on first validated retention) on the network worker",
            sampling_policy: "all non-local receive trackers selected at tracker creation",
            format: "woof_all_64_v1",
          },
          dissemination_policy: {
            push_phase_ms: PUSH_PHASE_MS,
            request_delay_ms: REQUEST_DELAY_MS,
          },
        },
      },
      instrumentation_revision: `${INSTRUMENTATION_SCOPE}/${INSTRUMENTATION_VERSION}`,
      hooks: {
        validation_start:
          "before validateGossipAggregateAndProof in the beacon_aggregate_and_proof gossip handler or " +
          "validateApiPqAggregate in pqAggregateHandlers on NetworkEvent.pqAggregateCompleted, after SSZ decoding: " +
          "it holds the cheap gates, the state and committee lookups and the verification of the signatures and the " +
          "proof, with their waits: the shuffling of the target epoch, which can wait for a state to be regenerated, " +
          "and the BLS and leanVM verifier queues. For gossipsub, submitted is " +
          "NetworkProcessor.pushPendingGossipsubMessageToQueue, whose queue takes every message (a later eviction " +
          "to make room is not observed; a message dropped before validation has a receipt and no summary). For " +
          "waggle, pqAggregateHandlers runs inline with no queue (submitted and admission are not_applicable)",
        validation_finish:
          "when validateGossipAggregateAndProof (gossipsub) or validateApiPqAggregate (waggle) returns or throws",
        usable:
          "PqAttestationPool.addAggregate returning a new aggregate: on the event loop turn after validation for " +
          "gossipsub, inline after validation for waggle",
        backend_start: "unavailable: the leanVM addon does not expose it",
        backend_finish: "unavailable: the leanVM addon does not expose it",
        backend_scope: "unavailable: the leanVM addon does not expose the native call",
        caller_scope:
          "aggregateXmssSignatures of @lodestar/native/leanvm, from call to settlement: input copy, the libuv " +
          "worker queue, the wait behind another proof and lean_vm::aggregate",
        proof_verify_scope:
          "caller: PqVerifier.verifyProofSets in validateGossipAggregateAndProof, from call to settlement on the " +
          "main thread: the sort of the claims, then verifyXmssAggregate of @lodestar/native/leanvm with its input " +
          "copy, the libuv worker queue, which the prover shares, the decoding of the proof and " +
          "leanvm_proof_verify. The claims are built and the aggregator's signature is checked before it. An " +
          "attempt that ends before it has no value",
        validation_batching: "individual",
        validation_batch: "not applicable: an aggregate is validated, and its proof verified, in a call of its own",
      },
      unavailable: ["prover_revision"],
    });

    const announce = setInterval(() => session.reannounce(this.context), CONTEXT_ANNOUNCE_INTERVAL_MS);
    announce.unref();
    session.onClose(() => clearInterval(announce));
  }

  now(): TimePoint {
    return this.session.now();
  }

  timeAt(hrtimeNs: bigint): TimePoint {
    return this.session.timeAt(hrtimeNs);
  }

  guard<T>(hook: string, fn: () => T): T | undefined {
    return this.session.guard(hook, fn);
  }

  /**
   * Makes the duty of this node's aggregator of a committee known, if it is not. `position` is the
   * aggregator's in the aggregation committee: without it, the first's times are given.
   */
  committeeDuty(slot: Slot, committeeIndex: CommitteeIndex, committeeMembers: number, position?: number): void {
    this.guard("pq.committeeDuty", () => this.dutyOfCommittee(slot, committeeIndex, committeeMembers, position));
  }

  /** Makes the duty of this node's proposer of a slot known, if it is not */
  proposalDuty(slot: Slot): void {
    this.guard("pq.proposalDuty", () => this.dutyOfProposal(slot));
  }

  private dutyOfCommittee(
    slot: Slot,
    committeeIndex: CommitteeIndex,
    committeeMembers: number,
    position?: number
  ): Ref {
    const id = committeeDutyId(slot, committeeIndex);
    if (!this.duties.has(id)) {
      const slotStartMs = computeTimeAtSlot(this.config, slot, this.opts.genesisTime) * 1000;
      const scheduledPublishUnixNs = msToNs(slotStartMs + this.config.getAggregateDueMs(ForkName.izar, position ?? 0));
      this.schedule(
        id,
        {
          kind: "committee",
          slot,
          completed: false,
          fields: {collection_closed: NOT_REACHED},
        },
        {
          collection_unix_ns: msToNs(slotStartMs + this.config.getAggregationCutoffMs(ForkName.izar, position ?? 0)),
          scheduled_publish_unix_ns: scheduledPublishUnixNs,
          committee_index: committeeIndex,
          committee_members: committeeMembers,
          committees_per_slot: this.opts.getCommitteesPerSlot(slot),
          ...(position === undefined ? {} : {aggregator_position: position}),
        }
      );
    }
    return this.ref(id);
  }

  private dutyOfProposal(slot: Slot): Ref {
    const id = proposalDutyId(slot);
    if (!this.duties.has(id)) {
      const scheduledPublishUnixNs = msToNs(computeTimeAtSlot(this.config, slot, this.opts.genesisTime) * 1000);
      this.schedule(
        id,
        {kind: "proposal", slot, completed: false, fields: {}},
        {scheduled_publish_unix_ns: scheduledPublishUnixNs}
      );
    }
    return this.ref(id);
  }

  /**
   * The single attestations of a committee as its aggregator's proof takes them: `signers` of them,
   * all of one attestation data
   */
  closeCollection(slot: Slot, committeeIndex: CommitteeIndex, committeeMembers: number, signers: number): void {
    this.guard("pq.closeCollection", () => {
      this.dutyOfCommittee(slot, committeeIndex, committeeMembers);
      const duty = this.duties.get(committeeDutyId(slot, committeeIndex));
      if (duty && !duty.completed) {
        duty.fields = {collection_closed: this.now(), available_signers: signers, selected_signers: signers};
      }
    });
  }

  /**
   * The duty of a committee's aggregator ends without an aggregate to publish: the pool has no
   * attestation for it (`no_inputs`), or an aggregate seen has every attester (`suppressed`).
   * Nothing if the duty is not this node's.
   */
  endCommitteeDuty(slot: Slot, committeeIndex: CommitteeIndex, outcome: "no_inputs" | "suppressed"): void {
    this.guard("pq.endCommitteeDuty", () => {
      const id = committeeDutyId(slot, committeeIndex);
      const duty = this.duties.get(id);
      if (duty) this.completeDuty(id, duty, outcome, outcome === "no_inputs" ? "no_inputs" : "already_covered");
    });
  }

  /**
   * The attestations picked for the block of a slot on `parentRoot`. Without any, the duty ends
   * here; with some, when the block is published.
   */
  proposalSelected(slot: Slot, parentRoot: RootHex, packed: PackedAttestations): void {
    this.guard("pq.proposalSelected", () => this.selectProposal(slot, parentRoot, packed));
  }

  private selectProposal(slot: Slot, parentRoot: RootHex, {attestations, proof, source}: PackedAttestations): void {
    const id = proposalDutyId(slot);
    this.dutyOfProposal(slot);
    const duty = this.duties.get(id);
    if (!duty || duty.completed) return;

    const selectionTime = this.now();
    const claimsBySlot = new Map<Slot, number>();
    for (const {data, aggregationBits} of attestations) {
      claimsBySlot.set(data.slot, (claimsBySlot.get(data.slot) ?? 0) + aggregationBits.getTrueBitIndexes().length);
    }
    const proofSource = this.proofSources.get(proof);
    duty.fields = {
      selection_time: selectionTime,
      parent_root: parentRoot,
      selected_operations: proofSource && "id" in proofSource ? [proofSource] : [],
      reused_messages: proofSource && "transport" in proofSource ? [proofSource] : [],
      attestation_records: attestations.length,
      claims_by_slot: Array.from(claimsBySlot, ([voteSlot, claims]) => ({slot: voteSlot, claims})).sort(
        (a, b) => a.slot - b.slot
      ),
    };
    if (source === "empty") {
      this.completeDuty(id, duty, "empty", "no_inputs", selectionTime);
    } else if (source === "late") {
      this.completeDuty(id, duty, "unavailable", "deadline", selectionTime);
    }
  }

  /**
   * For the publish of the block of a slot: ends the duty of its proposer, if it is this node's
   * and its attestations were picked here
   */
  proposalPublication(slot: Slot): PqPublishObserver | undefined {
    const id = proposalDutyId(slot);
    const duty = this.duties.get(id);
    if (!duty || duty.completed || !("selection_time" in duty.fields)) return undefined;

    let requested: TimePoint | null = null;
    return this.session.publishObserver("pq.proposalPublication", () => ({
      requested: () => {
        requested = this.now();
      },
      returned: () => {
        const at = requested ?? this.now();
        this.completeDuty(id, duty, "published", "none", this.now(), {published_at: at});
      },
      failed: () => this.completeDuty(id, duty, "failed", "other"),
    }));
  }

  /**
   * For the publish of an aggregate: records it, and ends the duty of its committee's aggregator
   * if it is this node's
   */
  aggregatePublication(signedAggregateAndProof: izar.SignedAggregateAndProof): PqPublishObserver {
    return this.session.publishObserver("pq.aggregatePublication", () =>
      this.observeAggregatePublication(signedAggregateAndProof)
    );
  }

  private observeAggregatePublication({message}: izar.SignedAggregateAndProof): PqPublishObserver {
    const publication = this.newRef("publication");
    let published: {topic: string; data: Uint8Array; invoked: TimePoint} | null = null;
    const end = (result: Extract<PublicationResult, {at: TimePoint}>, fields: RecordData = {}): void => {
      if (published === null) return;
      const {topic, data, invoked} = published;
      this.finishAggregatePublication(
        publication,
        {topic, transport: "gossipsub", gossip_message_id: getGossipId(topic, data)},
        message,
        data.length,
        invoked,
        result,
        fields
      );
    };

    return {
      requested: (topic, data) => {
        published = {topic, data, invoked: this.now()};
      },
      returned: (recipients) =>
        end(
          {
            outcome: "accepted",
            stage: "network",
            at: this.now(),
            reason: recipients === 0 ? "accepted_zero_recipients" : "none",
          },
          {recipient_count: recipients}
        ),
      failed: (e) => {
        const reason = e instanceof Error && /NoPeers|InsufficientPeers/.test(e.message) ? "no_peers" : "other";
        end({outcome: "failed", stage: "network", at: this.now(), reason});
      },
    };
  }

  /**
   * For the publish of a waggle/WOOF aggregate: captures handoff on the main thread, records
   * native admission or local refusal, and ends the committee aggregator duty if it is this node's.
   */
  waggleAggregatePublication(signedPqAggregate: izar.SignedPqAggregate): WagglePublishObserver | undefined {
    const hook = "pq.waggleAggregatePublication";
    return this.guard(hook, () => {
      const handoff = this.now();
      const publication = this.newRef("publication");
      const {
        signedAggregateHeader: {message: header},
        proof,
      } = signedPqAggregate;
      const slot = header.aggregate.data.slot;
      const topic = waggleTopicAtBoundary(this.config, this.config.getForkBoundaryAtEpoch(computeEpochAtSlot(slot)));
      const message = waggleMessage(topic, {
        headerRoot: ssz.izar.AggregateHeader.hashTreeRoot(header),
        slot,
        aggregatorIndex: header.aggregatorIndex,
      });

      return (outcome) => {
        this.guard(hook, () => {
          let invoked: TimePoint | typeof NOT_REACHED | typeof NOT_EXPOSED = NOT_REACHED;
          let result: Extract<PublicationResult, {at: TimePoint}>;
          if (outcome === "network_error") {
            invoked = NOT_EXPOSED;
            result = {outcome: "failed", stage: "network", at: this.now(), reason: "other"};
          } else if (outcome === "encode_error") {
            result = {outcome: "failed", stage: "local", at: this.now(), reason: outcome};
          } else if (outcome.outcome === "accepted") {
            invoked = this.session.toTimePoint(outcome.invoked);
            result = {outcome: "accepted", stage: "network", at: this.session.toTimePoint(outcome.at), reason: "none"};
          } else {
            result = {outcome: "failed", stage: "local", at: this.session.toTimePoint(outcome.at), reason: "no_topic"};
          }
          this.finishAggregatePublication(
            publication,
            message,
            {aggregate: header.aggregate, proof},
            null,
            invoked,
            result,
            {handoff}
          );
        });
      };
    });
  }

  private finishAggregatePublication(
    publication: Ref,
    message: AggregateMessage,
    aggregateAndProof: Pick<izar.AggregateAndProof, "aggregate" | "proof">,
    sszBytes: number | null,
    invoked: TimePoint | typeof NOT_REACHED | typeof NOT_EXPOSED,
    result: Extract<PublicationResult, {at: TimePoint}>,
    fields: RecordData
  ): void {
    const committeeIndex = aggregateAndProof.aggregate.committeeBits.getSingleTrueBit();
    const dutyId =
      committeeIndex === null ? null : committeeDutyId(aggregateAndProof.aggregate.data.slot, committeeIndex);
    const duty = dutyId === null ? undefined : this.duties.get(dutyId);
    const dutyRef = dutyId !== null && duty ? {duty: this.ref(dutyId), duty_revision: 0} : {};

    this.emit(
      PqEvent.aggregatePublication,
      {
        message,
        publication,
        invoked,
        origin_dispatch: invoked === NOT_REACHED ? NOT_REACHED : NOT_EXPOSED,
        result,
        ...dutyRef,
        ...fields,
        // The committee was read when the aggregate was validated, which this path does not see
        ...getAggregateMetadata(aggregateAndProof, sszBytes, {missing: "not_exposed"}),
        closed: {at: result.at, cause: "resolved"},
      },
      result.at
    );
    if (dutyId === null || !duty) return;
    if (result.outcome === "accepted" && "mono_ns" in invoked) {
      this.completeDuty(dutyId, duty, "published", result.reason, result.at, {
        publication,
        published_at: invoked,
      });
    } else {
      this.completeDuty(dutyId, duty, "failed", "other", result.at, {publication});
    }
  }

  /** A completed waggle aggregate delivered to the main thread after proof reassembly */
  waggleAggregateReceived(topic: string, telemetry: WaggleCompletedTelemetry): PqAggregateAttempt | undefined {
    return this.guard(
      "pq.waggleAggregateReceived",
      () =>
        new PqAggregateAttempt(this, waggleMessage(topic, telemetry.id), {
          tracking: this.ref(telemetry.trackingId),
          reconstruction_ready: this.session.toTimePoint(telemetry.reconstructionReady),
          ...this.waggleProgressFields(telemetry.progress),
        })
    );
  }

  /** A waggle tracker that ended before complete application delivery */
  waggleAggregateIncomplete(event: WaggleIncompleteEvent): void {
    this.guard("pq.waggleAggregateIncomplete", () => {
      const terminal = this.session.toTimePoint(event.terminal);
      this.emit(
        PqEvent.aggregateReceiveIncomplete,
        {
          message: waggleMessage(event.topic, event.id),
          tracking: this.ref(event.trackingId),
          terminal,
          outcome: event.outcome,
          reason: event.reason,
          reconstruction_ready: event.reconstructionReady
            ? this.session.toTimePoint(event.reconstructionReady)
            : NOT_REACHED,
          ...this.waggleProgressFields(event.progress),
        },
        terminal
      );
    });
  }

  private waggleProgressFields(progress?: WaggleProgressRaw): {waggle_progress?: RecordData} {
    if (!progress) return {};
    return {
      waggle_progress: {
        format: "woof_all_64_v1",
        header_ready: progress.headerReady ? this.session.toTimePoint(progress.headerReady) : NOT_REACHED,
        first_valid_piece: progress.firstValidPiece ? this.session.toTimePoint(progress.firstValidPiece) : NOT_REACHED,
        piece_offsets_us: progress.pieceOffsetsUs,
      },
    };
  }

  /** An aggregate from gossip, as the network hands it over. `data` is its uncompressed message. */
  aggregateReceived(topic: string, gossipId: string, data: Uint8Array): void {
    this.guard("pq.aggregateReceived", () => {
      this.aggregateAttempts.set(
        data,
        new PqAggregateAttempt(this, {topic, transport: "gossipsub", gossip_message_id: gossipId})
      );
    });
  }

  /** What `aggregateReceived` began for the message of these bytes */
  aggregateAttempt(data: Uint8Array): PqAggregateAttempt | undefined {
    return this.aggregateAttempts.get(data);
  }

  /**
   * The copies of aggregates that gossip received and sent, by the second: a record a window and
   * topic, timed at the nominal close of the window.
   */
  aggregateTraffic = (batch: PqTrafficBatch): void => {
    this.guard("pq.aggregateTraffic", () => this.recordTraffic(batch));
  };

  private recordTraffic({windows, lostWindows}: PqTrafficBatch): void {
    if (lostWindows > 0) {
      this.metrics?.observationLosses.inc({event: PqEvent.aggregateTraffic, reason: "capacity"}, lostWindows);
    }
    for (const {topic, startMonoNs, counts} of windows) {
      const buckets: RecordData[] = [];
      for (let at = 0; at < counts.length; at += 4) {
        buckets.push({
          rx: {payload_bytes: counts[at], message_copies: counts[at + 1]},
          tx: {payload_bytes: counts[at + 2], message_copies: counts[at + 3]},
        });
      }
      this.emit(
        PqEvent.aggregateTraffic,
        {
          topic,
          window_start: this.timeAt(startMonoNs),
          bucket_ns: String(TRAFFIC_BUCKET_NS),
          rx_scope: TRAFFIC_RX_SCOPE,
          tx_scope: TRAFFIC_TX_SCOPE,
          buckets,
        },
        this.timeAt(startMonoNs + BigInt(TRAFFIC_BUCKET_NS * TRAFFIC_BUCKETS))
      );
    }
  }

  /** Remembers what made a proof the pool holds, for the proposal that takes it as it is */
  noteProof(proof: Uint8Array, source: Ref | AggregateMessage): void {
    this.proofSources.set(proof, source);
  }

  /** The proof of a committee's single attestations, for its aggregator */
  committeeOperation(
    slot: Slot,
    committeeIndex: CommitteeIndex,
    committeeMembers: number,
    signatures: number
  ): PqOperation {
    return new PqOperation(this, () => ({
      duty: this.dutyOfCommittee(slot, committeeIndex, committeeMembers),
      workload: {
        kind: "committee",
        purpose: "committee_duty",
        vote_slot: slot,
        committee_index: committeeIndex,
        committees_per_slot: this.opts.getCommitteesPerSlot(slot),
        committee_members: committeeMembers,
        signatures,
      },
    }));
  }

  /** One attempt to merge the attestation proofs of a block, in as many calls as it takes */
  mergePlan(proposalSlot: Slot, voteSlots: Slot[]): PqMergePlan {
    return new PqMergePlan(
      this,
      this.guard("pq.mergePlan", () => ({
        duty: this.dutyOfProposal(proposalSlot),
        fields: {
          proposal_slot: proposalSlot,
          vote_slots: Array.from(new Set(voteSlots)).sort((a, b) => a - b),
          sequence: this.ref(`sequence:${proposalSlot}`),
          plan: this.newRef("plan"),
        },
      })) ?? null
    );
  }

  /** Counts the merges asked for a block, whatever came of them */
  nextMergeAttempt(proposalSlot: Slot): number {
    const attempt = (this.mergeAttempts.get(proposalSlot) ?? 0) + 1;
    this.mergeAttempts.set(proposalSlot, attempt);
    return attempt;
  }

  newRef(kind: string): Ref {
    return this.session.newRef(kind);
  }

  emit(event: PqEvent, data: RecordData, at: TimePoint = this.now()): TelemetryRecord {
    return this.session.emit(event, CONTEXT_ID, data, at);
  }

  async close(): Promise<void> {
    await this.session.close();
  }

  private schedule(id: string, duty: Duty, fields: RecordData): void {
    const {kind, slot} = duty;
    this.duties.set(id, duty);
    for (const [knownId, known] of this.duties) {
      if (known.slot + SLOTS_RETAINED < slot) this.duties.delete(knownId);
    }
    for (const proposalSlot of this.mergeAttempts.keys()) {
      if (proposalSlot + SLOTS_RETAINED < slot) this.mergeAttempts.delete(proposalSlot);
    }
    const known = this.now();
    this.emit(PqEvent.dutyScheduled, {duty: this.ref(id), revision: 0, kind, slot, known, ...fields}, known);
  }

  /** Ends a duty, once: what ends it first is what it came to */
  private completeDuty(
    id: string,
    duty: Duty,
    outcome: DutyOutcome,
    reason: Reason,
    terminal: TimePoint = this.now(),
    fields: RecordData = {}
  ): void {
    if (duty.completed) return;
    duty.completed = true;
    this.emit(
      PqEvent.dutyCompleted,
      {
        duty: this.ref(id),
        revision: 0,
        kind: duty.kind,
        slot: duty.slot,
        terminal,
        outcome,
        reason,
        ...duty.fields,
        ...fields,
      },
      terminal
    );
  }

  private ref(id: string): Ref {
    return this.session.ref(id);
  }
}

type Admitted = {operation: Ref; duty: Ref; duty_revision: number; workload: Workload; queued: TimePoint};

/**
 * One call into the prover, from when it is asked for to what came of it. Whatever becomes of its
 * records, `run` gives what the prover gave.
 */
export class PqOperation {
  /** Null when it could not be recorded as admitted: it is then run without a record */
  private readonly admitted: Admitted | null;

  constructor(
    private readonly telemetry: PqTelemetry,
    admit: (() => {duty: Ref; workload: Workload}) | null
  ) {
    this.admitted =
      (admit &&
        telemetry.guard("pq.operationAdmitted", () => {
          const {duty, workload} = admit();
          const queued = telemetry.now();
          const admitted = {operation: telemetry.newRef("operation"), duty, duty_revision: 0, workload, queued};
          telemetry.emit(PqEvent.operationAdmitted, admitted, queued);
          return admitted;
        })) ??
      null;
  }

  /** Times `prove`, whose proof is for its consumer to use once this returns */
  async run<T extends {proof: Uint8Array}>(readyKind: ReadyKind, prove: () => Promise<T>): Promise<T> {
    const {telemetry, admitted} = this;
    const callerStarted = admitted && telemetry.guard("pq.operationStarted", () => telemetry.now());
    if (!admitted || !callerStarted) return prove();

    let proven: T;
    try {
      proven = await prove();
    } catch (e) {
      telemetry.guard("pq.operationCompleted", () =>
        this.complete(admitted, callerStarted, telemetry.now(), "failed", "backend_error", {ready: NOT_REACHED})
      );
      throw e;
    }
    telemetry.guard("pq.operationCompleted", () => {
      const finished = telemetry.now();
      telemetry.noteProof(proven.proof, admitted.operation);
      this.complete(admitted, callerStarted, finished, "success", "none", {
        ready: finished,
        ready_kind: readyKind,
        output_proof_bytes: proven.proof.length,
      });
    });
    return proven;
  }

  private complete(
    admitted: Admitted,
    callerStarted: TimePoint,
    callerFinished: TimePoint,
    outcome: OperationOutcome,
    reason: Reason,
    fields: RecordData
  ): void {
    this.telemetry.emit(
      PqEvent.operationCompleted,
      {
        ...admitted,
        started: NOT_EXPOSED,
        backend_finished: NOT_EXPOSED,
        caller_started: callerStarted,
        caller_finished: callerFinished,
        terminal: callerFinished,
        timing_scope: "caller",
        outcome,
        reason,
        ...fields,
      },
      callerFinished
    );
  }
}

type MergePlanFields = Pick<MergeWorkload, "proposal_slot" | "vote_slots" | "sequence" | "plan">;

/** The calls of one merge: leanVM takes a bounded number of proofs at once */
export class PqMergePlan {
  private calls = 0;

  constructor(
    private readonly telemetry: PqTelemetry,
    /** Null when the plan could not be made known: its calls then run without a record */
    private readonly plan: {duty: Ref; fields: MergePlanFields} | null
  ) {}

  /**
   * A call of the plan. `inputMessages` is how many attestation data its proofs and signatures
   * are for.
   */
  call(inputProofs: number, rawSignatures: number, inputMessages: number): PqOperation {
    const {plan, telemetry} = this;
    return new PqOperation(
      telemetry,
      plan &&
        (() => ({
          duty: plan.duty,
          workload: {
            kind: "merge",
            purpose: "proposal_preparation",
            ...plan.fields,
            input_proofs: inputProofs,
            raw_signatures: rawSignatures,
            input_messages: inputMessages,
            attempt_index: telemetry.nextMergeAttempt(plan.fields.proposal_slot),
            plan_call_index: ++this.calls,
          },
        }))
    );
  }
}

function waggleMessage(topic: string, id: izar.AggregateId): WaggleAggregateMessage {
  return {
    topic,
    transport: "waggle",
    woof_header_root: toRootHex(id.headerRoot),
    slot: id.slot,
    aggregator_index: id.aggregatorIndex,
  };
}

function committeeDutyId(slot: Slot, committeeIndex: CommitteeIndex): string {
  return `committee:${slot}:${committeeIndex}`;
}

function proposalDutyId(slot: Slot): string {
  return `proposal:${slot}`;
}

function msToNs(ms: number): string {
  return String(BigInt(Math.round(ms)) * 1_000_000n);
}
