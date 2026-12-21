import {MockInstance, afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig, defaultChainConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {izar, ssz} from "@lodestar/types";
import {LogLevel, Logger} from "@lodestar/utils";
import {
  ClTelemetry,
  PqTelemetryExporter,
  TelemetryGuard,
  TelemetryRecord,
  TelemetrySession,
} from "../../../../../src/chain/pq/telemetry/index.js";
import {ExecutionPayloadStatus} from "../../../../../src/execution/engine/interface.js";

// Blocks are measured from gloas on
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
  },
  Buffer.alloc(32, 0x01)
);

const TOPIC = "/eth2/01020304/beacon_block/ssz_snappy";
const GOSSIP_ID = `0x${"ab".repeat(20)}`;
const ROOT = `0x${"11".repeat(32)}`;

function getBlock(slot: number): izar.SignedBeaconBlock {
  const block = ssz.izar.SignedBeaconBlock.defaultValue();
  block.message.slot = slot;
  return block;
}

function getEnvelope(slot: number): izar.SignedExecutionPayloadEnvelope {
  const envelope = ssz.izar.SignedExecutionPayloadEnvelope.defaultValue();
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

  it("counts every failure, those it does not log too", () => {
    const counted: string[] = [];
    const guard = new TelemetryGuard(logger, (hook) => {
      counted.push(hook);
    });
    for (let i = 0; i < 3; i++) {
      guard.run("a", () => {
        throw Error("broken");
      });
    }
    expect(counted).toEqual(["a", "a", "a"]);
    expect(warn).toHaveBeenCalledTimes(1);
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
  let warn: MockInstance<Logger[LogLevel.warn]>;
  let session: TelemetrySession;
  let cl: ClTelemetry;

  beforeEach(() => {
    records = [];
    isExporterBroken = false;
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
    cl = new ClTelemetry(
      config,
      {
        deploymentRef: "run-1/nodes.json",
        clientCommit: "v0/abcdef",
        genesisTime: 1_800_000_000,
        slotDurationMs: 10,
        getCurrentSlot: () => 0,
      },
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

  async function callEveryHook(): Promise<void> {
    const block = getBlock(20);
    const envelope = getEnvelope(20);
    const blockBytes = new Uint8Array(8);
    cl.received("beacon_block", TOPIC, GOSSIP_ID, blockBytes);
    const attempt = cl.attempt(blockBytes);
    attempt?.onSubmitted();
    attempt?.onQueued(null);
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
    cl.envelopeDataAvailable(envelope);
    const answered = Promise.resolve({status: ExecutionPayloadStatus.VALID});
    cl.envelopeExecution(envelope, answered);
    await answered;
    cl.envelopeImported(envelope);
  }

  it("records every hook while it works", async () => {
    await callEveryHook();
    expect(records).toHaveLength(8);
    expect(failedHooks()).toEqual([]);
  });

  it("keeps an exporter that throws from every hook", async () => {
    isExporterBroken = true;
    await callEveryHook();
    expect(records).toEqual([]);
    expect(failedHooks()).toEqual([
      "cl.received",
      "cl.blockPublication",
      "cl.envelopePublication",
      "cl.blockImported",
      "cl.envelopeDataAvailability",
      "cl.envelopeExecution",
      "cl.envelopeImported",
    ]);
    await expect(session.close()).resolves.toBeUndefined();
  });

  it("contains failures while reading a decoded object", () => {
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
    const observer = session.publishObserver("cl.blockPublication", () => {
      throw Error("cannot observe");
    });
    expect(() => {
      observer.requested(TOPIC, new Uint8Array(1));
      observer.returned(1);
      observer.failed(Error("x"));
    }).not.toThrow();
    expect(failedHooks()).toEqual(["cl.blockPublication"]);
  });
});
