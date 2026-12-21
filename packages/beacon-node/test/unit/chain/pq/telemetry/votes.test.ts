import {createHash} from "node:crypto";
import fs from "node:fs";
import {JsonLogsSerializer, ProtobufLogsSerializer} from "@opentelemetry/otlp-transformer";
import type {ReadableLogRecord} from "@opentelemetry/sdk-logs";
import Ajv2020Pkg from "ajv/dist/2020.js";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig, defaultChainConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName, ForkPostElectra} from "@lodestar/params";
import {SingleAttestation, Slot, ssz} from "@lodestar/types";
import {sleep, toRootHex} from "@lodestar/utils";
import {
  ClEvent,
  ClTelemetry,
  GossipPublishObservation,
  OtlpPqTelemetryExporter,
  PqTelemetryExporter,
  PqTelemetryMetrics,
  RecordData,
  TelemetryEvent,
  TelemetryRecord,
  TelemetrySession,
  VoteIdentity,
  VoteTelemetry,
  allVoteSlotPositions,
  getErrorType,
  getForkDigestFromTopic,
  getVoteFromSingleAttestationSerialized,
  parseVoteSlotPositions,
} from "../../../../../src/chain/pq/telemetry/index.js";
import {msgIdFn, msgIdToStrFn} from "../../../../../src/network/gossip/encoding.js";
import {GossipType} from "../../../../../src/network/gossip/interface.js";
import {GossipTopicCache, stringifyGossipTopic} from "../../../../../src/network/gossip/topic.js";
import {getSlotFromBeaconAttestationSerialized} from "../../../../../src/util/sszBytes.js";

// The schema of ethDreamer/pq-measurement-spec at fbd01887e8869c4a4c8415082b25b15324648a5e
const schemaPath = new URL("../../../../fixtures/pqTelemetry/cl.schema.json", import.meta.url);
const ajv = new Ajv2020Pkg.default({allErrors: true, strict: false});
ajv.addFormat("uuid", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const validate = ajv.compile(JSON.parse(fs.readFileSync(schemaPath, "utf8")));

const config = createBeaconConfig(defaultChainConfig, Buffer.alloc(32, 0x01));
const electraConfig = createBeaconConfig(
  {
    ...defaultChainConfig,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
  },
  Buffer.alloc(32, 0x01)
);

const ATTESTATION_TOPIC = "/eth2/01020304/beacon_attestation_3/ssz_snappy";
const GOSSIP_ID = `0x${"ab".repeat(20)}`;
const SLOT_DURATION_MS = 10;
const SAMPLING = {slotsPerEpoch: 8, slotPositions: [2, 5]};

/** The receiver's clock, which tests advance by assignment */
const receiver = {slot: 0 as Slot};
const OPTS = {
  deploymentRef: "run-1/nodes.json",
  clientCommit: "v0/abcdef",
  genesisTime: 1_800_000_000,
  slotDurationMs: SLOT_DURATION_MS,
  getCurrentSlot: () => receiver.slot,
};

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

function getObservation(msgId: string | null): GossipPublishObservation {
  const invoked = {unixMs: Date.now(), hrtimeNs: process.hrtime.bigint()};
  return {msgId, invoked, returned: {unixMs: Date.now(), hrtimeNs: process.hrtime.bigint()}};
}

function getAttestationVote(slot: number): VoteIdentity {
  return {
    kind: "single_attestation",
    slot,
    committeeIndex: "1",
    attesterIndex: "42",
    beaconBlockRoot: `0x${"11".repeat(32)}`,
    signedVoteRoot: `0x${"22".repeat(32)}`,
  };
}

describe("parseVoteSlotPositions", () => {
  it("parses, sorts and allows leading zeros", () => {
    expect(parseVoteSlotPositions("16,08,4", 32)).toEqual([4, 8, 16]);
  });

  for (const [input, message] of [
    ["", "Empty slot position list"],
    ["4,,8", "Invalid slot position ''"],
    ["4,-5", "Invalid slot position '-5'"],
    ["4, 8", "Invalid slot position ' 8'"],
    ["4,8,4", "Duplicate slot position 4"],
    ["4,32", "Slot position 32 is outside the epoch"],
  ] as const) {
    it(`rejects '${input}'`, () => {
      expect(() => parseVoteSlotPositions(input, 32)).toThrow(message);
    });
  }

  it("gives every position of the epoch as the default", () => {
    expect(allVoteSlotPositions(4)).toEqual([0, 1, 2, 3]);
  });
});

describe("getForkDigestFromTopic", () => {
  it("reads the digest of a gossip topic", () => {
    expect(getForkDigestFromTopic(ATTESTATION_TOPIC)).toBe("0x01020304");
    expect(getForkDigestFromTopic("not-a-topic")).toBe(null);
  });
});

describe("VoteTelemetry", () => {
  let records: TelemetryRecord[];
  let counters: Counters;
  let session: TelemetrySession;

  beforeEach(() => {
    records = [];
    counters = new Counters();
    receiver.slot = 0;
    const exporter: PqTelemetryExporter = {export: (record) => void records.push(record), close: async () => {}};
    session = new TelemetrySession(
      {nodeId: "lodestar-1", serviceName: "lodestar-bn"},
      () => exporter,
      counters,
      testLogger()
    );
    return async () => session.close();
  });

  function expectValid(contextId?: string): void {
    for (const record of records) {
      const valid = validate(JSON.parse(JSON.stringify(record)));
      expect(valid, `${record.event_name}: ${JSON.stringify(validate.errors)}`).toBe(true);
      if (contextId !== undefined) expect(record.context_id).toBe(contextId);
    }
  }

  function dataOf(event: ClEvent): RecordData[] {
    return records.filter((record) => record.event_name === event).map((record) => record.data);
  }

  describe("cl-attestation", () => {
    let votes: VoteTelemetry;

    beforeEach(() => {
      votes = new VoteTelemetry(config, "single_attestation", SAMPLING, OPTS, session);
    });

    it("starts with a context that declares its sampling and subscription hook", () => {
      expectValid("cl-attestation-context-1");
      const [context] = dataOf(ClEvent.context);
      expect(context.attestation_sampling).toEqual({slots_per_epoch: 8, slot_positions: [2, 5]});
      expect(counters.counts.get(`lost ${ClEvent.objectReceived} capacity`)).toBe(0);
      expect(counters.counts.get(`lost ${ClEvent.objectReceived} withheld`)).toBe(0);
      expect(counters.counts.get(`lost ${ClEvent.objectReceived} other`)).toBe(0);
      expect((context.attestation_subscriptions as RecordData).status).toBe("available");
      expect((context.coverage as RecordData[])[0].object_kind).toBe("single_attestation");
      expect((context.limits as RecordData).max_tracked_receipts).toBe(16384);
      const {hooks} = (context.coverage as RecordData[])[0] as {hooks: Record<string, RecordData>};
      expect(hooks.handoff.description).toContain("at most 16384 kept");
      expect(hooks.network_result.description).toContain("--network.allowPublishToZeroPeers");
    });

    it("samples a vote by the position of its slot in the epoch, late arrivals included", () => {
      expect(votes.isSampled(2)).toBe(true);
      expect(votes.isSampled(3)).toBe(false);
      expect(votes.isSampled(8 * 1000 + 5)).toBe(true);
    });

    it("maps a suppressed duplicate to zero recipients, not to a throw", () => {
      const observer = votes.votePublication(10, "01020304", () => getAttestationVote(10), 3);
      observer?.requested(ATTESTATION_TOPIC, new Uint8Array());
      observer?.returned(0);
      const [publication] = dataOf(ClEvent.objectPublication);
      expect((publication.result as RecordData).reason).toBe("accepted_zero_recipients");
    });

    it("reports a failure before the call as a local encode error", () => {
      const observer = votes.votePublication(10, "01020304", () => getAttestationVote(10), 3);
      observer?.failed(Error("serialization failed"));
      expectValid("cl-attestation-context-1");
      const [publication] = dataOf(ClEvent.objectPublication);
      const result = publication.result as RecordData;
      expect(result.outcome).toBe("failed");
      expect(result.stage).toBe("local");
      expect(result.reason).toBe("encode_error");
    });

    it("releases capacity and isolates a throwing loss counter after failed setup or malformed gossip", () => {
      const release = vi.spyOn(session, "releaseSummarySlot");
      const loss = vi.spyOn(counters.observationLosses, "inc").mockImplementation(() => {
        throw Error("counter failed");
      });
      const observer = votes.votePublication(10, "01020304", () => {
        throw Error("hash failed");
      });
      expect(observer).toBeUndefined();
      expect(release).toHaveBeenCalledOnce();
      votes.countReceiptLoss();
      expect(loss).toHaveBeenCalledTimes(2);
    });

    it("closes only a copy of a vote handed off before that the api found already known as a local duplicate", () => {
      records = [];
      const known = new VoteTelemetry(electraConfig, "single_attestation", SAMPLING, OPTS, session);
      const attestation = ssz.electra.SingleAttestation.defaultValue();
      attestation.data.slot = 10;
      attestation.attesterIndex = 42;
      // Another vote of the same validator for the same target epoch, which the gossip checks also find known.
      // Copied before hashing, which caches the root of the attestation data on it.
      const competing = {...attestation, data: {...attestation.data, beaconBlockRoot: Buffer.alloc(32, 0x33)}};
      known.attestationKnown(attestation);
      const observer = known.attestationPublication(attestation, 3);
      observer?.requested(ATTESTATION_TOPIC, new Uint8Array());
      observer?.returned(1, getObservation(GOSSIP_ID));
      known.attestationKnown(attestation);
      known.attestationKnown(competing);
      expectValid("cl-attestation-context-1");
      const publications = records.filter((record) => record.event_name === ClEvent.objectPublication);
      expect(publications).toHaveLength(2);
      const signedVoteRoot = toRootHex(ssz.electra.SingleAttestation.hashTreeRoot(attestation));
      expect(publications[0].data).toMatchObject({object: {signed_vote_root: signedVoteRoot}});
      expect(publications[1].data).toMatchObject({
        object: {
          slot: 10,
          attester_index: "42",
          fork_digest: {missing: "not_exposed"},
          signed_vote_root: signedVoteRoot,
        },
        message: {missing: "not_exposed"},
        role: "api_submission",
        invoked: {missing: "not_reached"},
        result: {outcome: "duplicate_suppressed", stage: "local", reason: "duplicate"},
        closed: {cause: "resolved"},
        attestation_subnet: {missing: "not_exposed"},
      });
      expect(getErrorType(publications[1])).toBeNull();
    });

    it("forgets the signed roots of votes older than the previous epoch", () => {
      const known = new VoteTelemetry(electraConfig, "single_attestation", SAMPLING, OPTS, session);
      const attestationAt = (slot: number): SingleAttestation<ForkPostElectra> => {
        const attestation = ssz.electra.SingleAttestation.defaultValue();
        attestation.data.slot = slot;
        return attestation;
      };
      const [old, recent, latest] = [2, 18, 21].map(attestationAt);
      known.attestationPublication(old, 3)?.returned(1, getObservation(GOSSIP_ID));
      receiver.slot = 2 + 2 * SAMPLING.slotsPerEpoch;
      known.attestationPublication(recent, 3)?.returned(1, getObservation(GOSSIP_ID));
      receiver.slot++;
      known.attestationPublication(latest, 3)?.returned(1, getObservation(GOSSIP_ID));
      known.attestationKnown(old);
      known.attestationKnown(recent);
      expectValid("cl-attestation-context-1");
      const duplicates = dataOf(ClEvent.objectPublication).filter(
        (publication) => (publication.result as RecordData).outcome === "duplicate_suppressed"
      );
      expect(duplicates.map((publication) => (publication.object as RecordData).slot)).toEqual([18]);
    });

    it("tells no peers from another network failure by the clocks of the network thread, and a failed hop to it as unknown", () => {
      const noPeers = votes.votePublication(10, "01020304", () => getAttestationVote(10), 3);
      noPeers?.requested(ATTESTATION_TOPIC, new Uint8Array());
      const clocks = getObservation(null);
      noPeers?.failed(Error("gossipsub: NoPeersSubscribedToTopic"), clocks);
      // The hop to the network thread failed, gossipsub's publish may not have been called
      const hop = votes.votePublication(13, "01020304", () => getAttestationVote(13), 3);
      hop?.requested(ATTESTATION_TOPIC, new Uint8Array());
      hop?.failed(Error("worker terminated"));
      const reported = votes.votePublication(10, "01020304", () => getAttestationVote(10), 3);
      reported?.requested(ATTESTATION_TOPIC, new Uint8Array());
      reported?.failed(Error("socket torn"), getObservation(null));
      expectValid("cl-attestation-context-1");
      const [failed, unobserved, otherFailure] = dataOf(ClEvent.objectPublication);
      expect([failed, otherFailure].map((publication) => (publication.result as RecordData).reason)).toEqual([
        "no_peers",
        "other",
      ]);
      for (const publication of [failed, unobserved, otherFailure]) {
        expect(publication.message).toEqual({missing: "not_exposed"});
      }
      expect(failed.invoked).toEqual(session.pointOf(clocks.invoked));
      expect((failed.result as RecordData).at).toEqual(session.pointOf(clocks.returned));
      expect(unobserved).toMatchObject({
        invoked: {missing: "not_exposed"},
        result: {outcome: "unknown"},
        closed: {cause: "interrupted"},
      });
    });

    it("closes a publication without a result at its expiry", async () => {
      const observer = votes.votePublication(10, "01020304", () => getAttestationVote(10), 3);
      observer?.requested(ATTESTATION_TOPIC, new Uint8Array());
      await sleep(3 * SLOT_DURATION_MS);
      expectValid("cl-attestation-context-1");
      const [publication] = dataOf(ClEvent.objectPublication);
      expect((publication.closed as RecordData).cause).toBe("expired");
      expect((publication.result as RecordData).outcome).toBe("pending");
      expect(publication.invoked).toEqual({missing: "not_exposed"});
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
        const observer = votes.votePublication(10, "01020304", () => getAttestationVote(10), 3);
        observer?.requested(ATTESTATION_TOPIC, new Uint8Array());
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
      expectValid("cl-attestation-context-1");
      const [publication] = dataOf(ClEvent.objectPublication);
      expect(publication).toMatchObject({result: {outcome: "pending"}, closed: {cause: "expired"}});
      const monoOf = (point: unknown): bigint => BigInt((point as {mono_ns: string}).mono_ns);
      expect(monoOf((publication.closed as RecordData).at) - monoOf(publication.handoff)).toBe(twoSlotsNs);
    });

    it("emits a receipt with the subnet of the topic only for sampled votes", () => {
      const decode = vi.fn(() => getAttestationVote(3));
      votes.voteReceived(ATTESTATION_TOPIC, GOSSIP_ID, 3, 3, decode);
      expect(decode).not.toHaveBeenCalled();
      votes.voteReceived(ATTESTATION_TOPIC, GOSSIP_ID, 10, 3, () => getAttestationVote(10));
      expectValid("cl-attestation-context-1");
      const [received] = dataOf(ClEvent.objectReceived);
      expect(received.message).toEqual({topic: ATTESTATION_TOPIC, gossip_id: GOSSIP_ID});
      expect(received.attestation_subnet).toBe(3);
      const object = received.object as RecordData;
      expect(object.kind).toBe("single_attestation");
      expect(object.fork_digest).toBe("0x01020304");
      expect(object.slot).toBe(10);
      expect(object.committee_index).toBe("1");
      expect(object.attester_index).toBe("42");
    });

    it("times a receipt by the clocks read where gossipsub delivered it", () => {
      const at = {unixMs: 1_800_000_000_123, hrtimeNs: process.hrtime.bigint()};
      votes.voteReceived(ATTESTATION_TOPIC, GOSSIP_ID, 10, 3, () => getAttestationVote(10), at);
      expectValid("cl-attestation-context-1");
      const record = records.find((r) => r.event_name === ClEvent.objectReceived);
      expect(record?.data.received).toEqual(session.pointOf(at));
      expect(record?.timestamp_unix_ns).toBe("1800000000123000000");
    });

    it("deduplicates within four receiver slots per route before decoding", () => {
      const decode = vi.fn(() => getAttestationVote(10));
      votes.voteReceived(ATTESTATION_TOPIC, GOSSIP_ID, 10, 3, decode);
      receiver.slot += 3;
      votes.voteReceived(ATTESTATION_TOPIC, GOSSIP_ID, 10, 3, decode);
      votes.voteReceived(ATTESTATION_TOPIC.replace("_3/", "_4/"), GOSSIP_ID, 10, 4, decode);
      expect(decode).toHaveBeenCalledTimes(2);
      receiver.slot++;
      votes.voteReceived(ATTESTATION_TOPIC, GOSSIP_ID, 10, 3, decode);
      expect(dataOf(ClEvent.objectReceived).map((r) => r.attestation_subnet)).toEqual([3, 4, 3]);
    });

    it("emits a schema-valid publication with the subnet of its route and the message id of its publish", () => {
      expect(votes.votePublication(3, "01020304", () => getAttestationVote(3), 3)).toBeUndefined();
      const observer = votes.votePublication(10, "01020304", () => getAttestationVote(10), 3);
      observer?.requested(ATTESTATION_TOPIC, new Uint8Array());
      const observation = getObservation(GOSSIP_ID);
      observer?.returned(2, observation);
      const unidentified = votes.votePublication(13, "01020304", () => getAttestationVote(13), 3);
      unidentified?.requested(ATTESTATION_TOPIC, new Uint8Array());
      unidentified?.returned(2, getObservation(null));
      expectValid("cl-attestation-context-1");
      const [publication, withoutId] = dataOf(ClEvent.objectPublication);
      expect(publication).toMatchObject({
        attestation_subnet: 3,
        message: {topic: ATTESTATION_TOPIC, gossip_id: GOSSIP_ID},
        role: "api_submission",
        result: {outcome: "accepted"},
        object: {kind: "single_attestation", signed_vote_root: `0x${"22".repeat(32)}`},
      });
      expect(withoutId.message).toEqual({missing: "not_exposed"});
      expect(publication.invoked).toEqual(session.pointOf(observation.invoked));
      expect((publication.result as RecordData).at).toEqual(session.pointOf(observation.returned));
      const closedAt = (publication.closed as {at: {mono_ns: string}}).at;
      expect(BigInt(closedAt.mono_ns)).toBeGreaterThanOrEqual(BigInt(session.pointOf(observation.returned).mono_ns));
    });

    it("publishes as the originator a producer configured for the node names", () => {
      records = [];
      const configured = new VoteTelemetry(
        config,
        "single_attestation",
        SAMPLING,
        {...OPTS, attestationProducer: "orb-devnet-1/vc-3"},
        session
      );
      const observer = configured.votePublication(10, "01020304", () => getAttestationVote(10), 3);
      observer?.requested(ATTESTATION_TOPIC, new Uint8Array());
      observer?.returned(1, getObservation(GOSSIP_ID));
      expectValid("cl-attestation-context-1");
      const [context] = dataOf(ClEvent.context);
      const [coverage] = context.coverage as RecordData[];
      expect(coverage.publication_roles).toEqual(["originator"]);
      expect((coverage.hooks as {handoff: RecordData}).handoff.description).toContain(
        "--telemetry-attestation-producer"
      );
      const [publication] = dataOf(ClEvent.objectPublication);
      expect(publication).toMatchObject({
        role: "originator",
        origin: {basis: "configured_producer", reference: "orb-devnet-1/vc-3"},
      });
    });

    it("publishes as an api submission of unknown origin without a configured producer", () => {
      const [context] = dataOf(ClEvent.context);
      expect((context.coverage as RecordData[])[0].publication_roles).toEqual(["api_submission"]);
    });

    it("emits the subscription history with the clocks read where it was observed", () => {
      votes.attnetSubscription({
        forkDigest: "0x01020304",
        subscriptionSeq: 0,
        operation: "snapshot",
        subnets: [],
        wallNs: "1800000000000000000",
        hrtimeNs: String(process.hrtime.bigint()),
      });
      votes.attnetSubscription({
        forkDigest: "0x01020304",
        subscriptionSeq: 1,
        operation: "subscribe",
        subnets: [3],
        wallNs: "1800000001000000000",
        hrtimeNs: String(process.hrtime.bigint()),
      });
      expectValid("cl-attestation-context-1");
      const updates = dataOf(ClEvent.attestationSubscription);
      expect(updates.map((update) => update.operation)).toEqual(["snapshot", "subscribe"]);
      expect(updates.map((update) => update.subscription_seq)).toEqual([0, 1]);
      expect(updates[1].subnets).toEqual([3]);
      expect((updates[0].observed as RecordData).unix_ns).toBe("1800000000000000000");
    });

    it("counts a sequence gap of the subscription stream as loss", () => {
      const point = {wallNs: "1800000000000000000", hrtimeNs: String(process.hrtime.bigint())};
      votes.attnetSubscription({
        forkDigest: "0x01020304",
        subscriptionSeq: 2,
        operation: "snapshot",
        subnets: [],
        ...point,
      });
      votes.attnetSubscription({
        forkDigest: "0x01020304",
        subscriptionSeq: 5,
        operation: "subscribe",
        subnets: [1],
        ...point,
      });
      expect(counters.counts.get(`lost ${ClEvent.attestationSubscription} other`)).toBe(2 + 2);
      expect(dataOf(ClEvent.attestationSubscription)).toHaveLength(2);
    });
  });

  describe("bounds and losses", () => {
    it("runs both profiles on one session with distinct contexts and one sequence", () => {
      new ClTelemetry(config, OPTS, session);
      new VoteTelemetry(config, "single_attestation", SAMPLING, OPTS, session);
      expect(records.map((record) => record.context_id)).toEqual(["cl-context-1", "cl-attestation-context-1"]);
      expect(records.map((record) => record.event_seq)).toEqual([0, 1]);
    });

    it("declares the message ids msgIdFn computes in both families, in the label the other clients use", () => {
      new ClTelemetry(config, OPTS, session);
      new VoteTelemetry(config, "single_attestation", SAMPLING, OPTS, session);
      const rule = "ethereum-altair:sha256(domain4||topic_len_le_u64||topic||uncompressed_ssz)[0..20];lowercase-0x-hex";
      expect(dataOf(ClEvent.context).map((context) => context.gossip_id_rule)).toEqual([rule, rule]);

      const altairConfig = createBeaconConfig({...defaultChainConfig, ALTAIR_FORK_EPOCH: 0}, Buffer.alloc(32, 0x01));
      const topic = {type: GossipType.beacon_attestation, boundary: altairConfig.getForkBoundaryAtEpoch(0), subnet: 3};
      const topicStr = stringifyGossipTopic(altairConfig, topic);
      const cache = new GossipTopicCache(altairConfig);
      cache.setTopic(topicStr, topic);
      const data = Uint8Array.from([1, 2, 3]);
      const topicLength = Buffer.alloc(8);
      topicLength.writeBigUInt64LE(BigInt(topicStr.length));
      const id = createHash("sha256")
        .update(Buffer.concat([Buffer.from("01000000", "hex"), topicLength, Buffer.from(topicStr), data]))
        .digest()
        .subarray(0, 20);
      expect(msgIdToStrFn(msgIdFn(cache, {type: "unsigned", topic: topicStr, data}))).toBe(`0x${id.toString("hex")}`);
    });

    it("rejects an epoch length the contract does not support", () => {
      expect(
        () => new VoteTelemetry(config, "single_attestation", {slotsPerEpoch: 65, slotPositions: [0]}, OPTS, session)
      ).toThrow("1 through 64");
    });

    it("counts the receipt budget on the receiver's clock, which no claimed slot can jam", () => {
      const votes = new VoteTelemetry(config, "single_attestation", SAMPLING, OPTS, session);
      const farFuture = getAttestationVote(8 * 1_000_000 + 2);
      votes.voteReceived(ATTESTATION_TOPIC, GOSSIP_ID, 8 * 1_000_000 + 2, 3, () => farFuture);
      expect(dataOf(ClEvent.objectReceived)).toHaveLength(1);

      const vote = getAttestationVote(10);
      for (let i = 0; i < 16383; i++) {
        votes.voteReceived(ATTESTATION_TOPIC, `0x${i.toString(16).padStart(40, "0")}`, 10, 3, () => vote);
      }
      expect(dataOf(ClEvent.objectReceived)).toHaveLength(16384);
      votes.voteReceived(ATTESTATION_TOPIC, `0x${"cd".repeat(20)}`, 10, 3, () => vote);
      expect(dataOf(ClEvent.objectReceived)).toHaveLength(16384);
      expect(counters.counts.get(`lost ${ClEvent.objectReceived} capacity`)).toBe(1);

      receiver.slot += 4;
      votes.voteReceived(ATTESTATION_TOPIC, GOSSIP_ID, 10, 3, () => vote);
      expect(dataOf(ClEvent.objectReceived)).toHaveLength(16385);
    });

    it("withholds a new key in the window after a capacity loss, counted apart from other losses", () => {
      const votes = new VoteTelemetry(config, "single_attestation", SAMPLING, OPTS, session);
      const vote = getAttestationVote(10);
      const id = (i: number): string => `0x${i.toString(16).padStart(40, "0")}`;
      for (let i = 0; i < 8192; i++) votes.voteReceived(ATTESTATION_TOPIC, id(i), 10, 3, () => vote);
      receiver.slot = 3;
      for (let i = 8192; i < 16385; i++) votes.voteReceived(ATTESTATION_TOPIC, id(i), 10, 3, () => vote);
      expect(counters.counts.get(`lost ${ClEvent.objectReceived} capacity`)).toBe(1);

      receiver.slot = 4;
      votes.voteReceived(ATTESTATION_TOPIC, id(16385), 10, 3, () => vote);
      votes.voteReceived(ATTESTATION_TOPIC, id(16385), 10, 3, () => vote);
      expect(dataOf(ClEvent.objectReceived)).toHaveLength(16384);
      expect(counters.counts.get(`lost ${ClEvent.objectReceived} withheld`)).toBe(2);
      expect(counters.counts.get(`lost ${ClEvent.objectReceived} other`)).toBe(0);

      receiver.slot = 8;
      votes.voteReceived(ATTESTATION_TOPIC, id(16385), 10, 3, () => vote);
      expect(dataOf(ClEvent.objectReceived)).toHaveLength(16385);
    });

    it("counts an unreadable digest and an unreadable identity as losses", () => {
      const votes = new VoteTelemetry(config, "single_attestation", SAMPLING, OPTS, session);
      votes.voteReceived("/eth2/xx020304/beacon_attestation_3/ssz_snappy", GOSSIP_ID, 13, 3, () =>
        getAttestationVote(13)
      );
      expect(counters.counts.get(`lost ${ClEvent.objectReceived} other`)).toBe(1);
      votes.voteReceived(ATTESTATION_TOPIC, GOSSIP_ID, 13, 3, () => null);
      expect(counters.counts.get(`lost ${ClEvent.objectReceived} other`)).toBe(2);
      votes.countReceiptLoss();
      expect(counters.counts.get(`lost ${ClEvent.objectReceived} other`)).toBe(3);
      expect(dataOf(ClEvent.objectReceived)).toHaveLength(0);
    });

    it("closes open publications as interrupted when the session closes", async () => {
      const votes = new VoteTelemetry(config, "single_attestation", SAMPLING, OPTS, session);
      const observer = votes.votePublication(10, "01020304", () => getAttestationVote(10), 3);
      observer?.requested(ATTESTATION_TOPIC, new Uint8Array());
      await session.close();
      const [publication] = dataOf(ClEvent.objectPublication);
      expect((publication.closed as RecordData).cause).toBe("interrupted");
      expect((publication.result as RecordData).outcome).toBe("pending");
      const valid = validate(JSON.parse(JSON.stringify(records.at(-1))));
      expect(valid, JSON.stringify(validate.errors)).toBe(true);
    });

    it("round-trips every record kind through the OTLP exporter", async () => {
      const attestation = new VoteTelemetry(config, "single_attestation", SAMPLING, OPTS, session);
      attestation.voteReceived(ATTESTATION_TOPIC, GOSSIP_ID, 10, 3, () => getAttestationVote(10));
      const observer = attestation.votePublication(10, "01020304", () => getAttestationVote(10), 3);
      observer?.requested(ATTESTATION_TOPIC, new Uint8Array());
      observer?.returned(1);
      attestation.attnetSubscription({
        forkDigest: "0x01020304",
        subscriptionSeq: 0,
        operation: "snapshot",
        subnets: [3],
        wallNs: "1800000000000000000",
        hrtimeNs: String(process.hrtime.bigint()),
      });
      expectValid();

      const exported: ReadableLogRecord[] = [];
      const otlp = new OtlpPqTelemetryExporter(
        {nodeId: "lodestar-1", serviceName: "lodestar-bn", protocol: "grpc", resourceAttributes: {}, secrets: []},
        session.processId,
        null,
        testLogger(),
        {
          export: (logs, done) => {
            exported.push(...logs);
            done({code: 0});
          },
          shutdown: async () => {},
          forceFlush: async () => {},
          takeResponse: () => ({}),
        }
      );
      for (const record of records) otlp.export(record);
      await otlp.close();
      expect(exported).toHaveLength(records.length);
      expect(exported.map((log) => log.body)).toEqual(records.map((record) => record.event_name));
      expect(exported.map((log) => log.eventName)).toEqual(records.map((record) => record.event_name));

      const protobufBytes = ProtobufLogsSerializer.serializeRequest(exported);
      expect(protobufBytes).toBeInstanceOf(Uint8Array);
      expect((protobufBytes as Uint8Array).length).toBeGreaterThan(0);

      const request = JSON.parse(new TextDecoder().decode(JsonLogsSerializer.serializeRequest(exported)));
      const logRecords = request.resourceLogs[0].scopeLogs[0].logRecords as {
        eventName: string;
        attributes: {key: string; value: unknown}[];
      }[];
      expect(logRecords).toHaveLength(records.length);
      for (const [i, log] of logRecords.entries()) {
        expect(log.eventName).toBe(records[i].event_name);
        const decoded = new Map(log.attributes.map(({key, value}) => [key, decodeAnyValue(value)]));
        for (const [field, value] of Object.entries(records[i].data)) {
          expect(decoded.get(`eth.cl.${field}`), `${records[i].event_name} ${field}`).toEqual(
            JSON.parse(JSON.stringify(value))
          );
        }
      }
    });
  });

  describe("from serialized bytes, as the receipt hook reads them", () => {
    function getSerializedVote(): Uint8Array {
      const full = ssz.izar.SingleAttestation.defaultValue();
      full.committeeIndex = 1;
      full.attesterIndex = 42;
      full.data.slot = 10;
      full.data.index = 1;
      full.data.beaconBlockRoot = Buffer.alloc(32, 0x11);
      return ssz.izar.SingleAttestation.serialize(full);
    }

    it("reads the identity of an Izar single attestation without decoding or hashing it", () => {
      const bytes = getSerializedVote();
      const deserialize = vi.spyOn(ssz.izar.SingleAttestation, "deserialize");
      const hashTreeRoot = vi.spyOn(ssz.izar.SingleAttestation, "hashTreeRoot");
      try {
        expect(getSlotFromBeaconAttestationSerialized(ForkName.izar, bytes)).toBe(10);
        const votes = new VoteTelemetry(config, "single_attestation", SAMPLING, OPTS, session);
        votes.voteReceived(ATTESTATION_TOPIC, GOSSIP_ID, 10, 3, () =>
          getVoteFromSingleAttestationSerialized(ForkName.izar, bytes)
        );
        expect(deserialize).not.toHaveBeenCalled();
        expect(hashTreeRoot).not.toHaveBeenCalled();
      } finally {
        deserialize.mockRestore();
        hashTreeRoot.mockRestore();
      }
      expectValid("cl-attestation-context-1");
      const [received] = dataOf(ClEvent.objectReceived);
      expect(received.object).toEqual({
        kind: "single_attestation",
        fork_digest: "0x01020304",
        slot: 10,
        committee_index: "1",
        attester_index: "42",
        beacon_block_root: `0x${"11".repeat(32)}`,
        signed_vote_root: {missing: "not_exposed"},
      });
      expect(received.message).toEqual({topic: ATTESTATION_TOPIC, gossip_id: GOSSIP_ID});
    });

    it("reads no identity from bytes of the wrong size or an index beyond 32 bits", () => {
      const bytes = getSerializedVote();
      expect(getVoteFromSingleAttestationSerialized(ForkName.izar, bytes.subarray(1))).toBeNull();
      const wide = Uint8Array.from(bytes);
      wide[8 + 4] = 1;
      expect(getVoteFromSingleAttestationSerialized(ForkName.izar, wide)).toBeNull();
    });
  });
});

function decodeAnyValue(value: unknown): unknown {
  const any = value as Record<string, unknown>;
  if (any.stringValue !== undefined) return any.stringValue;
  if (any.boolValue !== undefined) return any.boolValue;
  if (any.intValue !== undefined) return Number(any.intValue);
  if (any.doubleValue !== undefined) return any.doubleValue;
  if (any.arrayValue !== undefined) {
    return ((any.arrayValue as {values?: unknown[]}).values ?? []).map(decodeAnyValue);
  }
  if (any.kvlistValue !== undefined) {
    const out: Record<string, unknown> = {};
    for (const {key, value: v} of (any.kvlistValue as {values?: {key: string; value: unknown}[]}).values ?? []) {
      out[key] = decodeAnyValue(v);
    }
    return out;
  }
  return undefined;
}
