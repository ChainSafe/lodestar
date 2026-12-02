import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import Ajv2020Pkg from "ajv/dist/2020.js";
import {beforeEach, describe, expect, it} from "vitest";
import {createBeaconConfig, createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {
  PqEvent,
  PqTelemetry,
  PqTelemetryExporter,
  PqTelemetryMetrics,
  TelemetryRecord,
  getErrorType,
  readOtlpEnv,
  toLogAttributes,
} from "../../../../../src/chain/pq/telemetry/index.js";

// The schema of ethDreamer/pq-measurement-spec at fd8882275626cbcf743ec0fd12d4529c0964b516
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
    PQ_FORK_EPOCH: 0,
  }),
  Buffer.alloc(32, 0x01)
);

class Counters implements PqTelemetryMetrics {
  readonly counts = new Map<string, number>();
  readonly generated = {inc: (labels: {event: PqEvent}, value = 1) => this.add(`generated ${labels.event}`, value)};
  readonly dropped = {
    inc: (labels: {event: PqEvent; reason: string}, value = 1) =>
      this.add(`dropped ${labels.event} ${labels.reason}`, value),
  };
  readonly exportErrors = {inc: (value = 1) => this.add("exportErrors", value)};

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
        serviceName: "lodestar-bn",
        clientCommit: "v0/abcdef",
        proverLogInvRate: 2,
        genesisTime: 1_800_000_000,
        getCommitteesPerSlot: () => 2,
      },
      () => exporter,
      counters
    );
  });

  function expectValid(): void {
    for (const record of records) {
      const valid = validate(JSON.parse(JSON.stringify(record)));
      expect(valid, `${record.event_name}: ${JSON.stringify(validate.errors)}`).toBe(true);
    }
    expect(records.map((record) => record.event_seq)).toEqual(records.map((_, i) => i));
  }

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

  it("maps a record to log attributes without flattening its structures", () => {
    const attributes = toLogAttributes(records[0]);
    expect(attributes["eth.telemetry.schema_version"]).toBe("eth.telemetry/0.3");
    expect(attributes["eth.telemetry.event_seq"]).toBe(0);
    expect(attributes["pq.network"]).toBe(config.CONFIG_NAME);
    expect(attributes["pq.proof_parameters"]).toEqual({log_inverse_rate: 2});
    expect(attributes["error.type"]).toBeUndefined();
    expect(attributes["pq.data"]).toBeUndefined();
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
