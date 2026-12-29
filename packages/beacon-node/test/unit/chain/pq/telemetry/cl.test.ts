import fs from "node:fs";
import Ajv2020Pkg from "ajv/dist/2020.js";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig, defaultChainConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {BUILDER_INDEX_SELF_BUILD} from "@lodestar/params";
import {izar, ssz} from "@lodestar/types";
import {ErrorAborted, TimeoutError, sleep, toRootHex} from "@lodestar/utils";
import type {IBlockInput} from "../../../../../src/chain/blocks/blockInput/index.js";
import {PayloadError, PayloadErrorCode} from "../../../../../src/chain/blocks/importExecutionPayload.js";
import type {PayloadEnvelopeInput} from "../../../../../src/chain/blocks/payloadEnvelopeInput/payloadEnvelopeInput.js";
import {
  BlockError,
  BlockErrorCode,
  BlockGossipError,
  ExecutionPayloadEnvelopeError,
  ExecutionPayloadEnvelopeErrorCode,
  GossipAction,
} from "../../../../../src/chain/errors/index.js";
import {
  ClEvent,
  ClGossipAttempt,
  ClTelemetry,
  GossipPublishObservation,
  PqTelemetryExporter,
  PqTelemetryMetrics,
  RecordData,
  TelemetryEvent,
  TelemetryRecord,
  TelemetrySession,
  getBlockObject,
  getEnvelopeObject,
  getErrorType,
  toLogAttributes,
} from "../../../../../src/chain/pq/telemetry/index.js";
import {ExecutionPayloadStatus} from "../../../../../src/execution/engine/interface.js";
import {QueueError, QueueErrorCode} from "../../../../../src/util/queue/index.js";

// The schema of ethDreamer/pq-measurement-spec at fbd01887e8869c4a4c8415082b25b15324648a5e
const schemaPath = new URL("../../../../fixtures/pqTelemetry/cl.schema.json", import.meta.url);
const ajv = new Ajv2020Pkg.default({allErrors: true, strict: false});
ajv.addFormat("uuid", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const validate = ajv.compile(JSON.parse(fs.readFileSync(schemaPath, "utf8")));

// Blocks are measured from gloas on, which begins at slot 32
const config = createBeaconConfig(
  {
    ...defaultChainConfig,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
    GLOAS_FORK_EPOCH: 1,
  },
  Buffer.alloc(32, 0x01)
);

const BLOCK_TOPIC = "/eth2/01020304/beacon_block/ssz_snappy";
const ENVELOPE_TOPIC = "/eth2/01020304/execution_payload/ssz_snappy";
const GOSSIP_ID = `0x${"ab".repeat(20)}`;
const BLOCK_ROOT = `0x${"11".repeat(32)}`;
// Short, so that what closes two slots late does so within a test
const SLOT_DURATION_MS = 10;

class Counters implements PqTelemetryMetrics {
  readonly counts = new Map<string, number>();
  readonly generated = {
    inc: (labels: {event: TelemetryEvent}, value = 1) => this.add(`generated ${labels.event}`, value),
  };
  readonly dropped = {
    inc: (labels: {event: TelemetryEvent | "unknown"; reason: string}, value = 1) =>
      this.add(`dropped ${labels.event} ${labels.reason}`, value),
  };
  readonly exportErrors = {inc: (value = 1) => this.add("exportErrors", value)};
  readonly hookFailures = {
    inc: (labels: {hook: string}, value = 1) => this.add(`hook failures ${labels.hook}`, value),
  };
  readonly rejectedSubmissions = {
    inc: (labels: {event: TelemetryEvent | "unknown"}, value = 1) => this.add(`rejected ${labels.event}`, value),
  };
  readonly observationLosses = {
    inc: (labels: {event: TelemetryEvent; reason: string}, value = 1) =>
      this.add(`lost ${labels.event} ${labels.reason}`, value),
  };

  private add(key: string, value: number): void {
    this.counts.set(key, (this.counts.get(key) ?? 0) + value);
  }
}

/** What the network thread observes of a publish, its clocks read now */
function getObservation(msgId: string | null): GossipPublishObservation {
  const invoked = {unixMs: Date.now(), hrtimeNs: process.hrtime.bigint()};
  return {msgId, invoked, returned: {unixMs: Date.now(), hrtimeNs: process.hrtime.bigint()}};
}

function getBlock(slot: number, proposerIndex: number): izar.SignedBeaconBlock {
  const block = ssz.izar.SignedBeaconBlock.defaultValue();
  block.message.slot = slot;
  block.message.proposerIndex = proposerIndex;
  return block;
}

function getEnvelope(slot: number, builderIndex: number): izar.SignedExecutionPayloadEnvelope {
  const envelope = ssz.izar.SignedExecutionPayloadEnvelope.defaultValue();
  envelope.message.payload.slotNumber = slot;
  envelope.message.payload.blockHash = Buffer.alloc(32, 0x22);
  envelope.message.beaconBlockRoot = Buffer.alloc(32, 0x11);
  envelope.message.builderIndex = builderIndex;
  return envelope;
}

describe("ClTelemetry", () => {
  let records: TelemetryRecord[];
  let counters: Counters;
  let session: TelemetrySession;
  let cl: ClTelemetry;

  let receiverSlot: number;
  /** A session and its family, which a test can start again under fake timers */
  function start(): void {
    receiverSlot = 0;
    records = [];
    counters = new Counters();
    const exporter: PqTelemetryExporter = {export: (record) => void records.push(record), close: async () => {}};
    session = new TelemetrySession(
      {nodeId: "lodestar-1", serviceName: "lodestar-bn"},
      () => exporter,
      counters,
      testLogger()
    );
    cl = new ClTelemetry(
      config,
      {
        deploymentRef: "run-1/nodes.json",
        clientCommit: "v0/abcdef",
        genesisTime: 1_800_000_000,
        slotDurationMs: SLOT_DURATION_MS,
        getCurrentSlot: () => receiverSlot,
      },
      session
    );
  }
  beforeEach(() => {
    start();
    return async () => session.close();
  });

  function expectValid(): void {
    for (const record of records) {
      const valid = validate(JSON.parse(JSON.stringify(record)));
      expect(valid, `${record.event_name}: ${JSON.stringify(validate.errors)}`).toBe(true);
      expect(record.context_id).toBe("cl-context-1");
    }
    expect(records.map((record) => record.event_seq)).toEqual(records.map((_, i) => i));
  }

  function dataOf(event: ClEvent): RecordData[] {
    return records.filter((record) => record.event_name === event).map((record) => record.data);
  }

  function monoOf(point: unknown): bigint {
    return BigInt((point as {mono_ns: string}).mono_ns);
  }

  it("starts with its context, and its counters at zero", () => {
    expect(records.map((record) => record.event_name)).toEqual([ClEvent.context]);
    expectValid();

    const [context] = dataOf(ClEvent.context);
    expect(context.chain).toEqual({
      genesis_validators_root: `0x${"01".repeat(32)}`,
      genesis_time_unix_seconds: 1_800_000_000,
      slot_duration_ns: "10000000",
    });
    expect(context.clock).toMatchObject({source_process_id: session.processId, wall_resolution_ns: "1000000"});
    expect(context.deployment_ref).toBe("run-1/nodes.json");
    const coverage = context.coverage as {object_kind: string; receive_sources: string[]; hooks: RecordData}[];
    expect(coverage.map((kind) => kind.object_kind)).toEqual(["beacon_block", "execution_payload_envelope"]);
    for (const kind of coverage) expect(kind.receive_sources).toEqual(["gossip"]);
    expect(coverage[0].hooks.payload_available).toMatchObject({status: "not_applicable"});
    expect(coverage[1].hooks.execution_validation).toMatchObject({status: "available"});

    expect(counters.counts.get(`generated ${ClEvent.context}`)).toBe(1);
    for (const event of [
      ClEvent.objectPublication,
      ClEvent.objectReceived,
      ClEvent.objectProcessed,
      ClEvent.objectStage,
    ]) {
      expect(counters.counts.get(`generated ${event}`), event).toBe(0);
      expect(counters.counts.get(`dropped ${event} queue_full`), event).toBe(0);
    }
    for (const loss of [
      `${ClEvent.objectReceived} capacity`,
      `${ClEvent.objectReceived} withheld`,
      `${ClEvent.objectProcessed} capacity`,
      `${ClEvent.objectPublication} capacity`,
    ]) {
      expect(counters.counts.get(`lost ${loss}`), loss).toBe(0);
    }
  });

  it("declares no execution results without an execution client, and records none", async () => {
    for (const executionEngineMode of ["mock", "disabled"] as const) {
      records = [];
      const engineless = new TelemetrySession(
        {nodeId: "lodestar-1", serviceName: "lodestar-bn"},
        () => ({export: (record) => void records.push(record), close: async () => {}}),
        null,
        testLogger()
      );
      const mocked = new ClTelemetry(
        config,
        {
          deploymentRef: "run-1/nodes.json",
          clientCommit: "v0/abcdef",
          genesisTime: 1_800_000_000,
          slotDurationMs: SLOT_DURATION_MS,
          getCurrentSlot: () => 0,
          executionEngineMode,
        },
        engineless
      );
      const answered = Promise.resolve({status: ExecutionPayloadStatus.VALID});
      mocked.envelopeExecution(getEnvelope(80, 5), answered);
      await answered;
      await engineless.close();

      expectValid();
      expect(records.map((record) => record.event_name)).toEqual([ClEvent.context]);
      const [, envelope] = dataOf(ClEvent.context)[0].coverage as {hooks: RecordData}[];
      expect(envelope.hooks.execution_validation, executionEngineMode).toMatchObject({status: "not_applicable"});
    }
  });

  it("reads both clocks where a point is made", () => {
    const before = BigInt(Date.now()) * 1_000_000n;
    const point = cl.now();
    const after = BigInt(Date.now()) * 1_000_000n;
    expect(BigInt(point.unix_ns) >= before && BigInt(point.unix_ns) <= after).toBe(true);
    expect(monoOf(cl.now()) >= monoOf(point)).toBe(true);
  });

  it("reads the wall clock and the monotonic clock at every point, and derives neither", () => {
    const realNow = Date.now;
    try {
      const first = cl.now();
      // A step of the wall clock back by an hour
      const steppedMs = realNow() - 3_600_000;
      Date.now = () => steppedMs;
      const second = cl.now();
      expect(second.unix_ns).toBe(String(BigInt(steppedMs) * 1_000_000n));
      expect(BigInt(second.unix_ns)).toBeLessThan(BigInt(first.unix_ns));
      expect(BigInt(second.mono_ns)).toBeGreaterThan(BigInt(first.mono_ns));

      cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, new Uint8Array(8));
      const {data, timestamp_unix_ns} = records[1];
      expect(timestamp_unix_ns).toBe(second.unix_ns);
      expect((data.received as {unix_ns: string}).unix_ns).toBe(second.unix_ns);
    } finally {
      Date.now = realNow;
    }
    expectValid();
  });

  it("records the publication of a block this node produced, and of one it was only handed", () => {
    const produced = getBlock(40, 7);
    cl.noteSubmission(produced, BLOCK_ROOT, true);
    expect(cl.relatedAttempt(produced)).toEqual({missing: "not_applicable"});
    const publish = cl.blockPublication(produced);
    publish.requested(BLOCK_TOPIC, new Uint8Array(4));
    const observation = getObservation(GOSSIP_ID);
    publish.returned(3, observation);
    // What comes of a publication is told once
    publish.failed(Error("late"));

    const handed = getBlock(41, 8);
    cl.noteSubmission(handed, BLOCK_ROOT, false);
    // It has a delivery of its own, to a process this node does not see
    expect(cl.relatedAttempt(handed)).toEqual({missing: "not_exposed"});
    const publishHanded = cl.blockPublication(handed);
    publishHanded.requested(BLOCK_TOPIC, new Uint8Array(4));
    publishHanded.returned(0, getObservation(null));
    cl.blockImported(handed, BLOCK_ROOT);
    cl.blockImported(produced, BLOCK_ROOT);

    const publishUnknown = cl.blockPublication(getBlock(42, 9));
    publishUnknown.requested(BLOCK_TOPIC, new Uint8Array(4));
    publishUnknown.returned(1);

    expectValid();
    expect(dataOf(ClEvent.objectStage)).toMatchObject([
      {related_receipt: {missing: "not_exposed"}, related_attempt: {missing: "not_exposed"}},
      {related_receipt: {missing: "not_applicable"}, related_attempt: {missing: "not_applicable"}},
    ]);
    const [first, second, third] = dataOf(ClEvent.objectPublication);
    expect(dataOf(ClEvent.objectPublication)).toHaveLength(3);
    expect(first).toMatchObject({
      object_kind: "beacon_block",
      object: {kind: "beacon_block", slot: 40, beacon_block_root: BLOCK_ROOT, proposer_index: 7},
      message: {topic: BLOCK_TOPIC, gossip_id: GOSSIP_ID},
      role: "originator",
      origin: {basis: "local_duty", reference: "proposal:40"},
      result: {outcome: "accepted", stage: "network", reason: "none"},
    });
    const result = first.result as {at: unknown};
    const closed = first.closed as {at: unknown};
    expect(first.invoked).toEqual(session.pointOf(observation.invoked));
    expect(result.at).toEqual(session.pointOf(observation.returned));
    expect(first.closed).toMatchObject({cause: "resolved"});
    expect(records.find((record) => record.data === first)?.timestamp_unix_ns).toBe(
      (closed.at as {unix_ns: string}).unix_ns
    );
    expect(monoOf(first.handoff) <= monoOf(first.invoked)).toBe(true);
    expect(monoOf(first.invoked) <= monoOf(result.at)).toBe(true);
    expect(monoOf(result.at) <= monoOf(closed.at)).toBe(true);
    expect(second).toMatchObject({
      message: {missing: "not_exposed"},
      role: "api_submission",
      origin: {basis: "unknown"},
      result: {outcome: "accepted", reason: "accepted_zero_recipients"},
    });
    expect(third).toMatchObject({
      role: "unknown",
      origin: {basis: "unknown"},
      object: {beacon_block_root: {missing: "not_exposed"}},
    });
    expect(first.publication).not.toEqual(second.publication);
  });

  it("records no publication or import of a block of a slot before gloas", () => {
    for (const block of [getBlock(31, 1), getBlock(32, 1)]) {
      const input = {blockRootHex: BLOCK_ROOT, getBlock: () => block} as unknown as IBlockInput;
      const publication = cl.blockPublication(block);
      publication.requested(BLOCK_TOPIC, new Uint8Array());
      publication.returned(1, getObservation(GOSSIP_ID));
      cl.blockImported(block, BLOCK_ROOT);
      cl.blocksNotImported([input], Error("x"), () => false);
    }

    expectValid();
    const slotOf = (data: RecordData): unknown => (data.object as {slot: number}).slot;
    expect(dataOf(ClEvent.objectPublication).map(slotOf)).toEqual([32]);
    expect(dataOf(ClEvent.objectStage).map(slotOf)).toEqual([32, 32]);
  });

  it("records a publication that fails by what it failed at", () => {
    const envelope = getEnvelope(50, BUILDER_INDEX_SELF_BUILD);
    cl.noteSubmission(envelope, null, true);

    cl.envelopePublication(envelope).failed(Error("cannot serialize"));

    const noPeers = cl.envelopePublication(envelope);
    noPeers.requested(ENVELOPE_TOPIC, new Uint8Array(4));
    const clocks = getObservation(null);
    noPeers.failed(Error("PublishError.NoPeersSubscribedToTopic"), clocks);

    const duplicate = cl.envelopePublication(envelope);
    duplicate.requested(ENVELOPE_TOPIC, new Uint8Array(4));
    duplicate.failed(Error("PublishError.Duplicate"), getObservation(null));

    const other = cl.envelopePublication(envelope);
    other.requested(ENVELOPE_TOPIC, new Uint8Array(4));
    other.failed("not an error", getObservation(null));

    // The hop to the network thread failed, gossipsub's publish may not have been called
    const hop = cl.envelopePublication(envelope);
    hop.requested(ENVELOPE_TOPIC, new Uint8Array(4));
    hop.failed(Error("worker terminated"));

    expectValid();
    const published = dataOf(ClEvent.objectPublication);
    expect(published.map(({result}) => result)).toMatchObject([
      {outcome: "failed", stage: "local", reason: "encode_error"},
      {outcome: "failed", stage: "network", reason: "no_peers"},
      {outcome: "duplicate_suppressed", stage: "network", reason: "duplicate"},
      {outcome: "failed", stage: "network", reason: "other"},
      {outcome: "unknown"},
    ]);
    expect(published[4]).toMatchObject({
      invoked: {missing: "not_exposed"},
      result: {outcome: "unknown"},
      closed: {cause: "interrupted"},
    });
    expect(published[0]).toMatchObject({invoked: {missing: "not_reached"}});
    expect(published[1].invoked).toEqual(session.pointOf(clocks.invoked));
    expect((published[1].result as RecordData).at).toEqual(session.pointOf(clocks.returned));
    expect(monoOf((published[1].result as RecordData).at)).toBeLessThanOrEqual(
      monoOf((published[1].closed as RecordData).at)
    );
    expect(published[3].invoked).toMatchObject({process_id: session.processId});
    for (const publication of published) expect(publication.message).toEqual({missing: "not_exposed"});
    expect(published[0].object).toEqual({
      kind: "execution_payload_envelope",
      slot: 50,
      beacon_block_root: BLOCK_ROOT,
      builder_index: "18446744073709551615",
      execution_block_hash: `0x${"22".repeat(32)}`,
      signed_envelope_root: {missing: "not_exposed"},
    });
    const failed = records.filter((record) => record.event_name === ClEvent.objectPublication);
    expect(failed.map(getErrorType)).toEqual(["encode_error", "no_peers", null, "other", null]);
  });

  it("closes a publication nothing comes of two slots after its handoff", async () => {
    const publish = cl.blockPublication(getBlock(60, 1));
    publish.requested(BLOCK_TOPIC, new Uint8Array(4));
    await sleep(8 * SLOT_DURATION_MS);
    // A result this late is not that of the summary
    publish.returned(1);

    expectValid();
    expect(dataOf(ClEvent.objectPublication)).toHaveLength(1);
    expect(dataOf(ClEvent.objectPublication)[0]).toMatchObject({
      invoked: {missing: "not_exposed"},
      result: {outcome: "pending"},
      closed: {cause: "expired"},
    });
    expect(getErrorType(records[1])).toBeNull();
  });

  it("closes a publication its expiry timer wakes early for only once two slots passed since its handoff", () => {
    const timers: {run: () => void; ms: number}[] = [];
    const base = process.hrtime.bigint();
    let elapsedNs = 0n;
    const hrtime = vi.spyOn(process.hrtime, "bigint").mockImplementation(() => base + elapsedNs);
    const timeout = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number) => {
      timers.push({run, ms});
      return {unref: () => {}};
    }) as unknown as typeof setTimeout);
    const twoSlotsNs = 2n * BigInt(SLOT_DURATION_MS) * 1_000_000n;
    try {
      const publish = cl.blockPublication(getBlock(60, 1));
      publish.requested(BLOCK_TOPIC, new Uint8Array(4));
      expect(timers.map(({ms}) => ms)).toEqual([2 * SLOT_DURATION_MS]);
      elapsedNs = twoSlotsNs - 999_000n;
      timers[0].run();
      expect(dataOf(ClEvent.objectPublication)).toHaveLength(0);
      expect(timers.map(({ms}) => ms)).toEqual([2 * SLOT_DURATION_MS, 1]);
      elapsedNs = twoSlotsNs;
      timers[1].run();
    } finally {
      hrtime.mockRestore();
      timeout.mockRestore();
    }
    expectValid();
    const [publication] = dataOf(ClEvent.objectPublication);
    expect(publication).toMatchObject({result: {outcome: "pending"}, closed: {cause: "expired"}});
    expect(monoOf((publication.closed as RecordData).at) - monoOf(publication.handoff)).toBe(twoSlotsNs);
  });

  it("records a block from gossip: its receipt, what validation made of it, and its import", () => {
    const bytes = new Uint8Array(100);
    const block = getBlock(70, 3);

    cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, bytes);
    expect(records.map((record) => record.event_name)).toEqual([ClEvent.context, ClEvent.objectReceived]);

    const attempt = cl.attempt(bytes);
    attempt?.onSubmitted();
    attempt?.onQueued(null);
    attempt?.onDecodeStart();
    attempt?.onDecoded(() => getBlockObject(block.message, null));
    attempt?.onValidationStart();
    attempt?.onAccepted(block, () => getBlockObject(block.message, BLOCK_ROOT));
    // What follows the first disposition is not another
    attempt?.onRefused(Error("late"));
    cl.blockImported(block, BLOCK_ROOT);

    expectValid();
    const [received] = dataOf(ClEvent.objectReceived);
    const [processed] = dataOf(ClEvent.objectProcessed);
    const [stage] = dataOf(ClEvent.objectStage);
    expect(cl.relatedAttempt(block)).toEqual(processed.attempt);
    const message = {topic: BLOCK_TOPIC, gossip_id: GOSSIP_ID};
    expect(received).toMatchObject({object_kind: "beacon_block", message, source: "gossip"});
    expect(records[1].timestamp_unix_ns).toBe((received.received as {unix_ns: string}).unix_ns);

    expect(dataOf(ClEvent.objectProcessed)).toHaveLength(1);
    expect(processed).toMatchObject({
      receipt: received.receipt,
      object: {kind: "beacon_block", slot: 70, beacon_block_root: BLOCK_ROOT, proposer_index: 3},
      message,
      outcome: "accepted",
      reason: "none",
      admission: {outcome: "accepted"},
      closed: {cause: "resolved"},
      readiness_gaps: {data_availability: "not_applicable", execution: "not_applicable"},
    });
    const points = [
      received.received,
      processed.submitted,
      (processed.admission as {at: unknown}).at,
      processed.decode_started,
      processed.decode_finished,
      processed.validation_started,
      processed.validation_finished,
      (processed.closed as {at: unknown}).at,
    ].map(monoOf);
    expect(points).toEqual([...points].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

    expect(stage).toMatchObject({
      object_kind: "beacon_block",
      object: processed.object,
      message,
      related_receipt: received.receipt,
      related_attempt: processed.attempt,
      stage: "import",
      outcome: "success",
      reason: "none",
    });
  });

  it("carries the refs of an attempt to the results of its object when it is accepted after its summary closed", async () => {
    const expired = getBlock(70, 3);
    const late = new Uint8Array(100);
    cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, late);
    await sleep(4 * SLOT_DURATION_MS);
    cl.attempt(late)?.onAccepted(expired, () => getBlockObject(expired.message, BLOCK_ROOT));
    cl.blockImported(expired, BLOCK_ROOT);

    // Without room for its summary, an attempt has its receipt only
    while (session.takeSummarySlot());
    const untracked = getBlock(71, 3);
    const bytes = new Uint8Array(100);
    cl.received("beacon_block", BLOCK_TOPIC, `0x${"cd".repeat(20)}`, bytes);
    cl.attempt(bytes)?.onAccepted(untracked, () => getBlockObject(untracked.message, BLOCK_ROOT));
    cl.blockImported(untracked, BLOCK_ROOT);

    expectValid();
    const [first, second] = dataOf(ClEvent.objectReceived);
    const [processed] = dataOf(ClEvent.objectProcessed);
    expect(processed).toMatchObject({outcome: "unknown", closed: {cause: "expired"}});
    expect(dataOf(ClEvent.objectProcessed)).toHaveLength(1);
    expect(dataOf(ClEvent.objectStage)).toMatchObject([
      {related_receipt: first.receipt, related_attempt: processed.attempt},
      {related_receipt: second.receipt, related_attempt: {missing: "not_exposed"}},
    ]);
  });

  it("times a receipt and begins its attempt by the clocks read where gossipsub delivered it", () => {
    const bytes = new Uint8Array(100);
    const at = {unixMs: 1_800_000_000_123, hrtimeNs: process.hrtime.bigint()};
    cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, bytes, at);
    cl.attempt(bytes)?.onGated("ignored", "other");
    expectValid();
    const [received] = dataOf(ClEvent.objectReceived);
    expect(received.received).toEqual(session.pointOf(at));
    expect(records[1].timestamp_unix_ns).toBe("1800000000123000000");
    const [processed] = dataOf(ClEvent.objectProcessed);
    expect(monoOf((processed.closed as {at: unknown}).at)).toBeGreaterThanOrEqual(monoOf(received.received));
  });

  it("closes a message that is refused by how it was refused", () => {
    const refusals: [unknown, string, string][] = [
      [
        new BlockGossipError(GossipAction.REJECT, {
          code: BlockErrorCode.PROPOSAL_SIGNATURE_INVALID,
          slot: 71,
          root: BLOCK_ROOT,
        }),
        "rejected",
        "invalid",
      ],
      [
        new BlockGossipError(GossipAction.IGNORE, {code: BlockErrorCode.PARENT_BLOCK_UNKNOWN, parentRoot: BLOCK_ROOT}),
        "deferred",
        "unknown_parent",
      ],
      [
        new BlockGossipError(GossipAction.IGNORE, {code: BlockErrorCode.ALREADY_KNOWN, root: BLOCK_ROOT}),
        "ignored",
        "duplicate",
      ],
      [
        // An equivocating sibling of a block seen before
        new BlockGossipError(GossipAction.IGNORE, {
          code: BlockErrorCode.REPEAT_PROPOSAL,
          proposerIndex: 4,
          root: BLOCK_ROOT,
        }),
        "ignored",
        "other",
      ],
      [
        new ExecutionPayloadEnvelopeError(GossipAction.IGNORE, {
          code: ExecutionPayloadEnvelopeErrorCode.BLOCK_ROOT_UNKNOWN,
          blockRoot: BLOCK_ROOT,
        }),
        "ignored",
        "other",
      ],
      [Error("unexpected"), "error", "other"],
    ];
    for (const [error] of refusals) {
      const bytes = new Uint8Array(8);
      cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, bytes);
      const attempt = cl.attempt(bytes);
      attempt?.onSubmitted();
      attempt?.onQueued(null);
      attempt?.onDecodeStart();
      attempt?.onDecoded(() => getBlockObject(getBlock(71, 4).message, null));
      attempt?.onValidationStart();
      attempt?.onRefused(error);
    }

    expectValid();
    const processed = dataOf(ClEvent.objectProcessed);
    expect(processed.map((data) => [data.outcome, data.reason])).toEqual(
      refusals.map(([, outcome, reason]) => [outcome, reason])
    );
    for (const data of processed) {
      expect(data.object).toMatchObject({slot: 71, beacon_block_root: {missing: "not_exposed"}});
      expect(data.validation_finished).toHaveProperty("mono_ns");
    }
    const errorTypes = records.filter((record) => record.event_name === ClEvent.objectProcessed).map(getErrorType);
    expect(errorTypes).toEqual(["invalid", null, null, null, null, "other"]);
  });

  it("closes a message that is not decoded", () => {
    // Its submission to the queue was not seen
    const undecodable = new Uint8Array(8);
    cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, undecodable);
    cl.attempt(undecodable)?.onDecodeStart();
    cl.attempt(undecodable)?.onDecodeFailed();

    // Refused on its bytes by a check of validation, before anything decodes it
    const refused = new Uint8Array(8);
    cl.received("execution_payload_envelope", ENVELOPE_TOPIC, GOSSIP_ID, refused);
    cl.attempt(refused)?.onSubmitted();
    cl.attempt(refused)?.onQueued(null);
    cl.attempt(refused)?.onValidationStart();
    cl.attempt(refused)?.onNotDecoded(
      new ExecutionPayloadEnvelopeError(GossipAction.REJECT, {
        code: ExecutionPayloadEnvelopeErrorCode.TOO_MANY_TRANSACTIONS,
        slot: 80,
        root: BLOCK_ROOT,
        transactionCount: 2,
        maxTransactionCount: 1,
      })
    );

    // Past that check, and not decodable
    const malformed = new Uint8Array(8);
    cl.received("execution_payload_envelope", ENVELOPE_TOPIC, GOSSIP_ID, malformed);
    cl.attempt(malformed)?.onSubmitted();
    cl.attempt(malformed)?.onQueued(null);
    cl.attempt(malformed)?.onValidationStart();
    cl.attempt(malformed)?.onDecodeStart();
    cl.attempt(malformed)?.onNotDecoded(Error("not decodable"));

    expectValid();
    expect(dataOf(ClEvent.objectReceived)).toHaveLength(2);
    const processed = dataOf(ClEvent.objectProcessed);
    expect(processed).toHaveLength(3);
    expect(processed[0]).toMatchObject({
      outcome: "decode_error",
      reason: "decode_error",
      object: {missing: "not_decoded"},
      validation_started: {missing: "not_reached"},
      submitted: {missing: "not_exposed"},
      admission: {outcome: "unknown"},
    });
    expect(processed[0].decode_finished).toHaveProperty("mono_ns");
    expect(processed[1]).toMatchObject({
      object_kind: "execution_payload_envelope",
      outcome: "rejected",
      reason: "invalid",
      decode_started: {missing: "not_reached"},
    });
    expect(processed[1].validation_finished).toHaveProperty("mono_ns");
    expect(processed[1].readiness_gaps).toBeUndefined();
    // Validation spans the decode that ends it
    expect(processed[2]).toMatchObject({outcome: "decode_error", object: {missing: "not_decoded"}});
    expect(processed[2].receipt).toEqual(processed[1].receipt);
    expect(processed[2].attempt).not.toEqual(processed[1].attempt);
    expect(processed[2].validation_finished).toEqual(processed[2].decode_finished);
    expect(monoOf(processed[2].validation_started) <= monoOf(processed[2].decode_started)).toBe(true);
  });

  it("closes an attempt a gate ends before the queue, with neither submission nor admission reached", () => {
    const gates: [(attempt: ClGossipAttempt | undefined) => void, string, string][] = [
      [(attempt) => attempt?.onGated("rejected", "invalid"), "rejected", "invalid"],
      [(attempt) => attempt?.onGated("ignored", "other"), "ignored", "other"],
      [(attempt) => attempt?.onGated("dropped", "queue_full"), "dropped", "queue_full"],
      [(attempt) => attempt?.onHeld(), "deferred", "other"],
    ];
    for (const [gate] of gates) {
      const bytes = new Uint8Array(8);
      cl.received("execution_payload_envelope", ENVELOPE_TOPIC, GOSSIP_ID, bytes);
      gate(cl.attempt(bytes));
      // What follows the gate is not of that attempt
      cl.attempt(bytes)?.onSubmitted();
      cl.attempt(bytes)?.onQueued(null);
    }

    expectValid();
    const [received] = dataOf(ClEvent.objectReceived);
    const processed = dataOf(ClEvent.objectProcessed);
    expect(processed.map((data) => [data.outcome, data.reason])).toEqual(
      gates.map(([, outcome, reason]) => [outcome, reason])
    );
    for (const data of processed) {
      expect(data).toMatchObject({
        receipt: received.receipt,
        object: {missing: "not_decoded"},
        submitted: {missing: "not_reached"},
        admission: {outcome: "not_reached"},
        decode_started: {missing: "not_reached"},
        validation_started: {missing: "not_reached"},
        closed: {cause: "resolved"},
      });
      expect(monoOf((data.closed as {at: unknown}).at) >= monoOf(received.received)).toBe(true);
    }
    expect(new Set(processed.map((data) => (data.attempt as {id: string}).id)).size).toBe(gates.length);
  });

  it("times the validation of an acceptance rule checked before the queue that ignores the message", () => {
    const bytes = new Uint8Array(8);
    cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, bytes);
    const attempt = cl.attempt(bytes);
    attempt?.onIgnoredInline(attempt.startInlineCheck());

    expectValid();
    const [processed] = dataOf(ClEvent.objectProcessed);
    expect(processed).toMatchObject({
      outcome: "ignored",
      reason: "other",
      submitted: {missing: "not_applicable"},
      admission: {outcome: "not_applicable"},
      decode_started: {missing: "not_reached"},
    });
    expect(monoOf(processed.validation_started) <= monoOf(processed.validation_finished)).toBe(true);
  });

  it("closes an attempt its queue refuses as it is added, and one dropped or cancelled from it", () => {
    const refused = new Uint8Array(8);
    cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, refused);
    cl.attempt(refused)?.onSubmitted();
    cl.attempt(refused)?.onQueued("queue_full");
    cl.attempt(refused)?.onDecodeStart();
    const dropped = new Uint8Array(8);
    cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, dropped);
    cl.attempt(dropped)?.onSubmitted();
    cl.attempt(dropped)?.onQueued(null);
    cl.attempt(dropped)?.onDropped();
    const cancelled = new Uint8Array(8);
    cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, cancelled);
    cl.attempt(cancelled)?.onSubmitted();
    cl.attempt(cancelled)?.onQueued(null);
    cl.attempt(cancelled)?.onCancelled();

    expectValid();
    const [rejected, discarded, stopped] = dataOf(ClEvent.objectProcessed);
    expect(dataOf(ClEvent.objectProcessed)).toHaveLength(3);
    expect(stopped).toMatchObject({outcome: "cancelled", reason: "cancelled", admission: {outcome: "accepted"}});
    expect(rejected).toMatchObject({
      outcome: "not_reached",
      reason: "none",
      admission: {outcome: "rejected", reason: "queue_full"},
      decode_started: {missing: "not_reached"},
      validation_started: {missing: "not_reached"},
      closed: {cause: "resolved"},
    });
    expect(monoOf((rejected.admission as {at: unknown}).at) >= monoOf(rejected.submitted)).toBe(true);
    expect(discarded).toMatchObject({outcome: "dropped", reason: "other", admission: {outcome: "accepted"}});
  });

  it("takes up a held message as a fresh attempt on its first receipt", () => {
    const bytes = new Uint8Array(8);
    const envelope = getEnvelope(85, 2);
    cl.received("execution_payload_envelope", ENVELOPE_TOPIC, GOSSIP_ID, bytes);
    const held = cl.attempt(bytes);
    held?.onHeld();
    cl.retry(bytes);
    const released = cl.attempt(bytes);
    expect(released).not.toBe(held);
    released?.onSubmitted();
    released?.onQueued(null);
    released?.onValidationStart();
    released?.onDecodeStart();
    released?.onDecoded(() => getEnvelopeObject(envelope.message));
    released?.onAccepted(envelope, () => getEnvelopeObject(envelope.message));
    cl.envelopeImported(envelope);

    expectValid();
    const [received] = dataOf(ClEvent.objectReceived);
    const [deferred, accepted] = dataOf(ClEvent.objectProcessed);
    expect(dataOf(ClEvent.objectReceived)).toHaveLength(1);
    expect(deferred).toMatchObject({outcome: "deferred", receipt: received.receipt});
    expect(accepted).toMatchObject({outcome: "accepted", receipt: received.receipt});
    expect(accepted.attempt).not.toEqual(deferred.attempt);
    expect(monoOf(accepted.submitted) >= monoOf((deferred.closed as {at: unknown}).at)).toBe(true);
    expect(dataOf(ClEvent.objectStage)).toMatchObject([{related_attempt: accepted.attempt}]);
  });

  it("counts the expiry of an attempt from its delivery until it is submitted, then from its submission", async () => {
    await session.close();
    vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "hrtime"]});
    try {
      start();
      const slotNs = BigInt(SLOT_DURATION_MS) * 1_000_000n;
      const neverSubmitted = new Uint8Array(8);
      cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, neverSubmitted);
      const submittedLate = new Uint8Array(8);
      cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, submittedLate);
      vi.advanceTimersByTime(SLOT_DURATION_MS);
      cl.attempt(submittedLate)?.onSubmitted();
      cl.attempt(submittedLate)?.onQueued(null);

      vi.advanceTimersByTime(SLOT_DURATION_MS);
      const [unsubmitted] = dataOf(ClEvent.objectProcessed);
      expect(dataOf(ClEvent.objectProcessed)).toHaveLength(1);
      expect(unsubmitted).toMatchObject({
        outcome: "unknown",
        submitted: {missing: "not_reached"},
        admission: {outcome: "not_reached"},
        closed: {cause: "expired"},
      });
      const [received] = dataOf(ClEvent.objectReceived);
      expect(monoOf((unsubmitted.closed as {at: unknown}).at) - monoOf(received.received)).toBe(2n * slotNs);

      vi.advanceTimersByTime(SLOT_DURATION_MS);
      const [, submitted] = dataOf(ClEvent.objectProcessed);
      expect(monoOf((submitted.closed as {at: unknown}).at) - monoOf(submitted.submitted)).toBe(2n * slotNs);
      expectValid();
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes an attempt still open two slots after it was submitted with its expiry", async () => {
    const queued = new Uint8Array(8);
    cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, queued);
    cl.attempt(queued)?.onSubmitted();
    cl.attempt(queued)?.onQueued(null);
    const validating = new Uint8Array(8);
    cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, validating);
    cl.attempt(validating)?.onSubmitted();
    cl.attempt(validating)?.onQueued(null);
    cl.attempt(validating)?.onDecodeStart();
    cl.attempt(validating)?.onDecoded(() => getBlockObject(getBlock(72, 4).message, null));
    cl.attempt(validating)?.onValidationStart();
    await sleep(8 * SLOT_DURATION_MS);
    cl.attempt(queued)?.onDecodeStart();

    expectValid();
    const processed = dataOf(ClEvent.objectProcessed);
    // The queue evicts none it took: one still in it is known to be pending
    expect(processed).toMatchObject([
      {outcome: "pending", reason: "none", decode_started: {missing: "not_reached"}, closed: {cause: "expired"}},
      {outcome: "pending", reason: "none", validation_finished: {missing: "not_reached"}, closed: {cause: "expired"}},
    ]);
    const expired = records.filter((record) => record.event_name === ClEvent.objectProcessed);
    expect(expired.map(getErrorType)).toEqual([null, null]);
  });

  it("expires an attempt at the first opportunity two slots after it began, not a slot later", async () => {
    await session.close();
    vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "hrtime"]});
    try {
      start();
      const slotNs = BigInt(SLOT_DURATION_MS) * 1_000_000n;
      const first = new Uint8Array(8);
      cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, first);
      cl.attempt(first)?.onSubmitted();
      cl.attempt(first)?.onQueued(null);
      vi.advanceTimersByTime(SLOT_DURATION_MS / 2);
      const second = new Uint8Array(8);
      cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, second);
      cl.attempt(second)?.onSubmitted();
      cl.attempt(second)?.onQueued(null);
      // The oldest closes before its deadline, the timer then waits for the next
      cl.attempt(first)?.onRefused(Error("x"));

      vi.advanceTimersByTime(2 * SLOT_DURATION_MS - 1);
      expect(dataOf(ClEvent.objectProcessed)).toHaveLength(1);
      vi.advanceTimersByTime(1);
      const [, expired] = dataOf(ClEvent.objectProcessed);
      expect(expired).toMatchObject({closed: {cause: "expired"}});
      expect(monoOf((expired.closed as {at: unknown}).at) - monoOf(expired.submitted)).toBe(2n * slotNs);
      expectValid();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a first receipt across copies for 64 receiver slots", () => {
    for (receiverSlot of [1, 64, 65]) cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, new Uint8Array());
    expect(dataOf(ClEvent.objectReceived)).toHaveLength(2);
  });

  it("interrupts pending publications and processing summaries on shutdown", async () => {
    const block = getBlock(70, 3);
    const publication = cl.blockPublication(block);
    publication.requested(BLOCK_TOPIC, new Uint8Array());
    const bytes = new Uint8Array(1);
    cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, bytes);
    cl.attempt(bytes)?.onSubmitted();
    cl.attempt(bytes)?.onQueued(null);
    await session.close();
    publication.returned(1);
    expect(dataOf(ClEvent.objectPublication)).toMatchObject([
      {closed: {cause: "interrupted"}, result: {outcome: "pending"}},
    ]);
    expect(dataOf(ClEvent.objectProcessed)).toMatchObject([{closed: {cause: "interrupted"}, outcome: "pending"}]);
    expectValid();
  });

  it("withholds the receipts it cannot prove first after it ran out of room, and counts them as withheld", () => {
    receiverSlot = 1;
    const receive = (gossipId: string): void =>
      cl.received("execution_payload_envelope", ENVELOPE_TOPIC, gossipId, new Uint8Array());
    for (let i = 0; i < 4096; i++) receive(`0x${i.toString(16).padStart(40, "0")}`);
    receiverSlot = 2;
    receive(`0x${"ee".repeat(20)}`);
    expect(counters.counts.get(`lost ${ClEvent.objectReceived} capacity`)).toBe(1);
    // Room again, a delivery in the window a copy before it may have been lost in, then a copy of it
    receiverSlot = 65;
    receive(`0x${"dd".repeat(20)}`);
    receive(`0x${"dd".repeat(20)}`);
    expect(counters.counts.get(`lost ${ClEvent.objectReceived} withheld`)).toBe(2);
    expect(dataOf(ClEvent.objectReceived)).toHaveLength(4096);
  });

  it("tracks no more attempts than it may, and counts those it does not", () => {
    const admit = (): Uint8Array => {
      const bytes = new Uint8Array(1);
      cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, bytes);
      cl.attempt(bytes)?.onSubmitted();
      cl.attempt(bytes)?.onQueued(null);
      return bytes;
    };
    const tracked = admit();
    for (let i = 1; i < 4096; i++) admit();
    const untracked = admit();

    expect(counters.counts.get(`lost ${ClEvent.objectProcessed} capacity`)).toBe(1);
    cl.attempt(untracked)?.onRefused(Error("x"));
    expect(dataOf(ClEvent.objectProcessed)).toHaveLength(0);
    cl.attempt(tracked)?.onRefused(Error("x"));
    expect(dataOf(ClEvent.objectProcessed)).toHaveLength(1);
    expect(dataOf(ClEvent.objectReceived)).toHaveLength(1);
  });

  it("records what the import of an envelope comes to, against the delivery that brought it", async () => {
    const executed = async (
      of: izar.SignedExecutionPayloadEnvelope,
      status: ExecutionPayloadStatus,
      callFailure?: "timeout" | "aborted" | "queue_full"
    ): Promise<void> => {
      const answered = Promise.resolve({status, callFailure});
      cl.envelopeExecution(of, answered);
      await answered;
    };

    const bytes = new Uint8Array(8);
    const envelope = getEnvelope(80, 5);
    cl.received("execution_payload_envelope", ENVELOPE_TOPIC, GOSSIP_ID, bytes);
    const attempt = cl.attempt(bytes);
    attempt?.onSubmitted();
    attempt?.onQueued(null);
    attempt?.onDecodeStart();
    attempt?.onDecoded(() => getEnvelopeObject(envelope.message));
    attempt?.onValidationStart();
    attempt?.onAccepted(envelope, () => getEnvelopeObject(envelope.message));

    cl.envelopeDataAvailable(envelope);
    // A read of the same data on a retry is no decision, nor is a concurrent wait for it
    cl.envelopeDataPresent(envelope);
    cl.envelopeDataAvailable(envelope);
    await executed(envelope, ExecutionPayloadStatus.VALID);
    cl.envelopeImported(envelope);
    // A concurrent import finds the payload in fork choice
    cl.envelopeImported(envelope);

    const submitted = getEnvelope(81, BUILDER_INDEX_SELF_BUILD);
    cl.noteSubmission(submitted, null, true);
    cl.envelopeDataUnavailable(submitted, new TimeoutError());
    cl.envelopeDataUnavailable(submitted, new ErrorAborted("shutdown"));
    cl.envelopeDataUnavailable(submitted, Error("unexpected"));
    for (const status of [
      ExecutionPayloadStatus.SYNCING,
      ExecutionPayloadStatus.ACCEPTED,
      ExecutionPayloadStatus.INVALID,
      ExecutionPayloadStatus.INVALID_BLOCK_HASH,
      ExecutionPayloadStatus.ELERROR,
      ExecutionPayloadStatus.UNAVAILABLE,
    ]) {
      await executed(submitted, status);
    }
    await executed(submitted, ExecutionPayloadStatus.UNAVAILABLE, "timeout");
    await executed(submitted, ExecutionPayloadStatus.UNAVAILABLE, "aborted");
    // Refused by the full queue of the engine client, never sent
    await executed(submitted, ExecutionPayloadStatus.UNAVAILABLE, "queue_full");
    // From sync, say: nothing ties it to a delivery this node saw
    cl.envelopeImported(getEnvelope(82, 6));

    expectValid();
    const [processed] = dataOf(ClEvent.objectProcessed);
    const stages = dataOf(ClEvent.objectStage);
    expect(processed).toMatchObject({outcome: "accepted", object: {slot: 80, builder_index: "5"}});
    expect(stages.map((stage) => [stage.stage, stage.outcome, stage.reason])).toEqual([
      ["data_availability", "success", "none"],
      ["execution", "valid", "none"],
      ["import", "success", "none"],
      ["data_availability", "error", "timeout"],
      ["data_availability", "cancelled", "cancelled"],
      ["data_availability", "error", "other"],
      ["execution", "syncing", "none"],
      ["execution", "accepted", "none"],
      ["execution", "invalid", "invalid_object"],
      ["execution", "invalid", "invalid_block_hash"],
      ["execution", "error", "rpc_error"],
      ["execution", "error", "rpc_error"],
      ["execution", "error", "timeout"],
      ["execution", "cancelled", "cancelled"],
      ["execution", "error", "other"],
      ["import", "success", "none"],
    ]);
    for (const stage of stages.slice(0, 3)) {
      expect(stage).toMatchObject({
        related_receipt: processed.receipt,
        related_attempt: processed.attempt,
        message: {topic: ENVELOPE_TOPIC, gossip_id: GOSSIP_ID},
      });
    }
    expect(stages[3]).toMatchObject({
      related_receipt: {missing: "not_applicable"},
      related_attempt: {missing: "not_applicable"},
      message: {missing: "not_exposed"},
      object: {builder_index: "18446744073709551615"},
    });
    expect(stages[15]).toMatchObject({
      related_receipt: {missing: "not_exposed"},
      related_attempt: {missing: "not_exposed"},
    });
    expect(new Set(stages.map((stage) => (stage.stage_id as {id: string}).id)).size).toBe(stages.length);
    const stageRecords = records.filter((record) => record.event_name === ClEvent.objectStage);
    expect(stageRecords.map(getErrorType)).toEqual([
      null,
      null,
      null,
      "timeout",
      null,
      "other",
      null,
      null,
      "invalid_object",
      "invalid_block_hash",
      "rpc_error",
      "rpc_error",
      "timeout",
      null,
      "other",
      null,
    ]);
  });

  it("records each processing of a block left to sync as a fresh attempt on its receipt", () => {
    const bytes = new Uint8Array(8);
    const block = getBlock(97, 5);
    const input = {blockRootHex: BLOCK_ROOT, getBlock: () => block} as unknown as IBlockInput;
    cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, bytes);
    const attempt = cl.attempt(bytes);
    attempt?.onSubmitted();
    attempt?.onQueued(null);
    attempt?.onDecodeStart();
    attempt?.onDecoded(() => getBlockObject(block.message, null));
    attempt?.onValidationStart();
    attempt?.onRefused(
      new BlockGossipError(GossipAction.IGNORE, {code: BlockErrorCode.PARENT_BLOCK_UNKNOWN, parentRoot: BLOCK_ROOT}),
      block
    );
    // Not left to sync, so no retry of anything
    expect(
      cl.blockRetries([{blockRootHex: BLOCK_ROOT, getBlock: () => getBlock(97, 6)} as unknown as IBlockInput]).size
    ).toBe(0);

    // Its parent still unknown
    const retries = cl.blockRetries([input]);
    const [first] = retries.values();
    first.onQueued(null);
    expect(cl.jobAttempts([input], retries)).toEqual(new Map([[input, first.ref]]));
    cl.blocksValidating([input], retries);
    cl.blocksNotImported(
      [input],
      new BlockError(block, {code: BlockErrorCode.PARENT_BLOCK_UNKNOWN, parentRoot: BLOCK_ROOT}),
      () => false,
      retries
    );
    // Its parent imported meanwhile, it is
    const secondRetries = cl.blockRetries([input]);
    const [second] = secondRetries.values();
    cl.blocksValidating([input], secondRetries);
    second.onQueued(null);
    cl.blocksVerified([input], secondRetries);
    expect(cl.relatedAttempt(block)).toEqual(second.ref);
    cl.blocksSettled([input], () => true, secondRetries);
    cl.blockImported(block, BLOCK_ROOT);
    // Imported by another path before it ran
    const lastRetries = cl.blockRetries([input]);
    cl.blocksSettled([input], () => true, lastRetries);

    expectValid();
    const [received] = dataOf(ClEvent.objectReceived);
    const processed = dataOf(ClEvent.objectProcessed);
    expect(processed.map((data) => [data.outcome, data.reason])).toEqual([
      ["deferred", "unknown_parent"],
      ["deferred", "unknown_parent"],
      ["accepted", "none"],
      ["ignored", "duplicate"],
    ]);
    for (const data of processed) expect(data.receipt).toEqual(received.receipt);
    expect(new Set(processed.map((data) => (data.attempt as {id: string}).id)).size).toBe(4);
    const [, retried, accepted] = processed;
    for (const data of [retried, accepted]) {
      expect(data).toMatchObject({
        decode_started: {missing: "not_applicable"},
        decode_finished: {missing: "not_applicable"},
        object: {slot: 97, beacon_block_root: BLOCK_ROOT},
        admission: {outcome: "accepted"},
      });
      expect(monoOf(data.validation_finished) >= monoOf(data.validation_started)).toBe(true);
    }
    // Dispatched before the return of its push, it was taken as its work began
    expect((accepted.admission as {at: unknown}).at).toEqual(accepted.validation_started);
    expect(dataOf(ClEvent.objectStage).map((stage) => [stage.outcome, stage.related_attempt])).toEqual([
      ["error", retried.attempt],
      ["success", accepted.attempt],
    ]);
  });

  it("keeps each of two jobs of one block left to sync to its own retry", () => {
    const bytes = new Uint8Array(8);
    const block = getBlock(97, 5);
    const input = {blockRootHex: BLOCK_ROOT, getBlock: () => block} as unknown as IBlockInput;
    cl.received("beacon_block", BLOCK_TOPIC, GOSSIP_ID, bytes);
    cl.attempt(bytes)?.onRefused(
      new BlockGossipError(GossipAction.IGNORE, {code: BlockErrorCode.PARENT_BLOCK_UNKNOWN, parentRoot: BLOCK_ROOT}),
      block
    );
    // Range sync and unknown block sync push a job of the same block before either runs
    const rangeSync = cl.blockRetries([input]);
    const blockSync = cl.blockRetries([input]);
    const [first] = rangeSync.values();
    const [second] = blockSync.values();
    cl.blocksValidating([input], rangeSync);
    cl.blocksVerified([input], rangeSync);
    cl.blockImported(block, BLOCK_ROOT);
    cl.blocksSettled([input], () => true, rangeSync);
    cl.blocksValidating([input], blockSync);
    cl.blocksSettled([input], () => true, blockSync);

    expectValid();
    const processed = dataOf(ClEvent.objectProcessed);
    expect(processed.map((data) => [data.attempt, data.outcome, data.reason])).toEqual([
      [expect.anything(), "deferred", "unknown_parent"],
      [first.ref, "accepted", "none"],
      [second.ref, "ignored", "duplicate"],
    ]);
    for (const data of processed.slice(1)) {
      expect(monoOf(data.validation_finished) >= monoOf(data.validation_started)).toBe(true);
    }
    expect(dataOf(ClEvent.objectStage).map((stage) => stage.related_attempt)).toEqual([first.ref]);
  });

  it("records the imports that fail by what they failed with", () => {
    const [invalid, sibling, known] = [93, 94, 95].map((slot) => getBlock(slot, 1));
    const rootOf = (slot: number): string => `0x${slot.toString(16).padStart(64, "0")}`;
    const inputs = [invalid, sibling, known].map(
      (block) => ({blockRootHex: rootOf(block.message.slot), getBlock: () => block}) as unknown as IBlockInput
    );
    const isImported = (root: string): boolean => root === rootOf(95);
    cl.blocksNotImported(inputs, new BlockError(invalid, {code: BlockErrorCode.KNOWN_BAD_BLOCK}), isImported);
    cl.blocksNotImported(inputs.slice(0, 1), new ErrorAborted("shutdown"), isImported);
    cl.blocksNotImported(
      inputs.slice(0, 1),
      new BlockError(invalid, {
        code: BlockErrorCode.EXECUTION_ENGINE_ERROR,
        execStatus: ExecutionPayloadStatus.ELERROR,
        errorMessage: "engine",
      }),
      isImported
    );

    const envelope = getEnvelope(96, 3);
    const payloadInput = {} as PayloadEnvelopeInput;
    for (const error of [
      new PayloadError(payloadInput, {
        code: PayloadErrorCode.EXECUTION_ENGINE_INVALID,
        execStatus: ExecutionPayloadStatus.INVALID,
        errorMessage: "",
      }),
      new PayloadError(payloadInput, {
        code: PayloadErrorCode.EXECUTION_ENGINE_ERROR,
        execStatus: ExecutionPayloadStatus.INVALID_BLOCK_HASH,
        errorMessage: "",
      }),
      new PayloadError(payloadInput, {
        code: PayloadErrorCode.EXECUTION_ENGINE_ERROR,
        execStatus: ExecutionPayloadStatus.UNAVAILABLE,
        errorMessage: "",
      }),
      new QueueError({code: QueueErrorCode.QUEUE_ABORTED}),
      new PayloadError(payloadInput, {code: PayloadErrorCode.BLOCK_NOT_IN_FORK_CHOICE, blockRootHex: BLOCK_ROOT}),
    ]) {
      cl.envelopeNotImported(envelope, error, () => false);
    }
    // A step after the import threw, fork choice holds its payload
    cl.envelopeNotImported(envelope, Error("head"), (root) => root === toRootHex(envelope.message.beaconBlockRoot));

    expectValid();
    const stages = dataOf(ClEvent.objectStage);
    expect(stages.map((stage) => [(stage.object as {slot: number}).slot, stage.outcome, stage.reason])).toEqual([
      [93, "error", "invalid_object"],
      // Not imported for the failure of another block of its segment
      [94, "error", "other"],
      [93, "cancelled", "cancelled"],
      [93, "error", "rpc_error"],
      [96, "error", "invalid_object"],
      [96, "error", "invalid_object"],
      [96, "error", "rpc_error"],
      [96, "cancelled", "cancelled"],
      [96, "error", "other"],
    ]);
    for (const stage of stages) expect(stage.stage).toBe("import");
  });

  it("maps a record to log attributes under the prefix of its family", () => {
    const publish = cl.blockPublication(getBlock(90, 2));
    publish.requested(BLOCK_TOPIC, new Uint8Array(4));
    publish.failed(Error("PublishError.NoPeersSubscribedToTopic"), getObservation(null));

    const attributes = toLogAttributes(records[1]);
    expect(attributes["eth.telemetry.schema_version"]).toBe("eth.telemetry/0.6");
    expect(attributes["eth.telemetry.context_id"]).toBe("cl-context-1");
    expect(attributes["eth.cl.result"]).toMatchObject({outcome: "failed", reason: "no_peers"});
    expect(attributes["eth.cl.object"]).toMatchObject({kind: "beacon_block", slot: 90});
    expect(attributes["error.type"]).toBe("no_peers");
    expect(Object.keys(attributes).filter((key) => key.startsWith("pq."))).toEqual([]);
    expect(Object.keys(toLogAttributes(records[0])).filter((key) => key.startsWith("eth.cl."))).toHaveLength(10);
  });
});
