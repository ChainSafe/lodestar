import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {JsonLogsSerializer, ProtobufLogsSerializer} from "@opentelemetry/otlp-transformer";
import type {ReadableLogRecord} from "@opentelemetry/sdk-logs";
import Ajv2020Pkg from "ajv/dist/2020.js";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName} from "@lodestar/params";
import {Slot, ssz} from "@lodestar/types";
import {sleep} from "@lodestar/utils";
import {
  ClEvent,
  DecodedVote,
  OtlpPqTelemetryExporter,
  PqTelemetryExporter,
  PqTelemetryMetrics,
  RecordData,
  TelemetryEvent,
  TelemetryRecord,
  TelemetrySession,
  VoteTelemetry,
  allVoteSlotPositions,
  getForkDigestFromTopic,
  parseVoteSlotPositions,
} from "../../../../../src/chain/pq/telemetry/index.js";
import {
  getSlotFromBeaconAttestationSerialized,
  getSlotFromPayloadAttestationMessageSerialized,
} from "../../../../../src/util/sszBytes.js";

// The schema of ethDreamer/pq-measurement-spec at 16faded61af4ca9f8073154cb8d1a0fc7c1a4bff
const schemaPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../fixtures/pqTelemetry/cl.schema.json"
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

const ATTESTATION_TOPIC = "/eth2/01020304/beacon_attestation_3/ssz_snappy";
const PTC_TOPIC = "/eth2/01020304/payload_attestation_message/ssz_snappy";
const GOSSIP_ID = `0x${"ab".repeat(20)}`;
const SLOT_DURATION_MS = 10;
const SAMPLING = {slotsPerEpoch: 8, slotPositions: [2, 5]};

/** The receiver's clock, which tests advance by assignment */
const receiver = {slot: 0 as Slot};
const OPTS = {
  nodeId: "lodestar-1",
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

function getAttestationVote(slot: number): DecodedVote {
  const value = ssz.izar.SingleAttestation.defaultValue();
  value.committeeIndex = 1;
  value.attesterIndex = 42;
  value.data.slot = slot;
  value.data.beaconBlockRoot = Buffer.alloc(32, 0x11);
  return {kind: "single_attestation", value, signedVoteRoot: ssz.izar.SingleAttestation.hashTreeRoot(value)};
}

function getPtcVote(slot: number): DecodedVote {
  const value = ssz.izar.PayloadAttestationMessage.defaultValue();
  value.validatorIndex = 7;
  value.data.slot = slot;
  value.data.beaconBlockRoot = Buffer.alloc(32, 0x11);
  value.data.payloadPresent = true;
  return {
    kind: "payload_attestation_message",
    value,
    signedVoteRoot: ssz.izar.PayloadAttestationMessage.hashTreeRoot(value),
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

  describe("cl-ptc", () => {
    let votes: VoteTelemetry;

    beforeEach(() => {
      votes = new VoteTelemetry(config, "payload_attestation_message", SAMPLING, OPTS, session);
    });

    it("starts with a context that declares its sampling, and its loss counters at zero", () => {
      expectValid("cl-ptc-context-1");
      const [context] = dataOf(ClEvent.context);
      expect(context.ptc_sampling).toEqual({slots_per_epoch: 8, slot_positions: [2, 5]});
      expect(context.attestation_sampling).toBeUndefined();
      expect(context.attestation_subscriptions).toBeUndefined();
      expect((context.coverage as RecordData[])[0].object_kind).toBe("payload_attestation_message");
      expect((context.limits as RecordData).max_tracked_receipts).toBe(4096);
      expect(counters.counts.get(`lost ${ClEvent.objectReceived} capacity`)).toBe(0);
      expect(counters.counts.get(`lost ${ClEvent.objectReceived} other`)).toBe(0);
    });

    it("samples a vote by the position of its slot in the epoch, late arrivals included", () => {
      expect(votes.isSampled(2)).toBe(true);
      expect(votes.isSampled(3)).toBe(false);
      expect(votes.isSampled(8 * 1000 + 5)).toBe(true);
    });

    it("emits a receipt for a sampled vote and decodes nothing for an unsampled one", () => {
      const decode = vi.fn(() => getPtcVote(3));
      votes.voteReceived(PTC_TOPIC, GOSSIP_ID, 3, null, decode);
      expect(decode).not.toHaveBeenCalled();
      expect(dataOf(ClEvent.objectReceived)).toEqual([]);

      votes.voteReceived(PTC_TOPIC, GOSSIP_ID, 10, null, () => getPtcVote(10));
      expectValid("cl-ptc-context-1");
      const [received] = dataOf(ClEvent.objectReceived);
      expect(received.object_kind).toBe("payload_attestation_message");
      expect(received.message).toEqual({topic: PTC_TOPIC, gossip_id: GOSSIP_ID});
      expect(received.attestation_subnet).toBeUndefined();
      const object = received.object as RecordData;
      expect(object.kind).toBe("payload_attestation_message");
      expect(object.fork_digest).toBe("0x01020304");
      expect(object.slot).toBe(10);
      expect(object.validator_index).toBe("7");
      expect(object.payload_present).toBe(true);
      expect(object.blob_data_available).toBe(false);
    });

    it("observes a publication through the publish it rides into", () => {
      expect(votes.votePublication(3, "01020304", () => getPtcVote(3))).toBeUndefined();

      const observer = votes.votePublication(10, "01020304", () => getPtcVote(10));
      expect(observer).toBeDefined();
      observer?.requested(PTC_TOPIC, new Uint8Array());
      observer?.returned(4);
      expectValid("cl-ptc-context-1");
      const [publication] = dataOf(ClEvent.objectPublication);
      expect(publication.role).toBe("api_submission");
      expect((publication.result as RecordData).outcome).toBe("accepted");
      expect((publication.object as RecordData).kind).toBe("payload_attestation_message");
    });

    it("maps a suppressed duplicate to zero recipients, not to a throw", () => {
      const observer = votes.votePublication(10, "01020304", () => getPtcVote(10));
      observer?.requested(PTC_TOPIC, new Uint8Array());
      observer?.returned(0);
      const [publication] = dataOf(ClEvent.objectPublication);
      expect((publication.result as RecordData).reason).toBe("accepted_zero_recipients");
    });

    it("reports a failure before the call as a local encode error", () => {
      const observer = votes.votePublication(10, "01020304", () => getPtcVote(10));
      observer?.failed(Error("serialization failed"));
      expectValid("cl-ptc-context-1");
      const [publication] = dataOf(ClEvent.objectPublication);
      const result = publication.result as RecordData;
      expect(result.outcome).toBe("failed");
      expect(result.stage).toBe("local");
      expect(result.reason).toBe("encode_error");
    });

    it("tells no peers from another network failure", () => {
      const noPeers = votes.votePublication(10, "01020304", () => getPtcVote(10));
      noPeers?.requested(PTC_TOPIC, new Uint8Array());
      noPeers?.failed(Error("gossipsub: NoPeersSubscribedToTopic"));
      const other = votes.votePublication(13, "01020304", () => getPtcVote(13));
      other?.requested(PTC_TOPIC, new Uint8Array());
      other?.failed(Error("socket torn"));
      expectValid("cl-ptc-context-1");
      const reasons = dataOf(ClEvent.objectPublication).map((publication) => (publication.result as RecordData).reason);
      expect(reasons).toEqual(["no_peers", "other"]);
    });

    it("closes a publication without a result at its expiry", async () => {
      const observer = votes.votePublication(10, "01020304", () => getPtcVote(10));
      observer?.requested(PTC_TOPIC, new Uint8Array());
      await sleep(3 * SLOT_DURATION_MS);
      expectValid("cl-ptc-context-1");
      const [publication] = dataOf(ClEvent.objectPublication);
      expect((publication.closed as RecordData).cause).toBe("expired");
      expect((publication.result as RecordData).outcome).toBe("pending");
    });
  });

  describe("cl-attestation", () => {
    let votes: VoteTelemetry;

    beforeEach(() => {
      votes = new VoteTelemetry(config, "single_attestation", SAMPLING, OPTS, session);
    });

    it("starts with a context that declares its sampling and subscription hook", () => {
      expectValid("cl-attestation-context-1");
      const [context] = dataOf(ClEvent.context);
      expect(context.attestation_sampling).toEqual({slots_per_epoch: 8, slot_positions: [2, 5]});
      expect(context.ptc_sampling).toBeUndefined();
      expect((context.attestation_subscriptions as RecordData).status).toBe("available");
      expect((context.coverage as RecordData[])[0].object_kind).toBe("single_attestation");
      expect((context.limits as RecordData).max_tracked_receipts).toBe(16384);
    });

    it("emits a receipt with the subnet of the topic", () => {
      votes.voteReceived(ATTESTATION_TOPIC, GOSSIP_ID, 10, 3, () => getAttestationVote(10));
      expectValid("cl-attestation-context-1");
      const [received] = dataOf(ClEvent.objectReceived);
      expect(received.attestation_subnet).toBe(3);
      const object = received.object as RecordData;
      expect(object.kind).toBe("single_attestation");
      expect(object.slot).toBe(10);
      expect(object.committee_index).toBe("1");
      expect(object.attester_index).toBe("42");
    });

    it("emits a schema-valid publication with the subnet of its route", () => {
      const observer = votes.votePublication(10, "01020304", () => getAttestationVote(10), 3);
      observer?.requested(ATTESTATION_TOPIC, new Uint8Array());
      observer?.returned(2);
      expectValid("cl-attestation-context-1");
      const [publication] = dataOf(ClEvent.objectPublication);
      expect(publication.attestation_subnet).toBe(3);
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
      new VoteTelemetry(config, "payload_attestation_message", SAMPLING, OPTS, session);
      new VoteTelemetry(config, "single_attestation", SAMPLING, OPTS, session);
      expect(records.map((record) => record.context_id)).toEqual(["cl-ptc-context-1", "cl-attestation-context-1"]);
      expect(records.map((record) => record.event_seq)).toEqual([0, 1]);
    });

    it("rejects an epoch length the contract does not support", () => {
      expect(
        () => new VoteTelemetry(config, "single_attestation", {slotsPerEpoch: 65, slotPositions: [0]}, OPTS, session)
      ).toThrow("1 through 64");
    });

    it("counts the receipt budget on the receiver's clock, which no claimed slot can jam", () => {
      const votes = new VoteTelemetry(config, "payload_attestation_message", SAMPLING, OPTS, session);
      const farFuture = getPtcVote(8 * 1_000_000 + 2);
      votes.voteReceived(PTC_TOPIC, GOSSIP_ID, 8 * 1_000_000 + 2, null, () => farFuture);
      expect(dataOf(ClEvent.objectReceived)).toHaveLength(1);

      const vote = getPtcVote(10);
      for (let i = 0; i < 4095; i++) {
        votes.voteReceived(PTC_TOPIC, GOSSIP_ID, 10, null, () => vote);
      }
      expect(dataOf(ClEvent.objectReceived)).toHaveLength(4096);
      votes.voteReceived(PTC_TOPIC, GOSSIP_ID, 10, null, () => vote);
      expect(dataOf(ClEvent.objectReceived)).toHaveLength(4096);
      expect(counters.counts.get(`lost ${ClEvent.objectReceived} capacity`)).toBe(1);

      receiver.slot += 4;
      votes.voteReceived(PTC_TOPIC, GOSSIP_ID, 10, null, () => vote);
      expect(dataOf(ClEvent.objectReceived)).toHaveLength(4097);
    });

    it("counts an unreadable identity and a failing decode as losses", () => {
      const votes = new VoteTelemetry(config, "payload_attestation_message", SAMPLING, OPTS, session);
      votes.voteReceived("/eth2/xx020304/payload_attestation_message/ssz_snappy", GOSSIP_ID, 13, null, () =>
        getPtcVote(13)
      );
      expect(counters.counts.get(`lost ${ClEvent.objectReceived} other`)).toBe(1);
      votes.voteReceived(PTC_TOPIC, GOSSIP_ID, 13, null, () => {
        throw Error("bad vote");
      });
      expect(counters.counts.get(`lost ${ClEvent.objectReceived} other`)).toBe(2);
      votes.countReceiptLoss();
      expect(counters.counts.get(`lost ${ClEvent.objectReceived} other`)).toBe(3);
      expect(dataOf(ClEvent.objectReceived)).toHaveLength(0);
    });

    it("closes open publications as interrupted when the session closes", async () => {
      const votes = new VoteTelemetry(config, "payload_attestation_message", SAMPLING, OPTS, session);
      const observer = votes.votePublication(10, "01020304", () => getPtcVote(10));
      observer?.requested(PTC_TOPIC, new Uint8Array());
      await session.close();
      const [publication] = dataOf(ClEvent.objectPublication);
      expect((publication.closed as RecordData).cause).toBe("interrupted");
      expect((publication.result as RecordData).outcome).toBe("pending");
      const valid = validate(JSON.parse(JSON.stringify(records.at(-1))));
      expect(valid, JSON.stringify(validate.errors)).toBe(true);
    });

    it("round-trips every record kind through the OTLP exporter", async () => {
      const ptc = new VoteTelemetry(config, "payload_attestation_message", SAMPLING, OPTS, session);
      const attestation = new VoteTelemetry(config, "single_attestation", SAMPLING, OPTS, session);
      ptc.voteReceived(PTC_TOPIC, GOSSIP_ID, 10, null, () => getPtcVote(10));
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
        {nodeId: "lodestar-1", serviceName: "lodestar-bn", protocol: "grpc", resourceAttributes: {}},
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
        }
      );
      for (const record of records) otlp.export(record);
      await otlp.close();
      expect(exported).toHaveLength(records.length);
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
    it("reads the slot and decodes a pq single attestation", () => {
      const full = ssz.izar.SingleAttestation.defaultValue();
      full.committeeIndex = 1;
      full.attesterIndex = 42;
      full.data.slot = 10;
      full.data.beaconBlockRoot = Buffer.alloc(32, 0x11);
      const expectedRoot = ssz.izar.SingleAttestation.hashTreeRoot(full);
      const bytes = ssz.izar.SingleAttestation.serialize(full);
      expect(getSlotFromBeaconAttestationSerialized(ForkName.izar, bytes)).toBe(10);
      const votes = new VoteTelemetry(config, "single_attestation", SAMPLING, OPTS, session);
      votes.voteReceived(ATTESTATION_TOPIC, GOSSIP_ID, 10, 3, () => {
        const value = ssz.izar.SingleAttestation.deserialize(bytes);
        return {kind: "single_attestation", value, signedVoteRoot: ssz.izar.SingleAttestation.hashTreeRoot(value)};
      });
      const [received] = dataOf(ClEvent.objectReceived);
      expect((received.object as RecordData).attester_index).toBe("42");
      expect((received.object as RecordData).signed_vote_root).toBe(`0x${Buffer.from(expectedRoot).toString("hex")}`);
    });

    it("reads the slot and decodes a pq payload attestation message", () => {
      const full = ssz.izar.PayloadAttestationMessage.defaultValue();
      full.validatorIndex = 7;
      full.data.slot = 10;
      full.data.beaconBlockRoot = Buffer.alloc(32, 0x11);
      full.data.payloadPresent = true;
      const bytes = ssz.izar.PayloadAttestationMessage.serialize(full);
      expect(getSlotFromPayloadAttestationMessageSerialized(bytes)).toBe(10);
      const votes = new VoteTelemetry(config, "payload_attestation_message", SAMPLING, OPTS, session);
      votes.voteReceived(PTC_TOPIC, GOSSIP_ID, 10, null, () => {
        const value = ssz.izar.PayloadAttestationMessage.deserialize(bytes);
        return {
          kind: "payload_attestation_message",
          value,
          signedVoteRoot: ssz.izar.PayloadAttestationMessage.hashTreeRoot(value),
        };
      });
      const [received] = dataOf(ClEvent.objectReceived);
      expect((received.object as RecordData).validator_index).toBe("7");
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
