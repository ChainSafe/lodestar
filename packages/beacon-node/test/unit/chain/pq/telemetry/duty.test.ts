import fs from "node:fs";
import Ajv2020Pkg from "ajv/dist/2020.js";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig, defaultChainConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName} from "@lodestar/params";
import {IClock, computeTimeAtSlotMs} from "@lodestar/state-transition";
import {toHex} from "@lodestar/utils";
import {ProposalObserver} from "@lodestar/validator";
import {
  OrbitDutyTelemetry,
  OrbitEvent,
  TelemetryRecord,
  TelemetrySession,
  toLogAttributes,
} from "../../../../../src/chain/pq/telemetry/index.js";

const ajv = new Ajv2020Pkg.default({allErrors: true, strict: false});
ajv.addFormat("uuid", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const validate = ajv.compile(
  JSON.parse(fs.readFileSync(new URL("../../../../fixtures/pqTelemetry/orbit.schema.json", import.meta.url), "utf8"))
);
// Izar at epoch 1, the epoch whose proposers its upgrade redraws
const config = createBeaconConfig(
  {
    ...defaultChainConfig,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
    GLOAS_FORK_EPOCH: 0,
    HEZE_FORK_EPOCH: 0,
    IZAR_FORK_EPOCH: 1,
  },
  Buffer.alloc(32, 1)
);
const genesisTime = 1_800_000_000;
const pubkeys = [Buffer.alloc(48, 1), Buffer.alloc(48, 2)];
const [pk0, pk1] = pubkeys.map((pubkey) => toHex(pubkey));
const rootA = toHex(Buffer.alloc(32, 0xa));
const rootB = toHex(Buffer.alloc(32, 0xb));
const blockRoot = toHex(Buffer.alloc(32, 0xc));
const slotMs = (slot: number): number => computeTimeAtSlotMs(config, slot, genesisTime * 1000);
const duty = (slot: number, validatorIndex: number) => ({slot, validatorIndex, pubkey: pubkeys[validatorIndex % 2]});

describe("Orbit validator client duty events", () => {
  let records: TelemetryRecord[];
  let session: TelemetrySession;
  let controller: AbortController;
  let currentSlot: number;
  let telemetry: OrbitDutyTelemetry;

  beforeEach(() => {
    currentSlot = 60;
    vi.useFakeTimers({now: slotMs(currentSlot)});
    records = [];
    controller = new AbortController();
    session = new TelemetrySession(
      {nodeId: "node-1", serviceName: "lodestar-vc"},
      () => ({export: (record) => records.push(record), close: async () => {}}),
      null,
      testLogger()
    );
    const clock = {
      genesisTime,
      getCurrentSlot: () => currentSlot,
      msToSlot: (slot: number) => slotMs(slot) - Date.now(),
    } as unknown as IClock;
    telemetry = new OrbitDutyTelemetry(
      config,
      clock,
      {deploymentRef: "run-1/nodes.json", clientCommit: "test", genesisTime},
      session,
      controller.signal
    );
  });

  afterEach(async () => {
    await session.close();
    vi.useRealTimers();
    for (const record of records) {
      expect(validate(record), JSON.stringify(validate.errors)).toBe(true);
      if (record.event_name === OrbitEvent.context) continue;
      const data = record.data as {duty: {process_id: string}; known?: unknown; closed?: {at: unknown}};
      expect(data.duty.process_id).toBe(session.processId);
      expect(data.known ?? data.closed?.at).toMatchObject({
        process_id: session.processId,
        unix_ns: record.timestamp_unix_ns,
      });
    }
  });

  function dataOf(event: OrbitEvent): Record<string, unknown>[] {
    return records.filter((record) => record.event_name === event).map(({data}) => data);
  }

  function outcomes(): unknown[][] {
    return dataOf(OrbitEvent.dutyCompleted).map(({slot, revision, outcome, reason}) => [
      slot,
      revision,
      outcome,
      reason,
    ]);
  }

  it("announces the context of the duties of the validator client", () => {
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({event_name: OrbitEvent.context, service_name: "lodestar-vc"});
    expect(records[0].data).toMatchObject({
      chain: {
        genesis_time_unix_seconds: genesisTime,
        slot_duration_ns: String(BigInt(config.getSlotDurationMs(ForkName.izar)) * 1_000_000n),
      },
      clock: {source_process_id: session.processId},
      hooks: {
        duty: {status: "available"},
        packing: {status: "not_applicable"},
        verification: {status: "not_applicable"},
      },
    });
  });

  it("schedules the duties of Izar slots from the current one on, and revises one under a new dependent root", () => {
    telemetry.onProposerDuties(0, rootA, [duty(10, 0)]);
    telemetry.onProposerDuties(1, rootA, [duty(40, 0)]);
    telemetry.onProposerDuties(2, rootA, [duty(70, 0), duty(72, 1)]);
    // The same fetch again revises nothing
    telemetry.onProposerDuties(2, rootA, [duty(70, 0), duty(72, 1)]);
    telemetry.onProposerDuties(2, rootB, [duty(70, 0)]);
    telemetry.onProposerDuties(2, rootB, []);

    const scheduled = dataOf(OrbitEvent.dutyScheduled);
    expect(scheduled.map(({slot, revision, proposer_index}) => [slot, revision, proposer_index])).toEqual([
      [70, 0, 0],
      [72, 0, 1],
      [70, 1, 0],
    ]);
    expect(scheduled[0]).toMatchObject({scheduled_publish_unix_ns: String(BigInt(slotMs(70)) * 1_000_000n)});
    expect(scheduled[2].duty).toEqual(scheduled[0].duty);
    expect(scheduled[1].duty).not.toEqual(scheduled[0].duty);
    expect(outcomes()).toEqual([
      [72, 0, "cancelled", "reorg"],
      [70, 0, "superseded", "reorg"],
      [70, 1, "cancelled", "other"],
    ]);
    const [, superseded] = dataOf(OrbitEvent.dutyCompleted);
    // The revision that supersedes another is known when that one closes
    expect((superseded.closed as {at: unknown}).at).toEqual(scheduled[2].known);
    expect(superseded).toMatchObject({
      proposal_attempt: {missing: "not_reached"},
      block_root: {missing: "not_reached"},
      cl_publication: {missing: "not_reached"},
      published_at: {missing: "not_reached"},
    });
  });

  it("revises the duties of the Izar upgrade epoch for the redraw of its proposers", () => {
    telemetry.onProposerDuties(1, rootA, [duty(62, 0), duty(63, 1)]);
    telemetry.onProposerDuties(1, rootB, [duty(62, 0)]);
    expect(outcomes()).toEqual([
      [63, 0, "cancelled", "other"],
      [62, 0, "superseded", "schedule_changed"],
    ]);
  });

  it("closes a proposal by what came of it and schedules its duty no more", () => {
    telemetry.onProposerDuties(2, rootA, [duty(70, 0)]);
    const proposal = telemetry.onProposal(70, pk0);
    for (const step of ["signing", "construction", "selection", "signing"] as const) proposal?.reached(step);
    proposal?.publishing(blockRoot);
    // A refetch under a new dependent root leaves the duty a proposal acts on as it is
    telemetry.onProposerDuties(2, rootB, []);
    proposal?.published();
    proposal?.failed();
    telemetry.onProposerDuties(2, rootB, [duty(70, 0)]);

    expect(dataOf(OrbitEvent.dutyScheduled)).toHaveLength(1);
    expect(dataOf(OrbitEvent.dutyCompleted)).toMatchObject([
      {
        slot: 70,
        proposer_index: 0,
        outcome: "published",
        reason: "none",
        closed: {cause: "resolved"},
        proposal_attempt: {missing: "not_exposed"},
        block_root: blockRoot,
        cl_publication: {missing: "not_exposed"},
        published_at: {missing: "not_exposed"},
      },
    ]);
    expect(telemetry.onProposal(72, pk0)).toBeUndefined();
  });

  it.each<[string, (proposal: ProposalObserver | undefined) => void, Record<string, unknown>]>([
    [
      "before it asked for its block",
      () => {},
      {reason: "other", proposal_attempt: {missing: "not_reached"}, block_root: {missing: "not_reached"}},
    ],
    [
      "in its production",
      (proposal) => {
        proposal?.reached("signing");
        proposal?.reached("construction");
      },
      {reason: "construction", proposal_attempt: {missing: "not_exposed"}, cl_publication: {missing: "not_reached"}},
    ],
    [
      "in the selection of its block",
      (proposal) => {
        proposal?.reached("construction");
        proposal?.reached("selection");
      },
      {reason: "other", block_root: {missing: "not_reached"}},
    ],
    [
      "in its signing",
      (proposal) => {
        proposal?.reached("construction");
        proposal?.reached("signing");
      },
      {reason: "signing", block_root: {missing: "not_reached"}, published_at: {missing: "not_reached"}},
    ],
    [
      "as the beacon node refused its publication",
      (proposal) => {
        proposal?.reached("construction");
        proposal?.publishing(blockRoot);
        proposal?.refused();
      },
      {
        reason: "publication",
        block_root: blockRoot,
        cl_publication: {missing: "not_reached"},
        published_at: {missing: "not_reached"},
      },
    ],
  ])("fails a proposal that threw %s", (_, steps, expected) => {
    telemetry.onProposerDuties(2, rootA, [duty(70, 0)]);
    const proposal = telemetry.onProposal(70, pk0);
    steps(proposal);
    proposal?.failed();
    const [completed] = dataOf(OrbitEvent.dutyCompleted);
    expect(completed).toMatchObject({outcome: "failed", closed: {cause: "resolved"}, ...expected});
    expect(toLogAttributes(records.at(-1) as TelemetryRecord)["error.type"]).toBe(expected.reason);
  });

  it("closes a proposal its request for a block abandoned at the client's timeout as a missed deadline", () => {
    telemetry.onProposerDuties(2, rootA, [duty(70, 0)]);
    const proposal = telemetry.onProposal(70, pk0);
    proposal?.reached("signing");
    proposal?.reached("construction");
    const deadlineMs = slotMs(70) + 12_000;
    proposal?.timedOut(deadlineMs);
    proposal?.failed();

    expect(dataOf(OrbitEvent.dutyCompleted)).toMatchObject([
      {
        outcome: "missed_deadline",
        reason: "deadline",
        closed: {cause: "resolved"},
        deadline_unix_ns: String(BigInt(deadlineMs) * 1_000_000n),
        proposal_attempt: {missing: "not_exposed"},
        block_root: {missing: "not_reached"},
        published_at: {missing: "not_reached"},
      },
    ]);
  });

  it("leaves a publication that fails without a refusal open, unknown at its expiry", async () => {
    telemetry.onProposerDuties(2, rootA, [duty(70, 0)]);
    const proposal = telemetry.onProposal(70, pk0);
    proposal?.reached("construction");
    proposal?.publishing(blockRoot);
    proposal?.failed();
    expect(dataOf(OrbitEvent.dutyCompleted)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(slotMs(72) - Date.now());
    expect(dataOf(OrbitEvent.dutyCompleted)).toMatchObject([
      {outcome: "unknown", reason: "none", closed: {cause: "expired"}, block_root: blockRoot},
    ]);
  });

  it("expires a revision still open two slots after its slot starts", async () => {
    telemetry.onProposerDuties(2, rootA, [duty(70, 0), duty(71, 1)]);
    telemetry.onProposal(71, pk1)?.reached("construction");
    await vi.advanceTimersByTimeAsync(slotMs(72) - Date.now() - 1);
    expect(dataOf(OrbitEvent.dutyCompleted)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(dataOf(OrbitEvent.dutyCompleted)).toMatchObject([
      {
        slot: 70,
        outcome: "unknown",
        reason: "none",
        closed: {cause: "expired"},
        proposal_attempt: {missing: "not_reached"},
      },
    ]);
    await vi.advanceTimersByTimeAsync(slotMs(73) - Date.now());
    expect(dataOf(OrbitEvent.dutyCompleted)[1]).toMatchObject({slot: 71, proposal_attempt: {missing: "not_exposed"}});
  });

  it("exposes no block root of a proposal signing its block, and has none of one signing its RANDAO reveal", () => {
    telemetry.onProposerDuties(2, rootA, [duty(70, 0), duty(71, 1)]);
    telemetry.onProposal(70, pk0)?.reached("signing");
    const signingBlock = telemetry.onProposal(71, pk1);
    for (const step of ["signing", "construction", "selection", "signing"] as const) signingBlock?.reached(step);
    controller.abort();

    expect(dataOf(OrbitEvent.dutyCompleted)).toMatchObject([
      {
        slot: 70,
        outcome: "cancelled",
        proposal_attempt: {missing: "not_reached"},
        block_root: {missing: "not_reached"},
      },
      {
        slot: 71,
        outcome: "cancelled",
        proposal_attempt: {missing: "not_exposed"},
        block_root: {missing: "not_exposed"},
      },
    ]);
  });

  it("cancels the duties of a removed key", () => {
    telemetry.onProposerDuties(2, rootA, [duty(70, 0), duty(72, 1)]);
    telemetry.onDutiesRemoved(pk0);
    expect(outcomes()).toEqual([[70, 0, "cancelled", "other"]]);
  });

  it("cancels the open revisions at shutdown, and leaves one whose publication was requested unknown", () => {
    telemetry.onProposerDuties(2, rootA, [duty(70, 0), duty(71, 1), duty(72, 0)]);
    telemetry.onProposal(70, pk0)?.reached("construction");
    const publishing = telemetry.onProposal(71, pk1);
    publishing?.publishing(blockRoot);
    controller.abort();
    publishing?.failed();
    telemetry.onProposerDuties(2, rootB, [duty(73, 1)]);

    expect(dataOf(OrbitEvent.dutyScheduled)).toHaveLength(3);
    expect(dataOf(OrbitEvent.dutyCompleted)).toMatchObject([
      {slot: 70, outcome: "cancelled", reason: "shutdown", closed: {cause: "resolved"}},
      {slot: 71, outcome: "unknown", reason: "none", closed: {cause: "interrupted"}, block_root: blockRoot},
      {slot: 72, outcome: "cancelled", reason: "shutdown", proposal_attempt: {missing: "not_reached"}},
    ]);
  });
});
