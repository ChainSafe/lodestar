import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import type {ReadableLogRecord} from "@opentelemetry/sdk-logs";
import Ajv2020Pkg from "ajv/dist/2020.js";
import {beforeEach, describe, expect, it} from "vitest";
import {BitArray} from "@chainsafe/ssz";
import {createBeaconConfig, createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {MAX_COMMITTEES_PER_SLOT_PQ, TOTAL_PROOF_CHUNKS} from "@lodestar/params";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {izar, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {AttestationError, AttestationErrorCode, GossipAction} from "../../../../../src/chain/errors/index.js";
import {InsertOutcome} from "../../../../../src/chain/opPools/types.js";
import {
  OtlpPqTelemetryExporter,
  PqEvent,
  PqTelemetry,
  PqTelemetryExporter,
  PqTelemetryMetrics,
  TelemetryEvent,
  TelemetryRecord,
  TelemetrySession,
  WAGGLE_PIECE_MISSING,
  captureRawTimePoint,
  getErrorType,
  getGossipId,
  readOtlpEnv,
  toLogAttributes,
} from "../../../../../src/chain/pq/telemetry/index.js";
import {msgIdFn, msgIdToStrFn} from "../../../../../src/network/gossip/encoding.js";
import {GossipType} from "../../../../../src/network/gossip/interface.js";
import {GossipTopicCache, stringifyGossipTopic} from "../../../../../src/network/gossip/topic.js";
import {waggleTopicAtBoundary} from "../../../../../src/network/waggle/eth2Waggle.js";

// The schema of ethDreamer/pq-measurement-spec at 2644078e0afb5e9f3d5de3f77cbd3767ea3882a4
const schemaPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../fixtures/pqTelemetry/schema.json"
);
const ajv = new Ajv2020Pkg.default({allErrors: true, strict: false});
ajv.addFormat("uuid", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const validate = ajv.compile(JSON.parse(fs.readFileSync(schemaPath, "utf8")));

const config = createBeaconConfig(
  createChainForkConfig({
    ...defaultChainConfig,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
    GLOAS_FORK_EPOCH: 0,
    HEZE_FORK_EPOCH: 0,
    IZAR_FORK_EPOCH: 0,
  }),
  Buffer.alloc(32, 0x01)
);

class Counters implements PqTelemetryMetrics {
  readonly counts = new Map<string, number>();
  readonly generated = {
    inc: (labels: {event: TelemetryEvent}, value = 1) => this.add(`generated ${labels.event}`, value),
  };
  readonly dropped = {
    inc: (labels: {event: TelemetryEvent; reason: string}, value = 1) =>
      this.add(`dropped ${labels.event} ${labels.reason}`, value),
  };
  readonly exportErrors = {inc: (value = 1) => this.add("exportErrors", value)};
  readonly observationLosses = {
    inc: (labels: {event: TelemetryEvent; reason: string}, value = 1) =>
      this.add(`lost ${labels.event} ${labels.reason}`, value),
  };

  private add(key: string, value: number): void {
    this.counts.set(key, (this.counts.get(key) ?? 0) + value);
  }
}

describe("PqTelemetry", () => {
  let records: TelemetryRecord[];
  let counters: Counters;
  let telemetry: PqTelemetry;

  beforeEach(() => {
    records = [];
    counters = new Counters();
    const exporter: PqTelemetryExporter = {export: (record) => void records.push(record), close: async () => {}};
    telemetry = new PqTelemetry(
      config,
      {
        nodeId: "lodestar-1",
        clientCommit: "v0/abcdef",
        proverLogInvRate: 2,
        genesisTime: 1_800_000_000,
        getCommitteesPerSlot: () => 2,
      },
      new TelemetrySession({nodeId: "lodestar-1", serviceName: "lodestar-bn"}, () => exporter, counters, testLogger())
    );
  });

  function expectValid(): void {
    for (const record of records) {
      const valid = validate(JSON.parse(JSON.stringify(record)));
      expect(valid, `${record.event_name}: ${JSON.stringify(validate.errors)}`).toBe(true);
    }
    expect(records.map((record) => record.event_seq)).toEqual(records.map((_, i) => i));
  }

  it("reads the wall clock and the monotonic clock at every point, and derives neither", () => {
    const realNow = Date.now;
    try {
      const first = telemetry.now();
      // A step of the wall clock back by an hour
      const steppedMs = realNow() - 3_600_000;
      Date.now = () => steppedMs;
      const second = telemetry.now();
      expect(second.unix_ns).toBe(String(BigInt(steppedMs) * 1_000_000n));
      expect(BigInt(second.unix_ns)).toBeLessThan(BigInt(first.unix_ns));
      expect(BigInt(second.mono_ns)).toBeGreaterThan(BigInt(first.mono_ns));

      telemetry.committeeDuty(10, 1, 160, 2);
      const {data, timestamp_unix_ns} = records[1];
      expect(timestamp_unix_ns).toBe(second.unix_ns);
      expect((data.known as {unix_ns: string}).unix_ns).toBe(second.unix_ns);
    } finally {
      Date.now = realNow;
    }
    expectValid();
  });

  it("starts with its context, and its counters at zero", async () => {
    expect(records.map((record) => record.event_name)).toEqual([PqEvent.context]);
    expectValid();
    expect(counters.counts.get(`generated ${PqEvent.context}`)).toBe(1);
    expect(counters.counts.get(`generated ${PqEvent.operationCompleted}`)).toBe(0);
    expect(counters.counts.get(`dropped ${PqEvent.operationCompleted} queue_full`)).toBe(0);
    expect(counters.counts.get("exportErrors")).toBe(0);
    await telemetry.close();
  });

  it("records a committee proof against its duty, made known once", async () => {
    telemetry.committeeDuty(10, 1, 160, 2);
    const proven = await telemetry
      .committeeOperation(10, 1, 160, 150)
      .run("committee", async () => ({proof: new Uint8Array(1234)}));
    expect(proven.proof.length).toBe(1234);
    await expect(
      telemetry.committeeOperation(10, 1, 160, 150).run("committee", async () => {
        throw Error("prover failed");
      })
    ).rejects.toThrow("prover failed");

    expect(records.map((record) => record.event_name)).toEqual([
      PqEvent.context,
      PqEvent.dutyScheduled,
      PqEvent.operationAdmitted,
      PqEvent.operationCompleted,
      PqEvent.operationAdmitted,
      PqEvent.operationCompleted,
    ]);
    expectValid();

    const [, duty, admitted, completed, , failed] = records.map((record) => record.data);
    expect(duty).toMatchObject({kind: "committee", slot: 10, aggregator_position: 2, committees_per_slot: 2});
    expect(admitted.duty).toEqual(duty.duty);
    expect(completed).toMatchObject({
      operation: admitted.operation,
      queued: admitted.queued,
      outcome: "success",
      timing_scope: "caller",
      output_proof_bytes: 1234,
      workload: {kind: "committee", purpose: "committee_duty", signatures: 150, committee_members: 160},
    });
    expect(failed).toMatchObject({outcome: "failed", reason: "backend_error", ready: {missing: "not_reached"}});
    expect(getErrorType(records[5])).toBe("backend_error");
    expect(getErrorType(records[3])).toBeNull();
  });

  it("records the calls of a merge as one plan of a proposal", async () => {
    const plan = telemetry.mergePlan(20, [18, 17, 18]);
    await plan.call(16, 3, 4).run("intermediate", async () => ({proof: new Uint8Array(10)}));
    await plan.call(2, 0, 4).run("proposal", async () => ({proof: new Uint8Array(20)}));
    await telemetry
      .mergePlan(20, [18])
      .call(1, 1, 1)
      .run("proposal", async () => ({proof: new Uint8Array(30)}));

    expectValid();
    const workloads = records
      .filter((record) => record.event_name === PqEvent.operationCompleted)
      .map((record) => record.data.workload as Record<string, unknown>);
    expect(workloads.map((workload) => [workload.attempt_index, workload.plan_call_index])).toEqual([
      [1, 1],
      [2, 2],
      [3, 1],
    ]);
    expect(workloads[0]).toMatchObject({kind: "merge", proposal_slot: 20, vote_slots: [17, 18], input_proofs: 16});
    expect(workloads[0].plan).toEqual(workloads[1].plan);
    expect(workloads[2].plan).not.toEqual(workloads[0].plan);
    expect(workloads[2].sequence).toEqual(workloads[0].sequence);
    expect(records.filter((record) => record.event_name === PqEvent.dutyScheduled)).toHaveLength(1);
  });

  const topic = "/eth2/01020304/beacon_aggregate_and_proof/ssz_snappy";
  const gossipId = `0x${"ab".repeat(20)}`;

  /** An aggregate of committee 1 of slot 10, of a committee of ten with the attesters at 0, 3 and 9 */
  function getAggregate(): {signed: izar.SignedAggregateAndProof; bytes: Uint8Array} {
    const signed = ssz.izar.SignedAggregateAndProof.defaultValue();
    const {aggregate} = signed.message;
    aggregate.data.slot = 10;
    aggregate.aggregationBits = BitArray.fromBoolArray(Array.from({length: 10}, (_, i) => [0, 3, 9].includes(i)));
    aggregate.committeeBits = BitArray.fromSingleBit(MAX_COMMITTEES_PER_SLOT_PQ, 1);
    signed.message.proof = new Uint8Array(1234).fill(7);
    return {signed, bytes: ssz.izar.SignedAggregateAndProof.serialize(signed)};
  }

  function dataOf(event: PqEvent): Record<string, unknown>[] {
    return records.filter((record) => record.event_name === event).map((record) => record.data);
  }

  it("records an aggregate from gossip, from its receipt to the pool", async () => {
    const {signed, bytes} = getAggregate();
    telemetry.aggregateReceived(topic, gossipId, bytes);
    const attempt = telemetry.aggregateAttempt(bytes);
    attempt?.onQueued();
    attempt?.onValidationStart(signed, bytes.length);
    await expect(attempt?.timeProofVerify(async () => true)).resolves.toBe(true);
    attempt?.onValidated(10);
    expect(dataOf(PqEvent.aggregateProcessed)).toHaveLength(0);
    attempt?.onPool(InsertOutcome.Aggregated);
    // What ends it first is what it came to
    attempt?.onPoolError();

    expectValid();
    const [received] = dataOf(PqEvent.aggregateReceived);
    const [processed] = dataOf(PqEvent.aggregateProcessed);
    expect(dataOf(PqEvent.aggregateProcessed)).toHaveLength(1);
    expect(received.message).toEqual({topic, transport: "gossipsub", gossip_message_id: gossipId});
    expect(processed).toMatchObject({
      message: received.message,
      attempt: received.attempt,
      receipt_attempt: received.attempt,
      admission: {outcome: "accepted", at: {missing: "not_exposed"}},
      outcome: "accepted",
      decision_stage: "validation",
      reason: "none",
      pool_outcome: "inserted",
      metadata_status: "decoded",
      vote: {
        slot: 10,
        committee_index: 1,
        signers: 3,
        aggregation_bits: {bit_length: 10, ssz: "0x0906"},
        committee: {members: 10, state_root: {missing: "not_exposed"}},
      },
      sizes: {ssz_bytes: bytes.length, compressed_payload_bytes: {missing: "not_exposed"}, proof_bytes: 1234},
    });
    expect(processed.pool_reason).toBeUndefined();
    expect(processed.proof_verify_ns).toMatch(/^[1-9][0-9]*$/);
    expect(processed.proof_verify_scope).toBe("caller");
    expect(processed.closed).toMatchObject({cause: "resolved"});
    for (const point of ["submitted", "started", "finished", "usable"]) {
      expect(processed[point], point).toHaveProperty("mono_ns");
    }
  });

  it("records what a refused aggregate came to", () => {
    const refusals: [unknown, string, string, string | null][] = [
      [
        new AttestationError(GossipAction.IGNORE, {
          code: AttestationErrorCode.ATTESTERS_ALREADY_KNOWN,
          targetEpoch: 0,
          aggregateRoot: "0x",
        }),
        "ignored",
        "already_covered",
        null,
      ],
      [
        new AttestationError(GossipAction.REJECT, {code: AttestationErrorCode.INVALID_SIGNATURE}),
        "rejected",
        "invalid",
        "invalid",
      ],
      [Error("not of validation"), "error", "other", "other"],
    ];
    for (const [error] of refusals) {
      const {signed, bytes} = getAggregate();
      telemetry.aggregateReceived(topic, gossipId, bytes);
      const attempt = telemetry.aggregateAttempt(bytes);
      attempt?.onQueued();
      attempt?.onValidationStart(signed, bytes.length);
      attempt?.onRefused(error);
    }
    const malformed = new Uint8Array(8);
    telemetry.aggregateReceived(topic, gossipId, malformed);
    telemetry.aggregateAttempt(malformed)?.onQueued();
    telemetry.aggregateAttempt(malformed)?.onMalformed();

    const {signed, bytes} = getAggregate();
    telemetry.aggregateReceived(topic, gossipId, bytes);
    telemetry.aggregateAttempt(bytes)?.onValidationStart(signed, bytes.length);
    telemetry.aggregateAttempt(bytes)?.onValidated(10);
    telemetry.aggregateAttempt(bytes)?.onPool(InsertOutcome.AlreadyKnown);

    expectValid();
    const processed = records.filter((record) => record.event_name === PqEvent.aggregateProcessed);
    expect(processed).toHaveLength(5);
    for (const [i, [, outcome, reason, errorType]] of refusals.entries()) {
      expect(processed[i].data, outcome).toMatchObject({
        outcome,
        reason,
        decision_stage: "validation",
        pool_outcome: "not_applicable",
        metadata_status: "decoded",
        usable: {missing: "not_reached"},
        vote: {committee: {missing: "not_exposed"}},
      });
      expect(processed[i].data.proof_verify_ns, outcome).toBeUndefined();
      expect(processed[i].data.proof_verify_scope, outcome).toBeUndefined();
      expect(getErrorType(processed[i]), outcome).toBe(errorType);
    }
    expect(processed[3].data).toMatchObject({
      outcome: "rejected",
      reason: "decode_error",
      decision_stage: "decode",
      metadata_status: "malformed",
      started: {missing: "not_reached"},
    });
    expect(processed[3].data.vote).toBeUndefined();
    expect(getErrorType(processed[3])).toBe("decode_error");
    // Its submission to the queue was not seen
    expect(processed[4].data).toMatchObject({
      submitted: {missing: "not_exposed"},
      admission: {outcome: "unknown"},
      outcome: "accepted",
      reason: "none",
      pool_outcome: "already_available",
      pool_reason: "already_covered",
      usable: {missing: "not_applicable"},
    });
  });

  it("times the check of a proof that fails or throws, and gives what the check gave", async () => {
    const verifierError = Error("verifier failed");
    const checks: [() => Promise<boolean>, unknown][] = [
      [async () => false, new AttestationError(GossipAction.REJECT, {code: AttestationErrorCode.INVALID_SIGNATURE})],
      [
        async () => {
          throw verifierError;
        },
        verifierError,
      ],
    ];
    for (const [verify, refusal] of checks) {
      const {signed, bytes} = getAggregate();
      telemetry.aggregateReceived(topic, gossipId, bytes);
      const attempt = telemetry.aggregateAttempt(bytes);
      attempt?.onValidationStart(signed, bytes.length);
      if (refusal === verifierError) {
        await expect(attempt?.timeProofVerify(verify)).rejects.toBe(verifierError);
      } else {
        await expect(attempt?.timeProofVerify(verify)).resolves.toBe(false);
      }
      attempt?.onRefused(refusal);
    }

    expectValid();
    const processed = dataOf(PqEvent.aggregateProcessed);
    expect(processed.map(({outcome}) => outcome)).toEqual(["rejected", "error"]);
    for (const data of processed) {
      expect(data.proof_verify_ns, String(data.outcome)).toMatch(/^[1-9][0-9]*$/);
      expect(data.proof_verify_scope, String(data.outcome)).toBe("caller");
    }
  });

  it("ends the duty of an aggregator with the publish of its aggregate", () => {
    const {signed, bytes} = getAggregate();
    telemetry.committeeDuty(10, 1, 10, 0);
    telemetry.closeCollection(10, 1, 10, 3);
    const publish = telemetry.aggregatePublication(signed);
    publish.requested(topic, bytes);
    publish.returned(5);
    // A second publish is its own record, of a duty that has ended
    const again = telemetry.aggregatePublication(signed);
    again.requested(topic, bytes);
    again.failed(Error("publish failed"));

    expectValid();
    const [first, second] = dataOf(PqEvent.aggregatePublication);
    const completed = dataOf(PqEvent.dutyCompleted);
    const [scheduled] = dataOf(PqEvent.dutyScheduled);
    expect(first).toMatchObject({
      message: {topic, transport: "gossipsub", gossip_message_id: getGossipId(topic, bytes)},
      result: {outcome: "accepted", stage: "network", reason: "none"},
      recipient_count: 5,
      duty: scheduled.duty,
      duty_revision: 0,
      metadata_status: "decoded",
      vote: {slot: 10, committee_index: 1, signers: 3, committee: {missing: "not_exposed"}},
      sizes: {ssz_bytes: bytes.length, proof_bytes: 1234},
    });
    expect(first.closed).toEqual({at: (first.result as {at: unknown}).at, cause: "resolved"});
    expect(second).toMatchObject({result: {outcome: "failed", stage: "network", reason: "other"}});
    expect(second.publication).not.toEqual(first.publication);
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      duty: scheduled.duty,
      kind: "committee",
      slot: 10,
      outcome: "published",
      reason: "none",
      available_signers: 3,
      selected_signers: 3,
      publication: first.publication,
      published_at: first.invoked,
    });
    expect(completed[0].collection_closed).toHaveProperty("mono_ns");
    expect(getErrorType(records.filter((record) => record.event_name === PqEvent.aggregatePublication)[1])).toBe(
      "other"
    );
  });

  it("ends the duty of an aggregator with nothing to publish, if the duty is known", () => {
    telemetry.endCommitteeDuty(10, 0, "no_inputs");
    expect(dataOf(PqEvent.dutyCompleted)).toHaveLength(0);

    telemetry.committeeDuty(10, 0, 10, 0);
    telemetry.committeeDuty(10, 1, 10, 0);
    telemetry.endCommitteeDuty(10, 0, "no_inputs");
    telemetry.endCommitteeDuty(10, 0, "suppressed");
    telemetry.closeCollection(10, 1, 10, 3);
    telemetry.endCommitteeDuty(10, 1, "suppressed");

    expectValid();
    expect(dataOf(PqEvent.dutyCompleted)).toMatchObject([
      {outcome: "no_inputs", reason: "no_inputs", collection_closed: {missing: "not_reached"}},
      {outcome: "suppressed", reason: "already_covered", selected_signers: 3},
    ]);
    // An aggregate with zero recipients, of a publish with no duty of this node
    const {signed, bytes} = getAggregate();
    signed.message.aggregate.data.slot = 11;
    const publish = telemetry.aggregatePublication(signed);
    publish.requested(topic, bytes);
    publish.returned(0);
    expectValid();
    const [published] = dataOf(PqEvent.aggregatePublication);
    expect(published).toMatchObject({
      result: {outcome: "accepted", reason: "accepted_zero_recipients"},
      recipient_count: 0,
    });
    expect(published.duty).toBeUndefined();
    expect(dataOf(PqEvent.dutyCompleted)).toHaveLength(2);
  });

  function getWaggleAggregate(): {signed: izar.SignedPqAggregate; id: izar.AggregateId} {
    const {signed: gossipSigned} = getAggregate();
    const signed = ssz.izar.SignedPqAggregate.defaultValue();
    signed.signedAggregateHeader.message.aggregatorIndex = 7;
    signed.signedAggregateHeader.message.aggregate = gossipSigned.message.aggregate;
    signed.proof = gossipSigned.message.proof;
    const header = signed.signedAggregateHeader.message;
    const id = {
      headerRoot: ssz.izar.AggregateHeader.hashTreeRoot(header),
      slot: header.aggregate.data.slot,
      aggregatorIndex: header.aggregatorIndex,
    };
    return {signed, id};
  }

  it("records waggle aggregate publication and completes the committee duty", () => {
    const {signed, id} = getWaggleAggregate();
    telemetry.committeeDuty(10, 1, 10, 0);
    telemetry.closeCollection(10, 1, 10, 3);

    const pub = telemetry.waggleAggregatePublication(signed);
    const invoked = captureRawTimePoint();
    const acceptedAt = {unixNs: invoked.unixNs + 1_000_000n, monoNs: invoked.monoNs + 1_000_000n};
    pub?.({outcome: "accepted", invoked, at: acceptedAt});

    const noTopic = telemetry.waggleAggregatePublication(signed);
    noTopic?.({outcome: "no_topic", at: captureRawTimePoint()});

    const encodeFail = telemetry.waggleAggregatePublication(signed);
    encodeFail?.("encode_error");

    const netFail = telemetry.waggleAggregatePublication(signed);
    netFail?.("network_error");

    expectValid();
    const pubs = records.filter((record) => record.event_name === PqEvent.aggregatePublication);
    expect(pubs).toHaveLength(4);
    const [scheduled] = dataOf(PqEvent.dutyScheduled);
    const completed = dataOf(PqEvent.dutyCompleted);

    expect(pubs[0].data).toMatchObject({
      message: {
        topic: waggleTopicAtBoundary(config, config.getForkBoundaryAtEpoch(computeEpochAtSlot(10))),
        transport: "waggle",
        woof_header_root: toRootHex(id.headerRoot),
        slot: 10,
        aggregator_index: 7,
      },
      duty: scheduled.duty,
      duty_revision: 0,
      origin_dispatch: {missing: "not_exposed"},
      result: {outcome: "accepted", stage: "network", reason: "none"},
      metadata_status: "decoded",
      vote: {slot: 10, committee_index: 1, signers: 3, committee: {missing: "not_exposed"}},
      sizes: {
        ssz_bytes: {missing: "not_exposed"},
        compressed_payload_bytes: {missing: "not_exposed"},
        proof_bytes: 1234,
      },
      closed: {cause: "resolved"},
    });
    expect(pubs[0].data.handoff).toHaveProperty("mono_ns");
    expect(pubs[0].data.invoked).toHaveProperty("mono_ns");
    expect(getErrorType(pubs[0])).toBeNull();

    expect(pubs[1].data).toMatchObject({
      invoked: {missing: "not_reached"},
      origin_dispatch: {missing: "not_reached"},
      result: {outcome: "failed", stage: "local", reason: "no_topic"},
    });
    expect(getErrorType(pubs[1])).toBe("no_topic");

    expect(pubs[2].data).toMatchObject({
      invoked: {missing: "not_reached"},
      origin_dispatch: {missing: "not_reached"},
      result: {outcome: "failed", stage: "local", reason: "encode_error"},
    });
    expect(getErrorType(pubs[2])).toBe("encode_error");

    expect(pubs[3].data).toMatchObject({
      invoked: {missing: "not_exposed"},
      origin_dispatch: {missing: "not_exposed"},
      result: {outcome: "failed", stage: "network", reason: "other"},
    });
    expect(getErrorType(pubs[3])).toBe("other");

    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      duty: scheduled.duty,
      kind: "committee",
      slot: 10,
      outcome: "published",
      reason: "none",
      publication: pubs[0].data.publication,
      published_at: pubs[0].data.invoked,
    });
  });

  it("records waggle aggregate receipt, inline processing, progress, and proposal reuse", () => {
    const {signed, id} = getWaggleAggregate();
    const {message} = signed.signedAggregateHeader;
    const headerReady = captureRawTimePoint();
    const firstValidPiece = {unixNs: headerReady.unixNs + 1_000_000n, monoNs: headerReady.monoNs + 1_000_000n};
    const reconstructionReady = {
      unixNs: firstValidPiece.unixNs + 63_000_000n,
      monoNs: firstValidPiece.monoNs + 63_000_000n,
    };
    const pieceOffsetsUs = Array.from({length: TOTAL_PROOF_CHUNKS}, (_, i) => i * 1000);
    const waggleMsg = {
      topic,
      transport: "waggle" as const,
      woof_header_root: toRootHex(id.headerRoot),
      slot: 10,
      aggregator_index: 7,
    };

    const attempt = telemetry.waggleAggregateReceived(topic, {
      id,
      trackingId: "waggle-track-1",
      reconstructionReady,
      progress: {headerReady, firstValidPiece, pieceOffsetsUs},
    });
    attempt?.onValidationStart({aggregate: message.aggregate, proof: signed.proof}, null);
    attempt?.onValidated(10);
    attempt?.onPool(InsertOutcome.NewData);

    const parentRoot = `0x${"cd".repeat(32)}`;
    telemetry.proposalSelected(11, parentRoot, {
      attestations: [message.aggregate],
      proof: signed.proof,
      source: "prepared",
    });
    const blockPub = telemetry.proposalPublication(11);
    blockPub?.requested(topic, new Uint8Array(8));
    blockPub?.returned(2);

    const malformedAttempt = telemetry.waggleAggregateReceived(topic, {
      id,
      trackingId: "waggle-track-2",
      reconstructionReady,
    });
    malformedAttempt?.onMalformed();

    expectValid();
    const [received] = dataOf(PqEvent.aggregateReceived);
    const [processed, malformed] = dataOf(PqEvent.aggregateProcessed);
    const [proposalDuty] = dataOf(PqEvent.dutyCompleted);

    expect(received).toMatchObject({
      message: waggleMsg,
      tracking: {id: "waggle-track-1"},
      waggle_progress: {format: "woof_all_64_v1", piece_offsets_us: pieceOffsetsUs},
    });
    expect(received.reconstruction_ready).toHaveProperty("mono_ns");
    expect(processed).toMatchObject({
      message: waggleMsg,
      attempt: received.attempt,
      receipt_attempt: received.attempt,
      submitted: {missing: "not_applicable"},
      admission: {outcome: "not_applicable"},
      outcome: "accepted",
      decision_stage: "validation",
      reason: "none",
      pool_outcome: "inserted",
      metadata_status: "decoded",
      vote: {slot: 10, committee_index: 1, signers: 3, committee: {members: 10, state_root: {missing: "not_exposed"}}},
      sizes: {
        ssz_bytes: {missing: "not_exposed"},
        compressed_payload_bytes: {missing: "not_exposed"},
        proof_bytes: 1234,
      },
    });
    expect(malformed).toMatchObject({
      submitted: {missing: "not_applicable"},
      admission: {outcome: "not_applicable"},
      outcome: "rejected",
      decision_stage: "decode",
      reason: "decode_error",
      metadata_status: "malformed",
    });
    expect(proposalDuty).toMatchObject({
      kind: "proposal",
      slot: 11,
      outcome: "published",
      selected_operations: [],
      reused_messages: [waggleMsg],
    });
  });

  it("records waggle incomplete receive outcomes and derives error.type", () => {
    const {id} = getWaggleAggregate();
    const t0 = captureRawTimePoint();
    const t1 = {unixNs: t0.unixNs + 5_000_000n, monoNs: t0.monoNs + 5_000_000n};
    const partialOffsets = Array.from({length: TOTAL_PROOF_CHUNKS}, (_, i) => (i === 0 ? 0 : WAGGLE_PIECE_MISSING));

    telemetry.waggleAggregateIncomplete({
      topic,
      id,
      trackingId: "waggle-track-10",
      terminal: t1,
      outcome: "failed",
      reason: "assembly_error",
      reconstructionReady: t0,
      progress: {
        headerReady: t0,
        firstValidPiece: t0,
        pieceOffsetsUs: Array.from({length: TOTAL_PROOF_CHUNKS}, () => 0),
      },
    });
    telemetry.waggleAggregateIncomplete({
      topic,
      id,
      trackingId: "waggle-track-11",
      terminal: t1,
      outcome: "expired",
      reason: "timeout",
      reconstructionReady: null,
      progress: {headerReady: t0, firstValidPiece: t0, pieceOffsetsUs: partialOffsets},
    });
    telemetry.waggleAggregateIncomplete({
      topic,
      id,
      trackingId: "waggle-track-12",
      terminal: t1,
      outcome: "cancelled",
      reason: "cancelled",
      reconstructionReady: null,
    });

    expectValid();
    const incomplete = records.filter((record) => record.event_name === PqEvent.aggregateReceiveIncomplete);
    expect(incomplete).toHaveLength(3);
    expect(incomplete[0].data).toMatchObject({
      outcome: "failed",
      reason: "assembly_error",
      tracking: {id: "waggle-track-10"},
    });
    expect(incomplete[0].data.reconstruction_ready).toHaveProperty("mono_ns");
    expect(getErrorType(incomplete[0])).toBe("assembly_error");

    expect(incomplete[1].data).toMatchObject({
      outcome: "expired",
      reason: "timeout",
      reconstruction_ready: {missing: "not_reached"},
      waggle_progress: {format: "woof_all_64_v1", piece_offsets_us: partialOffsets},
    });
    expect(getErrorType(incomplete[1])).toBe("timeout");

    expect(incomplete[2].data).toMatchObject({
      outcome: "cancelled",
      reason: "cancelled",
      reconstruction_ready: {missing: "not_reached"},
    });
    expect(getErrorType(incomplete[2])).toBeNull();
  });

  it("ends the duty of a proposer with what it picked, or with its block", async () => {
    const parentRoot = `0x${"cd".repeat(32)}`;
    const {signed, bytes} = getAggregate();
    const attestations = [signed.message.aggregate, {...signed.message.aggregate}];

    telemetry.proposalSelected(20, parentRoot, {attestations: [], proof: new Uint8Array(0), source: "empty"});
    expect(telemetry.proposalPublication(20)).toBeUndefined();
    telemetry.proposalSelected(21, parentRoot, {attestations: [], proof: new Uint8Array(0), source: "late"});

    // A proof this node merged
    const merged = await telemetry
      .mergePlan(22, [10])
      .call(2, 0, 1)
      .run("proposal", async () => ({proof: new Uint8Array(30)}));
    telemetry.proposalSelected(22, parentRoot, {attestations, proof: merged.proof, source: "prepared"});
    expect(dataOf(PqEvent.dutyCompleted)).toHaveLength(2);
    const publish = telemetry.proposalPublication(22);
    publish?.requested(topic, bytes);
    publish?.returned(3);
    expect(telemetry.proposalPublication(22)).toBeUndefined();

    // An aggregate from gossip, taken as it is
    telemetry.aggregateReceived(topic, gossipId, bytes);
    telemetry.aggregateAttempt(bytes)?.onValidationStart(signed, bytes.length);
    telemetry.aggregateAttempt(bytes)?.onValidated(10);
    telemetry.aggregateAttempt(bytes)?.onPool(InsertOutcome.Aggregated);
    telemetry.proposalSelected(23, parentRoot, {attestations, proof: signed.message.proof, source: "prepared"});
    const failing = telemetry.proposalPublication(23);
    failing?.requested(topic, bytes);
    failing?.failed(Error("publish failed"));
    // A block of a slot whose attestations were not picked here
    expect(telemetry.proposalPublication(24)).toBeUndefined();

    expectValid();
    const [empty, unavailable, published, failed] = dataOf(PqEvent.dutyCompleted);
    const operation = dataOf(PqEvent.operationCompleted)[0].operation;
    expect(empty).toMatchObject({
      kind: "proposal",
      slot: 20,
      outcome: "empty",
      reason: "no_inputs",
      parent_root: parentRoot,
      selected_operations: [],
      reused_messages: [],
      attestation_records: 0,
      claims_by_slot: [],
    });
    expect(unavailable).toMatchObject({slot: 21, outcome: "unavailable", reason: "deadline"});
    expect(published).toMatchObject({
      slot: 22,
      outcome: "published",
      reason: "none",
      selected_operations: [operation],
      reused_messages: [],
      attestation_records: 2,
      claims_by_slot: [{slot: 10, claims: 6}],
    });
    expect(published.published_at).toHaveProperty("mono_ns");
    expect(failed).toMatchObject({
      slot: 23,
      outcome: "failed",
      reason: "other",
      selected_operations: [],
      reused_messages: [{topic, transport: "gossipsub", gossip_message_id: gossipId}],
    });
  });

  it("records the traffic of a topic by the window, timed at the close of the window", () => {
    const topic = "/eth2/01020304/beacon_aggregate_and_proof/ssz_snappy";
    const startMonoNs = process.hrtime.bigint();
    const counts = new Array<number>(40).fill(0);
    counts.splice(8, 4, 180_000, 1, 720_000, 4);
    telemetry.aggregateTraffic({windows: [{topic, startMonoNs, counts}], lostWindows: 2});

    expect(records.map((record) => record.event_name)).toEqual([PqEvent.context, PqEvent.aggregateTraffic]);
    expectValid();
    const {data, timestamp_unix_ns} = records[1];
    const windowStart = data.window_start as {unix_ns: string; mono_ns: string};
    const buckets = data.buckets as unknown[];
    expect(data).toMatchObject({
      topic,
      bucket_ns: "100000000",
      rx_scope: {payload_encoding: "compressed", copy_basis: "all_received_copies"},
      tx_scope: {payload_encoding: "compressed", copy_basis: "per_recipient"},
    });
    expect(buckets).toHaveLength(10);
    expect(buckets[2]).toEqual({
      rx: {payload_bytes: 180_000, message_copies: 1},
      tx: {payload_bytes: 720_000, message_copies: 4},
    });
    expect(buckets[3]).toEqual({
      rx: {payload_bytes: 0, message_copies: 0},
      tx: {payload_bytes: 0, message_copies: 0},
    });

    // A second after its start, both labelled on the one mapping from the monotonic clock the windows have
    expect(BigInt(timestamp_unix_ns) - BigInt(windowStart.unix_ns)).toBe(1_000_000_000n);
    expect(telemetry.timeAt(startMonoNs)).toMatchObject(windowStart);
    const later = telemetry.timeAt(startMonoNs + 5_000_000_000n);
    expect(BigInt(later.unix_ns) - BigInt(later.mono_ns)).toBe(
      BigInt(windowStart.unix_ns) - BigInt(windowStart.mono_ns)
    );
    expect(BigInt(telemetry.now().mono_ns)).toBeGreaterThan(BigInt(windowStart.mono_ns));

    expect(counters.counts.get(`generated ${PqEvent.aggregateTraffic}`)).toBe(1);
    expect(counters.counts.get(`lost ${PqEvent.aggregateTraffic} capacity`)).toBe(2);
  });

  it("derives the message id gossipsub gives a message", () => {
    const aggregateTopic = stringifyGossipTopic(config, {
      type: GossipType.beacon_aggregate_and_proof,
      boundary: config.getForkBoundaryAtEpoch(0),
    });
    const {bytes} = getAggregate();
    const msgId = msgIdFn(new GossipTopicCache(config), {type: "unsigned", topic: aggregateTopic, data: bytes});
    expect(getGossipId(aggregateTopic, bytes)).toBe(msgIdToStrFn(msgId));
  });

  it("maps a record to log attributes without flattening its structures", () => {
    const attributes = toLogAttributes(records[0]);
    expect(attributes["eth.telemetry.schema_version"]).toBe("eth.telemetry/0.6");
    expect(attributes["eth.telemetry.event_seq"]).toBe(0);
    expect(attributes["pq.network"]).toBe(config.CONFIG_NAME);
    expect(attributes["pq.proof_parameters"]).toEqual({log_inverse_rate: 2});
    expect(attributes["error.type"]).toBeUndefined();
    expect(attributes["pq.data"]).toBeUndefined();
  });

  it("exports a record with its event name and a display string as its body", async () => {
    const exported: ReadableLogRecord[] = [];
    const exporter = new OtlpPqTelemetryExporter(
      {nodeId: "lodestar-1", serviceName: "lodestar-bn", protocol: "grpc", resourceAttributes: {}},
      "process-1",
      null,
      testLogger(),
      {
        export: (logs, done) => {
          exported.push(...logs);
          done({code: 0});
        },
        shutdown: async () => {},
        forceFlush: async () => {},
      }
    );
    exporter.export(records[0]);
    await exporter.close();
    expect(exported).toHaveLength(1);
    expect(exported[0]).toMatchObject({eventName: PqEvent.context, body: PqEvent.context});
  });
});

describe("readOtlpEnv", () => {
  it("takes the node id and the protocol from the standard variables", () => {
    expect(
      readOtlpEnv({
        OTEL_RESOURCE_ATTRIBUTES: "eth.node.id=lodestar-1,deployment.environment=pq%2Ddevnet",
        OTEL_EXPORTER_OTLP_PROTOCOL: "grpc",
        OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/protobuf",
      })
    ).toEqual({
      nodeId: "lodestar-1",
      serviceName: "lodestar-bn",
      protocol: "http/protobuf",
      resourceAttributes: {"eth.node.id": "lodestar-1", "deployment.environment": "pq-devnet"},
    });
    expect(readOtlpEnv({OTEL_RESOURCE_ATTRIBUTES: "eth.node.id=a", OTEL_SERVICE_NAME: "bn"})).toMatchObject({
      protocol: "grpc",
      serviceName: "bn",
    });
  });

  it("refuses a configuration it cannot export with", () => {
    expect(() => readOtlpEnv({})).toThrow("eth.node.id");
    expect(() =>
      readOtlpEnv({OTEL_RESOURCE_ATTRIBUTES: "eth.node.id=a", OTEL_EXPORTER_OTLP_PROTOCOL: "http/json"})
    ).toThrow("Unsupported OTLP logs protocol");
  });
});
