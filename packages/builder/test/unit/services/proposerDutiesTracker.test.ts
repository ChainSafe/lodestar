import {beforeEach, describe, expect, it, vi} from "vitest";
import {ApiClient} from "@lodestar/api";
import {getConfig} from "@lodestar/config/test-utils";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import type {Epoch, RootHex, Slot} from "@lodestar/types";
import {defer, toRootHex} from "@lodestar/utils";
import {HeadEvent} from "../../../src/services/headTracker.js";
import {ProposerDutiesTracker} from "../../../src/services/proposerDutiesTracker.js";
import {getApiClientStub, mockApiResponse} from "../utils/apiStub.js";
import {ClockMock} from "../utils/clock.js";
import {MockedLogger, getMockedLogger} from "../utils/logger.js";

type DutiesResponse = Awaited<ReturnType<ApiClient["validator"]["getProposerDutiesV2"]>>;

function root(value: number): RootHex {
  return toRootHex(Buffer.alloc(32, value));
}

function head(slot: Slot, currentEpochDependentRoot: RootHex, nextEpochDependentRoot: RootHex, block = root(100)) {
  return {
    slot,
    block,
    state: root(101),
    payloadStatus: "full",
    epochTransition: slot % SLOTS_PER_EPOCH === 0,
    currentEpochDependentRoot,
    nextEpochDependentRoot,
    executionOptimistic: false,
  } satisfies HeadEvent["data"];
}

describe("ProposerDutiesTracker", () => {
  let api: ReturnType<typeof getApiClientStub>;
  let clock: ClockMock;
  let logger: MockedLogger;
  let tracker: ProposerDutiesTracker;
  /** Dependent root and validator index offset of the duties the beacon node returns for an epoch */
  let duties: Map<Epoch, {dependentRoot: RootHex; indexOffset: number}>;

  beforeEach(() => {
    duties = new Map([
      [0, {dependentRoot: root(1), indexOffset: 0}],
      [1, {dependentRoot: root(2), indexOffset: 0}],
    ]);
    api = getApiClientStub();
    api.validator.getProposerDutiesV2.mockImplementation(async ({epoch}) => dutiesResponse(epoch));
    clock = new ClockMock();
    logger = getMockedLogger();
    tracker = new ProposerDutiesTracker(getConfig(ForkName.gloas), api, clock, logger);
  });

  /** Response of the beacon node with the duties currently set for the epoch */
  function dutiesResponse(epoch: Epoch): DutiesResponse {
    const {dependentRoot, indexOffset} = duties.get(epoch) ?? {dependentRoot: root(0), indexOffset: 0};
    return mockApiResponse({
      data: Array.from({length: SLOTS_PER_EPOCH}, (_, i) => ({
        slot: epoch * SLOTS_PER_EPOCH + i,
        validatorIndex: epoch * SLOTS_PER_EPOCH + i + indexOffset,
        pubkey: Buffer.alloc(48, i),
      })),
      meta: {executionOptimistic: false, dependentRoot},
    });
  }

  it("returns the proposer of a slot in the current and next epoch", async () => {
    await tracker.prefetch(0);

    expect(tracker.getProposer(3)?.validatorIndex).toBe(3);
    expect(tracker.getProposer(SLOTS_PER_EPOCH + 1)?.validatorIndex).toBe(SLOTS_PER_EPOCH + 1);
  });

  it("returns null for slots outside of the current and next epoch", async () => {
    await tracker.prefetch(0);
    clock.currentSlot = SLOTS_PER_EPOCH;

    expect(tracker.getProposer(SLOTS_PER_EPOCH - 1)).toBeNull();
    expect(tracker.getProposer(3 * SLOTS_PER_EPOCH)).toBeNull();
  });

  it("does not fetch duties to resolve a proposer", () => {
    expect(() => tracker.getProposer(3)).toThrow("Proposer duties of epoch 0 are not available");
    expect(api.validator.getProposerDutiesV2).not.toHaveBeenCalled();
  });

  it("prefetches the duties of an epoch and the one after it", async () => {
    await tracker.prefetch(0);

    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(2);
    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledWith({epoch: 0});
    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledWith({epoch: 1});
  });

  it("only prefetches the duties that are not cached", async () => {
    await tracker.prefetch(0);
    clock.currentSlot = SLOTS_PER_EPOCH;

    await tracker.prefetch(1);

    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(3);
    expect(api.validator.getProposerDutiesV2).toHaveBeenLastCalledWith({epoch: 2});
  });

  it("does not fail if the duties cannot be prefetched", async () => {
    api.validator.getProposerDutiesV2.mockRejectedValue(new Error("beacon node unavailable"));

    await tracker.prefetch(0);

    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(() => tracker.getProposer(3)).toThrow("Proposer duties of epoch 0 are not available");
  });

  it("fetches the duties of an epoch once while they are being fetched", async () => {
    const fetch = defer<DutiesResponse>();
    api.validator.getProposerDutiesV2.mockReturnValue(fetch.promise);
    const prefetch = tracker.prefetch(0);

    tracker.onHead(head(2, root(8), root(9)));
    fetch.resolve(dutiesResponse(0));
    await prefetch;

    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(2);
  });

  it("keeps the cached duties while the head reports their dependent roots", async () => {
    await tracker.prefetch(0);

    tracker.onHead(head(2, root(1), root(2)));

    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(2);
  });

  it("fetches the duties of the head epoch again if their dependent root changed", async () => {
    await tracker.prefetch(0);
    expect(tracker.getProposer(3)?.validatorIndex).toBe(3);

    duties.set(0, {dependentRoot: root(8), indexOffset: 1000});
    tracker.onHead(head(2, root(8), root(2)));

    await vi.waitFor(() => expect(tracker.getProposer(3)?.validatorIndex).toBe(1003));
    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(3);
    expect(api.validator.getProposerDutiesV2).toHaveBeenLastCalledWith({epoch: 0});
  });

  it("fetches the duties of the epoch after the head again if their dependent root changed", async () => {
    await tracker.prefetch(0);
    expect(tracker.getProposer(SLOTS_PER_EPOCH)?.validatorIndex).toBe(SLOTS_PER_EPOCH);

    duties.set(1, {dependentRoot: root(9), indexOffset: 1000});
    tracker.onHead(head(2, root(1), root(9)));

    await vi.waitFor(() => expect(tracker.getProposer(SLOTS_PER_EPOCH)?.validatorIndex).toBe(SLOTS_PER_EPOCH + 1000));
    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(3);
    expect(api.validator.getProposerDutiesV2).toHaveBeenLastCalledWith({epoch: 1});
  });

  it("fetches duties that could not be prefetched when a head is announced", async () => {
    api.validator.getProposerDutiesV2.mockRejectedValueOnce(new Error("beacon node unavailable"));
    api.validator.getProposerDutiesV2.mockRejectedValueOnce(new Error("beacon node unavailable"));
    await tracker.prefetch(0);

    tracker.onHead(head(2, root(1), root(2)));

    await vi.waitFor(() => {
      expect(tracker.getProposer(3)?.validatorIndex).toBe(3);
      expect(tracker.getProposer(SLOTS_PER_EPOCH)?.validatorIndex).toBe(SLOTS_PER_EPOCH);
    });
  });

  it("does not fetch the duties of an epoch that ended again", async () => {
    await tracker.prefetch(0);
    clock.currentSlot = SLOTS_PER_EPOCH;

    tracker.onHead(head(SLOTS_PER_EPOCH - 1, root(8), root(2)));

    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(2);
  });

  it("resolves a proposer from the cached duties while they are fetched again", async () => {
    await tracker.prefetch(0);
    const refetch = defer<DutiesResponse>();
    api.validator.getProposerDutiesV2.mockReturnValueOnce(refetch.promise);
    duties.set(0, {dependentRoot: root(8), indexOffset: 1000});
    tracker.onHead(head(2, root(8), root(2)));

    expect(tracker.getProposer(3)?.validatorIndex).toBe(3);

    refetch.resolve(dutiesResponse(0));
    await vi.waitFor(() => expect(tracker.getProposer(3)?.validatorIndex).toBe(1003));
  });

  it("keeps the cached duties if fetching them again fails", async () => {
    await tracker.prefetch(0);
    api.validator.getProposerDutiesV2.mockRejectedValueOnce(new Error("beacon node unavailable"));

    tracker.onHead(head(2, root(8), root(2)));

    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledOnce());
    expect(tracker.getProposer(3)?.validatorIndex).toBe(3);
  });

  describe("Izar upgrade epoch", () => {
    const izarForkEpoch = 2;
    const upgradeSlot = izarForkEpoch * SLOTS_PER_EPOCH;

    beforeEach(() => {
      tracker = new ProposerDutiesTracker(getConfig(ForkName.izar, izarForkEpoch), api, clock, logger);
      clock.currentSlot = upgradeSlot;
    });

    it("keeps the cached duties while heads in it report the last block before it", async () => {
      duties.set(izarForkEpoch, {dependentRoot: root(1), indexOffset: 0});
      duties.set(izarForkEpoch + 1, {dependentRoot: root(1), indexOffset: 0});
      await tracker.prefetch(izarForkEpoch);

      tracker.onHead(head(upgradeSlot, root(10), root(1), root(2)));
      tracker.onHead(head(upgradeSlot + 1, root(10), root(1), root(3)));

      expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(2);
    });

    it("fetches the duties again if a head in it reports another last block before it", async () => {
      duties.set(izarForkEpoch, {dependentRoot: root(10), indexOffset: 0});
      duties.set(izarForkEpoch + 1, {dependentRoot: root(10), indexOffset: 0});
      await tracker.prefetch(izarForkEpoch);

      duties.set(izarForkEpoch, {dependentRoot: root(1), indexOffset: 1000});
      duties.set(izarForkEpoch + 1, {dependentRoot: root(1), indexOffset: 1000});
      tracker.onHead(head(upgradeSlot, root(10), root(1), root(2)));

      await vi.waitFor(() => {
        expect(tracker.getProposer(upgradeSlot)?.validatorIndex).toBe(upgradeSlot + 1000);
        expect(tracker.getProposer(upgradeSlot + SLOTS_PER_EPOCH)?.validatorIndex).toBe(
          upgradeSlot + SLOTS_PER_EPOCH + 1000
        );
      });
    });

    it("fetches the duties again if a head before it is another block", async () => {
      duties.set(izarForkEpoch, {dependentRoot: root(10), indexOffset: 0});
      duties.set(izarForkEpoch + 1, {dependentRoot: root(10), indexOffset: 0});
      await tracker.prefetch(izarForkEpoch);

      duties.set(izarForkEpoch, {dependentRoot: root(1), indexOffset: 1000});
      tracker.onHead(head(upgradeSlot - 1, root(9), root(10), root(1)));

      await vi.waitFor(() => expect(tracker.getProposer(upgradeSlot)?.validatorIndex).toBe(upgradeSlot + 1000));
      tracker.onHead(head(upgradeSlot - 1, root(9), root(10), root(1)));
      expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(3);
    });

    it("fetches the duties from a head before it once the beacon node serves them", async () => {
      clock.currentSlot = upgradeSlot - SLOTS_PER_EPOCH;
      duties.set(izarForkEpoch - 1, {dependentRoot: root(9), indexOffset: 0});
      duties.set(izarForkEpoch, {dependentRoot: root(1), indexOffset: 1000});
      let upgradeStateExists = false;
      api.validator.getProposerDutiesV2.mockImplementation(async ({epoch}) => {
        if (epoch === izarForkEpoch && !upgradeStateExists) {
          throw new Error("Duties of the Izar fork epoch are served once its state exists");
        }
        return dutiesResponse(epoch);
      });
      await tracker.prefetch(izarForkEpoch - 1);

      tracker.onHead(head(upgradeSlot - 1, root(9), root(10), root(1)));
      await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledTimes(2));

      upgradeStateExists = true;
      tracker.onHead(head(upgradeSlot - 1, root(9), root(10), root(1)));
      await vi.waitFor(() => expect(tracker.getProposer(upgradeSlot)?.validatorIndex).toBe(upgradeSlot + 1000));

      tracker.onHead(head(upgradeSlot - 1, root(9), root(10), root(1)));
      expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(4);
    });

    it("keeps the cached duties of the epochs after it while heads report their dependent roots", async () => {
      clock.currentSlot = upgradeSlot + SLOTS_PER_EPOCH;
      duties.set(izarForkEpoch + 1, {dependentRoot: root(1), indexOffset: 0});
      duties.set(izarForkEpoch + 2, {dependentRoot: root(2), indexOffset: 0});
      await tracker.prefetch(izarForkEpoch + 1);

      tracker.onHead(head(upgradeSlot + SLOTS_PER_EPOCH, root(1), root(2), root(3)));

      expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(2);
    });
  });
});
