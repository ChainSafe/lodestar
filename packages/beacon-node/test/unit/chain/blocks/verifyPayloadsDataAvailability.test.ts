import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName, NUMBER_OF_COLUMNS} from "@lodestar/params";
import {DataAvailabilityStatus} from "@lodestar/state-transition";
import {ColumnIndex, SignedBeaconBlock, gloas, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {PayloadError, PayloadErrorCode} from "../../../../src/chain/blocks/importExecutionPayload.js";
import {PayloadEnvelopeInput} from "../../../../src/chain/blocks/payloadEnvelopeInput/payloadEnvelopeInput.js";
import {PayloadEnvelopeInputSource} from "../../../../src/chain/blocks/payloadEnvelopeInput/types.js";
import {verifyPayloadsDataAvailability} from "../../../../src/chain/blocks/verifyPayloadsDataAvailability.js";
import {ClEvent, ClTelemetry, TelemetryRecord, TelemetrySession} from "../../../../src/chain/pq/telemetry/index.js";

const config = createChainForkConfig({SLOT_DURATION_MS: 12_000});

function buildPayloadEnvelopeInput({
  blobCount,
  sampledColumns,
  daOutOfRange = false,
  forkName = ForkName.gloas,
}: {
  blobCount: number;
  sampledColumns: ColumnIndex[];
  daOutOfRange?: boolean;
  forkName?: ForkName;
}): {
  payloadInput: PayloadEnvelopeInput;
  signedEnvelope: gloas.SignedExecutionPayloadEnvelope;
} {
  const block = ssz.gloas.SignedBeaconBlock.defaultValue();
  block.message.slot = 0;
  const commitments = Array.from({length: blobCount}, () => Buffer.alloc(48, 0x77));
  block.message.body.signedExecutionPayloadBid.message.blobKzgCommitments = commitments;

  const blockRoot = ssz.gloas.BeaconBlock.hashTreeRoot(block.message);
  const blockRootHex = toRootHex(blockRoot);

  const payloadInput = PayloadEnvelopeInput.createFromBlock({
    blockRootHex,
    block: block as SignedBeaconBlock<typeof ForkName.gloas>,
    forkName,
    sampledColumns,
    custodyColumns: sampledColumns,
    seenTimestampSec: Date.now() / 1000,
    source: PayloadEnvelopeInputSource.byRange,
    daOutOfRange,
  });

  const signedEnvelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
  signedEnvelope.message.beaconBlockRoot = blockRoot;

  payloadInput.addPayloadEnvelope({
    envelope: signedEnvelope,
    source: PayloadEnvelopeInputSource.gossip,
    seenTimestampSec: Date.now() / 1000,
  });

  return {payloadInput, signedEnvelope};
}

function buildColumnSidecar(index: ColumnIndex): gloas.DataColumnSidecar {
  const columnSidecar = ssz.gloas.DataColumnSidecar.defaultValue();
  columnSidecar.index = index;
  return columnSidecar;
}

describe("verifyPayloadsDataAvailability", () => {
  it("resolves immediately when payload has no blobs (NotRequired)", async () => {
    const {payloadInput} = buildPayloadEnvelopeInput({blobCount: 0, sampledColumns: [0, 1, 2, 3]});

    const controller = new AbortController();
    const {dataAvailabilityStatuses, availableTimeMs} = await verifyPayloadsDataAvailability(
      config,
      [payloadInput],
      controller.signal
    );

    expect(dataAvailabilityStatuses).toEqual([DataAvailabilityStatus.NotRequired]);
    expect(availableTimeMs).toBeGreaterThan(0);
  });

  it("resolves immediately when all sampled columns are already present", async () => {
    const sampled = [0, 1, 2, 3];
    const {payloadInput} = buildPayloadEnvelopeInput({blobCount: 1, sampledColumns: sampled});
    const completeSec = 1_700_000_002;
    for (const idx of sampled) {
      payloadInput.addColumn({
        columnSidecar: buildColumnSidecar(idx),
        source: PayloadEnvelopeInputSource.gossip,
        seenTimestampSec: completeSec,
      });
    }
    expect(payloadInput.hasAllData()).toBe(true);

    const controller = new AbortController();
    const {dataAvailabilityStatuses, availableTimeMs} = await verifyPayloadsDataAvailability(
      config,
      [payloadInput],
      controller.signal
    );
    expect(dataAvailabilityStatuses).toEqual([DataAvailabilityStatus.Available]);
    expect(availableTimeMs).toBe(completeSec * 1000);
  });

  it("waits for columns to arrive after envelope, then resolves", async () => {
    const sampled = [0, 1];
    const {payloadInput} = buildPayloadEnvelopeInput({blobCount: 1, sampledColumns: sampled});
    expect(payloadInput.hasAllData()).toBe(false);

    const controller = new AbortController();
    const verifyPromise = verifyPayloadsDataAvailability(config, [payloadInput], controller.signal);

    // Columns arrive asynchronously
    await new Promise((resolve) => setTimeout(resolve, 5));
    for (const idx of sampled) {
      payloadInput.addColumn({
        columnSidecar: buildColumnSidecar(idx),
        source: PayloadEnvelopeInputSource.gossip,
        seenTimestampSec: Date.now() / 1000,
      });
    }

    const {dataAvailabilityStatuses} = await verifyPromise;
    expect(dataAvailabilityStatuses).toEqual([DataAvailabilityStatus.Available]);
  });

  it("resolves when reconstruction threshold (>= NUMBER_OF_COLUMNS/2) is hit without any sampled column", async () => {
    const sampled = [0, 1, 2, 3];
    const {payloadInput} = buildPayloadEnvelopeInput({blobCount: 1, sampledColumns: sampled});

    // Add NUMBER_OF_COLUMNS/2 non-sampled columns — none match sampled, but reconstruction is guaranteed
    for (let i = 10; i < 10 + NUMBER_OF_COLUMNS / 2; i++) {
      payloadInput.addColumn({
        columnSidecar: buildColumnSidecar(i),
        source: PayloadEnvelopeInputSource.gossip,
        seenTimestampSec: Date.now() / 1000,
      });
    }

    expect(payloadInput.hasAllData()).toBe(true);
    expect(payloadInput.hasComputedAllData()).toBe(false);

    const controller = new AbortController();
    const {dataAvailabilityStatuses} = await verifyPayloadsDataAvailability(config, [payloadInput], controller.signal);
    expect(dataAvailabilityStatuses).toEqual([DataAvailabilityStatus.Available]);
  });

  describe("rejects after one slot when columns never arrive", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("gloas 12000ms", async () => {
      const {payloadInput} = buildPayloadEnvelopeInput({blobCount: 1, sampledColumns: [0, 1]});
      expect(payloadInput.hasAllData()).toBe(false);

      let outcome: unknown;
      const verifyPromise = verifyPayloadsDataAvailability(config, [payloadInput], new AbortController().signal).then(
        () => {
          outcome = "resolved";
        },
        (e) => {
          outcome = e;
        }
      );

      await vi.advanceTimersByTimeAsync(12_000 - 1);
      expect(outcome).toBeUndefined();

      await vi.advanceTimersByTimeAsync(1);
      await verifyPromise;
      expect(outcome).toBeInstanceOf(PayloadError);
      expect((outcome as PayloadError).type.code).toBe(PayloadErrorCode.DATA_UNAVAILABLE);
    });
  });

  it("rejects promptly when signal is aborted", async () => {
    const sampled = [0, 1];
    const {payloadInput} = buildPayloadEnvelopeInput({blobCount: 1, sampledColumns: sampled});
    expect(payloadInput.hasAllData()).toBe(false);

    const controller = new AbortController();
    const waitPromise = payloadInput.waitForAllData(60_000, controller.signal);
    controller.abort();
    await expect(waitPromise).rejects.toThrow();
  });

  it("emits OutOfRange when daOutOfRange=true and skips waiting for columns", async () => {
    const sampled = [0, 1];
    const {payloadInput} = buildPayloadEnvelopeInput({blobCount: 1, sampledColumns: sampled, daOutOfRange: true});

    // Even with blobs declared and no columns delivered, hasAllData should be true at construction
    expect(payloadInput.hasAllData()).toBe(true);

    const controller = new AbortController();
    const {dataAvailabilityStatuses} = await verifyPayloadsDataAvailability(config, [payloadInput], controller.signal);
    expect(dataAvailabilityStatuses).toEqual([DataAvailabilityStatus.OutOfRange]);
  });
});

describe("verifyPayloadsDataAvailability / telemetry", () => {
  let records: TelemetryRecord[];
  let session: TelemetrySession;
  let cl: ClTelemetry;

  beforeEach(() => {
    records = [];
    session = new TelemetrySession(
      {nodeId: "lodestar-1", serviceName: "lodestar-bn"},
      () => ({export: (record) => void records.push(record), close: async () => {}}),
      null,
      testLogger()
    );
    cl = new ClTelemetry(
      createBeaconConfig(config, Buffer.alloc(32)),
      {deploymentRef: "test", clientCommit: "test", genesisTime: 0, slotDurationMs: 12_000, getCurrentSlot: () => 0},
      session
    );
    return async () => session.close();
  });

  function decisions(): [unknown, unknown][] {
    return records
      .filter((record) => record.event_name === ClEvent.objectStage)
      .map(({data}) => {
        expect(data.stage).toBe("data_availability");
        return [data.outcome, data.reason];
      });
  }

  it("records the decision on data present at once, and on data that arrives later", async () => {
    const {payloadInput: present} = buildPayloadEnvelopeInput({blobCount: 0, sampledColumns: [0]});
    const {payloadInput: later} = buildPayloadEnvelopeInput({blobCount: 1, sampledColumns: [0]});
    const verified = verifyPayloadsDataAvailability(config, [present, later], new AbortController().signal, cl);
    expect(decisions()).toEqual([["success", "none"]]);
    later.addColumn({
      columnSidecar: buildColumnSidecar(0),
      source: PayloadEnvelopeInputSource.gossip,
      seenTimestampSec: Date.now() / 1000,
    });
    await verified;
    expect(decisions()).toEqual([
      ["success", "none"],
      ["success", "none"],
    ]);
  });

  it("records data present without a wait once for an envelope, unless a wait ran", async () => {
    const {payloadInput: present} = buildPayloadEnvelopeInput({blobCount: 0, sampledColumns: [0]});
    await verifyPayloadsDataAvailability(config, [present], new AbortController().signal, cl);
    await verifyPayloadsDataAvailability(config, [present], new AbortController().signal, cl);
    expect(decisions()).toEqual([["success", "none"]]);

    const controller = new AbortController();
    const {payloadInput: later} = buildPayloadEnvelopeInput({blobCount: 1, sampledColumns: [0]});
    const aborted = verifyPayloadsDataAvailability(config, [later], controller.signal, cl);
    controller.abort();
    await expect(aborted).rejects.toThrow();
    later.addColumn({
      columnSidecar: buildColumnSidecar(0),
      source: PayloadEnvelopeInputSource.gossip,
      seenTimestampSec: Date.now() / 1000,
    });
    // Its retry finds the data that arrived since, the first decision of success on it
    await verifyPayloadsDataAvailability(config, [later], new AbortController().signal, cl);
    await verifyPayloadsDataAvailability(config, [later], new AbortController().signal, cl);
    expect(decisions()).toEqual([
      ["success", "none"],
      ["cancelled", "cancelled"],
      ["success", "none"],
    ]);
  });

  it("records no decision for an envelope that bypasses it outside the data availability window", async () => {
    const {payloadInput} = buildPayloadEnvelopeInput({blobCount: 1, sampledColumns: [0], daOutOfRange: true});
    const {dataAvailabilityStatuses} = await verifyPayloadsDataAvailability(
      config,
      [payloadInput],
      new AbortController().signal,
      cl
    );
    expect(dataAvailabilityStatuses).toEqual([DataAvailabilityStatus.OutOfRange]);
    expect(decisions()).toEqual([]);
  });

  it("records a wait that reaches its timeout, and one that is aborted", async () => {
    vi.useFakeTimers();
    try {
      const {payloadInput: timedOut} = buildPayloadEnvelopeInput({blobCount: 1, sampledColumns: [0]});
      const timeout = verifyPayloadsDataAvailability(config, [timedOut], new AbortController().signal, cl);
      const assertion = expect(timeout).rejects.toBeInstanceOf(PayloadError);
      await vi.advanceTimersByTimeAsync(12_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }

    const controller = new AbortController();
    const {payloadInput: aborted} = buildPayloadEnvelopeInput({blobCount: 1, sampledColumns: [0]});
    const abort = verifyPayloadsDataAvailability(config, [aborted], controller.signal, cl);
    controller.abort();
    await expect(abort).rejects.toThrow();

    expect(decisions()).toEqual([
      ["error", "timeout"],
      ["cancelled", "cancelled"],
    ]);
  });
});

describe("PayloadEnvelopeInput.waitForEnvelopeAndAllData", () => {
  function buildPayloadInputNoEnvelope({
    blobCount,
    sampledColumns,
  }: {
    blobCount: number;
    sampledColumns: ColumnIndex[];
  }): {payloadInput: PayloadEnvelopeInput; signedEnvelope: gloas.SignedExecutionPayloadEnvelope} {
    const block = ssz.gloas.SignedBeaconBlock.defaultValue();
    block.message.slot = 0;
    const commitments = Array.from({length: blobCount}, () => Buffer.alloc(48, 0x77));
    block.message.body.signedExecutionPayloadBid.message.blobKzgCommitments = commitments;

    const blockRoot = ssz.gloas.BeaconBlock.hashTreeRoot(block.message);
    const blockRootHex = toRootHex(blockRoot);

    const payloadInput = PayloadEnvelopeInput.createFromBlock({
      blockRootHex,
      block: block as SignedBeaconBlock<typeof ForkName.gloas>,
      forkName: ForkName.gloas,
      sampledColumns,
      custodyColumns: sampledColumns,
      seenTimestampSec: Date.now() / 1000,
      source: PayloadEnvelopeInputSource.byRange,
      daOutOfRange: false,
    });

    const signedEnvelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
    signedEnvelope.message.beaconBlockRoot = blockRoot;

    return {payloadInput, signedEnvelope};
  }

  it("resolves immediately when already complete", async () => {
    const {payloadInput} = buildPayloadEnvelopeInput({blobCount: 0, sampledColumns: [0, 1, 2, 3]});
    expect(payloadInput.isComplete()).toBe(true);

    await expect(payloadInput.waitForEnvelopeAndAllData(60_000)).resolves.toBe(payloadInput);
  });

  it("waits for envelope and columns, then resolves", async () => {
    const sampled = [0, 1];
    const {payloadInput, signedEnvelope} = buildPayloadInputNoEnvelope({blobCount: 1, sampledColumns: sampled});
    expect(payloadInput.isComplete()).toBe(false);

    const controller = new AbortController();
    const waitPromise = payloadInput.waitForEnvelopeAndAllData(60_000, controller.signal);

    // Envelope + columns arrive asynchronously
    await new Promise((resolve) => setTimeout(resolve, 5));
    payloadInput.addPayloadEnvelope({
      envelope: signedEnvelope,
      source: PayloadEnvelopeInputSource.gossip,
      seenTimestampSec: Date.now() / 1000,
    });
    for (const idx of sampled) {
      payloadInput.addColumn({
        columnSidecar: buildColumnSidecar(idx),
        source: PayloadEnvelopeInputSource.gossip,
        seenTimestampSec: Date.now() / 1000,
      });
    }

    await expect(waitPromise).resolves.toBe(payloadInput);
    expect(payloadInput.isComplete()).toBe(true);
  });

  it("rejects with timeout when envelope never arrives", async () => {
    const sampled = [0, 1];
    const {payloadInput} = buildPayloadInputNoEnvelope({blobCount: 1, sampledColumns: sampled});
    // Columns complete, but no envelope
    for (const idx of sampled) {
      payloadInput.addColumn({
        columnSidecar: buildColumnSidecar(idx),
        source: PayloadEnvelopeInputSource.gossip,
        seenTimestampSec: Date.now() / 1000,
      });
    }
    expect(payloadInput.hasAllData()).toBe(true);
    expect(payloadInput.isComplete()).toBe(false);

    await expect(payloadInput.waitForEnvelopeAndAllData(10)).rejects.toThrow();
  });

  it("rejects with timeout when columns never arrive", async () => {
    const sampled = [0, 1];
    const {payloadInput, signedEnvelope} = buildPayloadInputNoEnvelope({blobCount: 1, sampledColumns: sampled});
    payloadInput.addPayloadEnvelope({
      envelope: signedEnvelope,
      source: PayloadEnvelopeInputSource.gossip,
      seenTimestampSec: Date.now() / 1000,
    });
    expect(payloadInput.hasAllData()).toBe(false);
    expect(payloadInput.isComplete()).toBe(false);

    await expect(payloadInput.waitForEnvelopeAndAllData(10)).rejects.toThrow();
  });

  it("rejects promptly when signal is aborted", async () => {
    const sampled = [0, 1];
    const {payloadInput} = buildPayloadInputNoEnvelope({blobCount: 1, sampledColumns: sampled});

    const controller = new AbortController();
    const waitPromise = payloadInput.waitForEnvelopeAndAllData(60_000, controller.signal);
    controller.abort();
    await expect(waitPromise).rejects.toThrow();
  });
});

describe("PayloadEnvelopeInput.waitForAllData", () => {
  it("resolves on reconstruction threshold without resolving waitForComputedAllData", async () => {
    const sampled = [0, 1, 2, 3];
    const {payloadInput} = buildPayloadEnvelopeInput({blobCount: 1, sampledColumns: sampled});

    let allDataResolved = false;
    let computedAllDataResolved = false;
    const controller = new AbortController();
    payloadInput.waitForAllData(60_000, controller.signal).then(
      () => {
        allDataResolved = true;
      },
      () => {
        /* ignore abort */
      }
    );
    payloadInput.waitForComputedAllData(60_000, controller.signal).then(
      () => {
        computedAllDataResolved = true;
      },
      () => {
        /* ignore abort */
      }
    );

    for (let i = 10; i < 10 + NUMBER_OF_COLUMNS / 2; i++) {
      payloadInput.addColumn({
        columnSidecar: buildColumnSidecar(i),
        source: PayloadEnvelopeInputSource.gossip,
        seenTimestampSec: Date.now() / 1000,
      });
    }

    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(allDataResolved).toBe(true);
    expect(computedAllDataResolved).toBe(false);

    controller.abort();
    // Let the aborted computedAllData promise settle before the test exits
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
});
