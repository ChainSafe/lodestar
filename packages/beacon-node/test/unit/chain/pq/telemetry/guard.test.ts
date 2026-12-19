import {MockInstance, afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkAll} from "@lodestar/params";
import {SignedBeaconBlock, gloas, ssz} from "@lodestar/types";
import {LogLevel, Logger} from "@lodestar/utils";
import {InsertOutcome} from "../../../../../src/chain/opPools/types.js";
import {
  ClTelemetry,
  PqTelemetry,
  PqTelemetryExporter,
  TelemetryGuard,
  TelemetryRecord,
  TelemetrySession,
  captureRawTimePoint,
} from "../../../../../src/chain/pq/telemetry/index.js";
import {ExecutionPayloadStatus} from "../../../../../src/execution/engine/interface.js";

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

const TOPIC = "/eth2/01020304/beacon_aggregate_and_proof/ssz_snappy";
const GOSSIP_ID = `0x${"ab".repeat(20)}`;
const ROOT = `0x${"11".repeat(32)}`;

function getBlock(slot: number): SignedBeaconBlock<ForkAll> {
  const block = ssz.izar.SignedBeaconBlock.defaultValue();
  block.message.slot = slot;
  return block;
}

function getEnvelope(slot: number): gloas.SignedExecutionPayloadEnvelope {
  const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
  envelope.message.payload.slotNumber = slot;
  return envelope;
}

describe("TelemetryGuard", () => {
  let logger: Logger;
  let warn: MockInstance<Logger[LogLevel.warn]>;

  beforeEach(() => {
    vi.useFakeTimers();
    logger = testLogger();
    warn = vi.spyOn(logger, LogLevel.warn).mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives what a hook returns, and nothing of one that throws", () => {
    const guard = new TelemetryGuard(logger);
    expect(guard.run("returns", () => 7)).toBe(7);
    expect(
      guard.run("throws", () => {
        throw Error("broken");
      })
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toEqual({hook: "throws", unlogged: 0});
  });

  it("logs a hook that keeps failing once a minute, with how often it failed in between", () => {
    const guard = new TelemetryGuard(logger);
    const fail = (hook: string): void => {
      guard.run(hook, () => {
        throw Error("broken");
      });
    };

    for (let i = 0; i < 100; i++) fail("a");
    fail("b");
    expect(warn.mock.calls.map((call) => call[1])).toEqual([
      {hook: "a", unlogged: 0},
      {hook: "b", unlogged: 0},
    ]);

    vi.advanceTimersByTime(60_000);
    fail("a");
    expect(warn.mock.calls[2][1]).toEqual({hook: "a", unlogged: 99});
  });

  it("does not throw when its logger does", () => {
    warn.mockImplementation(() => {
      throw Error("no log");
    });
    const guard = new TelemetryGuard(logger);
    expect(() =>
      guard.run("throws", () => {
        throw Error("broken");
      })
    ).not.toThrow();
  });
});

describe("telemetry that fails", () => {
  let records: TelemetryRecord[];
  let isExporterBroken: boolean;
  let isHeadStateMissing: boolean;
  let warn: MockInstance<Logger[LogLevel.warn]>;
  let session: TelemetrySession;
  let pqTelemetry: PqTelemetry;
  let cl: ClTelemetry;

  beforeEach(() => {
    records = [];
    isExporterBroken = false;
    isHeadStateMissing = false;
    const exporter: PqTelemetryExporter = {
      export: (record) => {
        if (isExporterBroken) throw Error("exporter broken");
        records.push(record);
      },
      close: async () => {
        if (isExporterBroken) throw Error("exporter broken");
      },
    };
    const logger = testLogger();
    warn = vi.spyOn(logger, LogLevel.warn).mockImplementation(() => {});
    session = new TelemetrySession({nodeId: "lodestar-1", serviceName: "lodestar-bn"}, () => exporter, null, logger);
    pqTelemetry = new PqTelemetry(
      config,
      {
        nodeId: "lodestar-1",
        clientCommit: "v0/abcdef",
        proverLogInvRate: 2,
        genesisTime: 1_800_000_000,
        getCommitteesPerSlot: () => {
          if (isHeadStateMissing) throw Error("no head state");
          return 2;
        },
      },
      session
    );
    cl = new ClTelemetry(
      config,
      {nodeId: "lodestar-1", clientCommit: "v0/abcdef", genesisTime: 1_800_000_000, slotDurationMs: 10},
      session
    );
    records = [];
    return async () => {
      isExporterBroken = false;
      await session.close();
    };
  });

  function failedHooks(): string[] {
    return warn.mock.calls.map((call) => (call[1] as {hook: string}).hook);
  }

  /** Every hook the chain, the network and the API call, of both families */
  async function callEveryHook(): Promise<void> {
    const signed = ssz.izar.SignedAggregateAndProof.defaultValue();
    const bytes = new Uint8Array(16);
    pqTelemetry.committeeDuty(10, 1, 160, 2);
    pqTelemetry.proposalDuty(11);
    pqTelemetry.closeCollection(10, 1, 160, 150);
    pqTelemetry.endCommitteeDuty(10, 2, "no_inputs");
    pqTelemetry.proposalSelected(11, ROOT, {attestations: [], proof: new Uint8Array(4), source: "merged"});
    for (const publish of [pqTelemetry.proposalPublication(11), pqTelemetry.aggregatePublication(signed)]) {
      publish?.requested(TOPIC, bytes);
      publish?.returned(3);
      publish?.failed(Error("publish failed"));
    }
    pqTelemetry.aggregateReceived(TOPIC, GOSSIP_ID, bytes);
    const aggregate = pqTelemetry.aggregateAttempt(bytes);
    aggregate?.onQueued();
    aggregate?.onValidationStart(signed, bytes.length);
    await aggregate?.timeProofVerify(async () => true);
    aggregate?.onValidated(160);
    aggregate?.onPool(InsertOutcome.NewData);
    aggregate?.onPoolError();
    aggregate?.onRefused(Error("refused"));
    aggregate?.onMalformed();
    const waggleAggregate = ssz.izar.SignedPqAggregate.defaultValue();
    const rawNow = captureRawTimePoint();
    const wagglePub = pqTelemetry.waggleAggregatePublication(waggleAggregate);
    wagglePub?.({outcome: "accepted", invoked: rawNow, at: rawNow});
    const id = {headerRoot: ssz.Root.defaultValue(), slot: 10, aggregatorIndex: 1};
    const waggleAttempt = pqTelemetry.waggleAggregateReceived(TOPIC, {
      id,
      trackingId: "waggle-track-1",
      reconstructionReady: rawNow,
    });
    waggleAttempt?.onValidationStart(signed.message, null);
    waggleAttempt?.onValidated(160);
    waggleAttempt?.onPool(InsertOutcome.NewData);
    pqTelemetry.waggleAggregateIncomplete({
      topic: TOPIC,
      id,
      trackingId: "waggle-track-2",
      terminal: rawNow,
      outcome: "expired",
      reason: "timeout",
      reconstructionReady: null,
    });
    pqTelemetry.aggregateTraffic({
      windows: [{topic: TOPIC, startMonoNs: process.hrtime.bigint(), counts: new Array(40).fill(0)}],
      lostWindows: 1,
    });
    await pqTelemetry.committeeOperation(10, 1, 160, 150).run("committee", async () => ({proof: new Uint8Array(8)}));
    await pqTelemetry
      .mergePlan(11, [10])
      .call(2, 0, 1)
      .run("proposal", async () => ({proof: new Uint8Array(8)}));

    const block = getBlock(20);
    const envelope = getEnvelope(20);
    const blockBytes = new Uint8Array(8);
    cl.received("beacon_block", TOPIC, GOSSIP_ID, blockBytes);
    const attempt = cl.attempt(blockBytes);
    attempt?.onAdmitted();
    attempt?.onDecodeStart();
    attempt?.onDecoded(() => ({kind: "beacon_block"}));
    attempt?.onValidationStart();
    attempt?.onAccepted(block, () => ({kind: "beacon_block"}));
    attempt?.onRefused(Error("refused"));
    attempt?.onDecodeFailed();
    attempt?.onNotDecoded(Error("not decoded"));
    attempt?.expire();
    cl.noteSubmission(block, ROOT, true);
    for (const publish of [cl.blockPublication(block), cl.envelopePublication(envelope)]) {
      publish.requested(TOPIC, blockBytes);
      publish.returned(3);
      publish.failed(Error("publish failed"));
    }
    cl.blockImported(block, ROOT);
    cl.envelopeDataAvailability(envelope, true);
    const answered = Promise.resolve({status: ExecutionPayloadStatus.VALID});
    cl.envelopeExecution(envelope, answered);
    await answered;
    cl.envelopeImported(envelope);
  }

  it("records every hook while it works", async () => {
    await callEveryHook();
    expect(records.length).toBeGreaterThan(15);
    expect(failedHooks()).toEqual([]);
  });

  it("keeps an exporter that throws from every hook", async () => {
    isExporterBroken = true;
    await callEveryHook();
    expect(records).toEqual([]);
    expect(failedHooks().length).toBeGreaterThan(10);
    await expect(session.close()).resolves.toBeUndefined();
  });

  it("keeps a record that cannot be built from every hook", async () => {
    isHeadStateMissing = true;
    await callEveryHook();
    expect(failedHooks()).toContain("pq.committeeDuty");
    expect(failedHooks()).toContain("pq.operationAdmitted");

    const attempt = (() => {
      const bytes = new Uint8Array(4);
      cl.received("beacon_block", TOPIC, GOSSIP_ID, bytes);
      return cl.attempt(bytes);
    })();
    const noObject = (): never => {
      throw Error("no object");
    };
    expect(() => attempt?.onDecoded(noObject)).not.toThrow();
    expect(() => attempt?.onAccepted(getBlock(21), noObject)).not.toThrow();
    expect(failedHooks()).toContain("cl.attempt.onDecoded");
  });

  it.each([
    {name: "admitted", breakAfter: 0},
    {name: "completed", breakAfter: 1},
  ])("gives the proof of the prover when the operation cannot be recorded as $name", async ({breakAfter}) => {
    const proven = {proof: new Uint8Array(1234)};
    let exported = 0;
    const exporter: PqTelemetryExporter = {
      export: () => {
        if (exported++ >= breakAfter + 2) throw Error("exporter broken");
      },
      close: async () => {},
    };
    const telemetry = new PqTelemetry(
      config,
      {nodeId: "n", clientCommit: "c", proverLogInvRate: 2, genesisTime: 1_800_000_000, getCommitteesPerSlot: () => 2},
      new TelemetrySession({nodeId: "n", serviceName: "s"}, () => exporter, null, testLogger())
    );
    // The context and the duty are exported before the operation is
    telemetry.committeeDuty(10, 1, 160, 2);

    await expect(telemetry.committeeOperation(10, 1, 160, 150).run("committee", async () => proven)).resolves.toBe(
      proven
    );
    await telemetry.close();
  });

  it("rethrows what the prover throws, whether or not the operation can be recorded", async () => {
    const proverError = Error("prover failed");
    const prove = async (): Promise<{proof: Uint8Array}> => {
      throw proverError;
    };
    await expect(pqTelemetry.committeeOperation(10, 1, 160, 150).run("committee", prove)).rejects.toBe(proverError);
    expect(records.at(-1)?.data).toMatchObject({outcome: "failed", reason: "backend_error"});

    isExporterBroken = true;
    await expect(pqTelemetry.committeeOperation(10, 1, 160, 150).run("committee", prove)).rejects.toBe(proverError);
    await expect(pqTelemetry.mergePlan(12, [10]).call(2, 0, 1).run("proposal", prove)).rejects.toBe(proverError);
  });

  it("does not reject for an answer of the engine it cannot record, nor for a call that rejects", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      isExporterBroken = true;
      const answered = Promise.resolve({status: ExecutionPayloadStatus.VALID});
      cl.envelopeExecution(getEnvelope(30), answered);
      const rejected = Promise.reject(Error("engine offline"));
      cl.envelopeExecution(getEnvelope(31), rejected);
      await answered;
      await rejected.catch(() => {});
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      expect(failedHooks()).toEqual(["cl.envelopeExecution"]);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("gives an observer of nothing when one cannot be made", () => {
    const observer = session.publishObserver("test.publish", () => {
      throw Error("cannot observe");
    });
    expect(() => {
      observer.requested(TOPIC, new Uint8Array(1));
      observer.returned(1);
      observer.failed(Error("x"));
    }).not.toThrow();
    expect(failedHooks()).toEqual(["test.publish"]);
  });
});
