import {beforeAll, describe, expect, it} from "vitest";
import {
  ForkName,
  MAX_COMMITTEES_PER_SLOT_PQ,
  MAX_VALIDATORS_PER_COMMITTEE,
  SLOTS_PER_EPOCH,
  TARGET_COMMITTEE_SIZE,
} from "@lodestar/params";
import {chainConfig as mainnetChainConfig} from "../../src/chainConfig/configs/mainnet.js";
import {chainConfig as minimalChainConfig} from "../../src/chainConfig/configs/minimal.js";
import {chainConfig} from "../../src/default.js";
import {ChainConfig, createChainConfig, createForkConfig, validateCommitteeCountsAtGenesis} from "../../src/index.js";

describe("createChainConfig", () => {
  it("rejects gas limit schedule entries before Gloas", () => {
    expect(() =>
      createChainConfig({
        GLOAS_FORK_EPOCH: 10,
        GAS_LIMIT_SCHEDULE: [{EPOCH: 9, GAS_LIMIT: 60_000_000}],
      })
    ).toThrow("must be greater than or equal to GLOAS_FORK_EPOCH 10");
  });

  it("takes committee counts that are distinct powers of two up to the cap, on a pq genesis", () => {
    const rotating = {PQ_FORK_EPOCH: 0, X_MAX_COMMITTEE_COUNT_PER_SLOT: 4};
    expect(createChainConfig({...rotating, X_COMMITTEE_COUNTS: [4, 2, 1]}).X_COMMITTEE_COUNTS).toEqual([4, 2, 1]);
    expect(createChainConfig({...rotating, X_COMMITTEE_COUNTS: [1, 4]}).X_COMMITTEE_COUNTS).toEqual([1, 4]);
    expect(createChainConfig({}).X_COMMITTEE_COUNTS).toEqual([]);

    for (const [counts, error] of [
      [[0], "between 1 and X_MAX_COMMITTEE_COUNT_PER_SLOT 4"],
      [[1.5], "between 1 and X_MAX_COMMITTEE_COUNT_PER_SLOT 4"],
      [[2, 8], "between 1 and X_MAX_COMMITTEE_COUNT_PER_SLOT 4"],
      [[3], "must be a power of two"],
      [[2, 1, 2], "is repeated"],
    ] as const) {
      expect(() => createChainConfig({...rotating, X_COMMITTEE_COUNTS: [...counts]}), `counts ${counts}`).toThrow(
        error
      );
    }
    expect(() => createChainConfig({...rotating, PQ_FORK_EPOCH: 1, X_COMMITTEE_COUNTS: [2, 1]})).toThrow(
      "needs PQ_FORK_EPOCH 0"
    );
    for (const maxCount of [0, MAX_COMMITTEES_PER_SLOT_PQ + 1]) {
      expect(() => createChainConfig({X_MAX_COMMITTEE_COUNT_PER_SLOT: maxCount}), `cap ${maxCount}`).toThrow(
        "Invalid X_MAX_COMMITTEE_COUNT_PER_SLOT"
      );
    }
  });

  it("holds committee counts to what the validators of genesis fill", () => {
    const rotating = createChainConfig({
      PQ_FORK_EPOCH: 0,
      X_MAX_COMMITTEE_COUNT_PER_SLOT: 4,
      X_COMMITTEE_COUNTS: [4, 2, 1],
    });
    const fillsFourCommittees = 4 * SLOTS_PER_EPOCH * TARGET_COMMITTEE_SIZE;
    validateCommitteeCountsAtGenesis(rotating, fillsFourCommittees);
    expect(() => validateCommitteeCountsAtGenesis(rotating, fillsFourCommittees - 1)).toThrow(
      "Invalid X_COMMITTEE_COUNTS[0] value 4"
    );

    const single = createChainConfig({PQ_FORK_EPOCH: 0, X_COMMITTEE_COUNTS: [1]});
    const fillsOneCommittee = SLOTS_PER_EPOCH * MAX_VALIDATORS_PER_COMMITTEE;
    validateCommitteeCountsAtGenesis(single, fillsOneCommittee);
    validateCommitteeCountsAtGenesis(single, SLOTS_PER_EPOCH);
    expect(() => validateCommitteeCountsAtGenesis(single, fillsOneCommittee + 1)).toThrow(
      "exceed MAX_VALIDATORS_PER_COMMITTEE"
    );
    expect(() => validateCommitteeCountsAtGenesis(single, SLOTS_PER_EPOCH - 1)).toThrow(
      "Invalid X_COMMITTEE_COUNTS[0] value 1"
    );
  });
});

describe("getSlotComponentDurationMs", () => {
  it.each([
    {slotDurationMs: 12_000, basisPoints: 3333, expected: 4000},
    {slotDurationMs: 12_000, basisPoints: 6667, expected: 8000},
    {slotDurationMs: 12_000, basisPoints: 1667, expected: 2000},
    {slotDurationMs: 12_000, basisPoints: 2500, expected: 3000},
    {slotDurationMs: 6_000, basisPoints: 3333, expected: 2000},
    {slotDurationMs: 6_000, basisPoints: 6667, expected: 4000},
    // every mainnet basis-point value is exact at a 10 s slot
    {slotDurationMs: 10_000, basisPoints: 3333, expected: 3333},
    {slotDurationMs: 10_000, basisPoints: 1667, expected: 1667},
    {slotDurationMs: 10_000, basisPoints: 2500, expected: 2500},
  ])("$basisPoints bps of a $slotDurationMs ms slot is $expected ms", ({slotDurationMs, basisPoints, expected}) => {
    const config = createForkConfig({...chainConfig, SLOT_DURATION_MS: slotDurationMs});

    expect(config.getSlotComponentDurationMs(ForkName.phase0, basisPoints)).toBe(expected);
  });
});

describe("pq aggregator schedule", () => {
  const config = createForkConfig({...chainConfig, SLOT_DURATION_MS: 12_000});

  // https://github.com/ethereum/consensus-specs/blob/4595f0fc9be7e3611f0187a2ff5fee00e120f751/specs/_features/pq/validator.md#construct-aggregate
  it.each([
    {position: 0, cutoffMs: 4800, dueMs: 7200},
    {position: 1, cutoffMs: 5400, dueMs: 7800},
    {position: 2, cutoffMs: 6000, dueMs: 8400},
    {position: 3, cutoffMs: 6600, dueMs: 9000},
  ])(
    "the aggregator at position $position stops collecting at $cutoffMs ms and is due at $dueMs ms",
    ({position, cutoffMs, dueMs}) => {
      expect(config.getAggregationCutoffMs(ForkName.pq, position)).toBe(cutoffMs);
      expect(config.getAggregateDueMs(ForkName.pq, position)).toBe(dueMs);
    }
  );

  it("leaves the aggregate deadline of earlier forks as it was", () => {
    expect(config.getAggregateDueMs(ForkName.gloas)).toBe(6000);
    expect(config.getAggregateDueMs(ForkName.electra)).toBe(8000);
  });
});

describe("getMaxBlobsPerBlock", () => {
  let defaultConfig: ChainConfig;

  beforeAll(() => {
    // Force tests to run on fulu fork
    defaultConfig = {
      ...chainConfig,
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
    };
  });

  it("should return MAX_BLOBS_PER_BLOCK_ELECTRA if BLOB_SCHEDULE is empty", () => {
    const config = createForkConfig({...defaultConfig, BLOB_SCHEDULE: []});

    expect(config.getMaxBlobsPerBlock(0)).toEqual(defaultConfig.MAX_BLOBS_PER_BLOCK_ELECTRA);
  });

  it("should return same value for passed epochs if there is only a single BLOB_SCHEDULE entry", () => {
    const config = createForkConfig({
      ...defaultConfig,
      BLOB_SCHEDULE: [{EPOCH: 0, MAX_BLOBS_PER_BLOCK: 10}],
    });

    expect(config.getMaxBlobsPerBlock(0)).toEqual(10);
    expect(config.getMaxBlobsPerBlock(5)).toEqual(10);
    expect(config.getMaxBlobsPerBlock(10)).toEqual(10);
  });

  it("should select correct value for passed epoch based on BLOB_SCHEDULE thresholds", () => {
    const config = createForkConfig({
      ...defaultConfig,
      BLOB_SCHEDULE: [
        {EPOCH: 0, MAX_BLOBS_PER_BLOCK: 1},
        {EPOCH: 2, MAX_BLOBS_PER_BLOCK: 2},
        {EPOCH: 4, MAX_BLOBS_PER_BLOCK: 3},
      ],
    });

    expect(config.getMaxBlobsPerBlock(0)).toEqual(1);
    expect(config.getMaxBlobsPerBlock(1)).toEqual(1);
    expect(config.getMaxBlobsPerBlock(2)).toEqual(2);
    expect(config.getMaxBlobsPerBlock(3)).toEqual(2);
    expect(config.getMaxBlobsPerBlock(4)).toEqual(3);
    expect(config.getMaxBlobsPerBlock(100)).toEqual(3);
  });

  it("should return correct values if BLOB_SCHEDULE entries are unsorted", () => {
    const config = createForkConfig({
      ...defaultConfig,
      BLOB_SCHEDULE: [
        {EPOCH: 15, MAX_BLOBS_PER_BLOCK: 1},
        {EPOCH: 5, MAX_BLOBS_PER_BLOCK: 3},
        {EPOCH: 10, MAX_BLOBS_PER_BLOCK: 5},
      ],
    });
    expect(config.getMaxBlobsPerBlock(5)).toEqual(3);
    expect(config.getMaxBlobsPerBlock(6)).toEqual(3);
    expect(config.getMaxBlobsPerBlock(10)).toEqual(5);
    expect(config.getMaxBlobsPerBlock(14)).toEqual(5);
    expect(config.getMaxBlobsPerBlock(15)).toEqual(1);
    expect(config.getMaxBlobsPerBlock(16)).toEqual(1);
  });

  it("should return MAX_BLOBS_PER_BLOCK_ELECTRA if epoch is below lowest configured BLOB_SCHEDULE epoch", () => {
    const config = createForkConfig({
      ...defaultConfig,
      BLOB_SCHEDULE: [
        {EPOCH: 5, MAX_BLOBS_PER_BLOCK: 3},
        {EPOCH: 10, MAX_BLOBS_PER_BLOCK: 5},
        {EPOCH: 15, MAX_BLOBS_PER_BLOCK: 2},
      ],
    });
    expect(config.getMaxBlobsPerBlock(0)).toEqual(defaultConfig.MAX_BLOBS_PER_BLOCK_ELECTRA);
  });
});

describe("getScheduledGasLimit", () => {
  it("returns undefined before Gloas even when a schedule entry is active", () => {
    const config = createForkConfig({
      ...chainConfig,
      GLOAS_FORK_EPOCH: 10,
      GAS_LIMIT_SCHEDULE: [{EPOCH: 0, GAS_LIMIT: 60_000_000}],
    });

    expect(config.getScheduledGasLimit(9)).toBeUndefined();
    expect(config.getScheduledGasLimit(10)).toBe(60_000_000);
  });

  it("returns undefined when no schedule entry is active post-Gloas", () => {
    const config = createForkConfig({
      ...chainConfig,
      GLOAS_FORK_EPOCH: 10,
      GAS_LIMIT_SCHEDULE: [{EPOCH: 20, GAS_LIMIT: 60_000_000}],
    });

    expect(config.getScheduledGasLimit(19)).toBeUndefined();
  });

  it("selects the latest active entry regardless of input order", () => {
    const config = createForkConfig({
      ...chainConfig,
      GLOAS_FORK_EPOCH: 10,
      GAS_LIMIT_SCHEDULE: [
        {EPOCH: 20, GAS_LIMIT: 75_000_000},
        {EPOCH: 10, GAS_LIMIT: 60_000_000},
        {EPOCH: 30, GAS_LIMIT: 90_000_000},
      ],
    });

    expect(config.getScheduledGasLimit(10)).toBe(60_000_000);
    expect(config.getScheduledGasLimit(19)).toBe(60_000_000);
    expect(config.getScheduledGasLimit(20)).toBe(75_000_000);
    expect(config.getScheduledGasLimit(30)).toBe(90_000_000);
    expect(config.getScheduledGasLimit(100)).toBe(90_000_000);
  });
});

describe("getMinEpochsForBlockRequests", () => {
  it("returns MIN_EPOCHS_FOR_BLOCK_REQUESTS pre-gloas", () => {
    const config = createForkConfig({...mainnetChainConfig, GLOAS_FORK_EPOCH: 10});

    expect(config.getMinEpochsForBlockRequests(9)).toBe(33024);
  });

  it("returns the value derived from the gloas churn limits post-gloas", () => {
    const mainnetConfig = createForkConfig({...mainnetChainConfig, GLOAS_FORK_EPOCH: 10});
    const minimalConfig = createForkConfig({...minimalChainConfig, GLOAS_FORK_EPOCH: 10});

    expect(mainnetConfig.getMinEpochsForBlockRequests(10)).toBe(14299);
    expect(minimalConfig.getMinEpochsForBlockRequests(10)).toBe(262);
  });
});
