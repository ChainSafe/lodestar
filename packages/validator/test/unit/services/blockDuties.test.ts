import {toBufferBE} from "@vekexasia/bigint-buffer2";
import {Mocked, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from "vitest";
import {toHexString} from "@chainsafe/ssz";
import {routes} from "@lodestar/api";
import {createChainForkConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {getConfig} from "@lodestar/config/test-utils";
import {SecretKey} from "@lodestar/native/blst";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {toHex} from "@lodestar/utils";
import {BlockDutiesService} from "../../../src/services/blockDuties.js";
import {ChainHeaderTracker, HeadEventData} from "../../../src/services/chainHeaderTracker.js";
import {SyncingStatusTracker} from "../../../src/services/syncingStatusTracker.js";
import {ValidatorStore} from "../../../src/services/validatorStore.js";
import {getApiClientStub, mockApiResponse} from "../../utils/apiStub.js";
import {ClockMock} from "../../utils/clock.js";
import {loggerVc} from "../../utils/logger.js";
import {ZERO_HASH_HEX} from "../../utils/types.js";
import {initValidatorStore} from "../../utils/validatorStore.js";

vi.mock("../../../src/services/chainHeaderTracker.js");

describe("BlockDutiesService", () => {
  const api = getApiClientStub();
  const preFuluConfig = createChainForkConfig(defaultConfig);
  const fuluConfig = getConfig(ForkName.fulu);
  const postGloasConfig = getConfig(ForkName.gloas);
  let validatorStore: ValidatorStore;
  let pubkeys: Uint8Array[]; // Initialize pubkeys in before() so bls is already initialized

  // @ts-expect-error - Mocked class don't need parameters
  const chainHeaderTracker = new ChainHeaderTracker() as Mocked<ChainHeaderTracker>;
  const syncingStatusTracker = new SyncingStatusTracker(loggerVc, api, new ClockMock(), null);

  beforeAll(async () => {
    const secretKeys = Array.from({length: 3}, (_, i) => SecretKey.fromBytes(toBufferBE(BigInt(i + 1), 32)));
    pubkeys = secretKeys.map((sk) => sk.toPublicKey().toBytes());
    validatorStore = await initValidatorStore(secretKeys, api);

    // Defensive default for the post-Fulu v2 branch — individual tests override as needed.
    api.validator.getProposerDutiesV2.mockResolvedValue(
      mockApiResponse({data: [], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );
  });

  let controller: AbortController; // To stop clock
  let onNewHeadCallback: (headEvent: HeadEventData) => Promise<void>;

  beforeEach(() => {
    controller = new AbortController();
    vi.spyOn(chainHeaderTracker, "runOnNewHead");
    chainHeaderTracker.runOnNewHead.mockImplementation((callback) => {
      onNewHeadCallback = callback;
    });
  });
  afterEach(() => {
    controller.abort();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([6000, 24000])(
    "polls before the boundary using the current duration, next duration %i ms",
    async (nextDuration) => {
      vi.useFakeTimers({now: 0});
      const config = createChainForkConfig({ALTAIR_FORK_EPOCH: 1});
      config.getSlotDurationMs = (fork) => (fork === ForkName.phase0 ? 12000 : nextDuration);
      const clock = new ClockMock();
      clock.msToSlot = () => 12000 - Date.now();
      api.validator.getProposerDuties.mockResolvedValue(
        mockApiResponse({data: [], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
      );
      new BlockDutiesService(
        config,
        loggerVc,
        api,
        clock,
        validatorStore,
        chainHeaderTracker,
        syncingStatusTracker,
        null
      );

      await clock.tickSlotFns(SLOTS_PER_EPOCH - 1, controller.signal);
      await vi.advanceTimersByTimeAsync(10999);
      expect(api.validator.getProposerDuties).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(api.validator.getProposerDuties).toHaveBeenCalledExactlyOnceWith({epoch: 1});
    }
  );

  it("Should fetch and persist block duties on epoch tick, notify on slot tick", async () => {
    const slot = 0;
    const duties: routes.validator.ProposerDutyList = [{slot, validatorIndex: 0, pubkey: pubkeys[0]}];

    api.validator.getProposerDuties.mockResolvedValue(
      mockApiResponse({data: duties, meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    const notifyBlockProductionFn = vi.fn();
    const clock = new ClockMock();
    const dutiesService = new BlockDutiesService(
      preFuluConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );
    dutiesService.setNotifyBlockProductionFn(notifyBlockProductionFn);

    // Epoch tick populates the cache, slot tick fires the notification
    await clock.tickEpochFns(0, controller.signal);
    await clock.tickSlotFns(slot, controller.signal);

    expect(Object.fromEntries(dutiesService["proposers"])).toEqual({0: {dependentRoot: ZERO_HASH_HEX, data: duties}});
    expect(dutiesService.getblockProposersAtSlot(slot)).toEqual([pubkeys[0]]);
    expect(notifyBlockProductionFn).toHaveBeenCalledOnce();
    expect(notifyBlockProductionFn).toHaveBeenCalledWith(slot, [pubkeys[0]]);
  });

  it("Should notify cached proposers even if slot tick precedes epoch tick (cold-cache startup)", async () => {
    const slot = 0;
    const duties: routes.validator.ProposerDutyList = [{slot, validatorIndex: 0, pubkey: pubkeys[0]}];

    api.validator.getProposerDuties.mockResolvedValue(
      mockApiResponse({data: duties, meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    const notifyBlockProductionFn = vi.fn();
    const clock = new ClockMock();
    const dutiesService = new BlockDutiesService(
      preFuluConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );
    dutiesService.setNotifyBlockProductionFn(notifyBlockProductionFn);

    // Slot ticks first (cache empty → no notify); then epoch tick fetches and back-fills the
    // notification for the active slot.
    await clock.tickSlotFns(slot, controller.signal);
    expect(notifyBlockProductionFn).not.toHaveBeenCalled();

    await clock.tickEpochFns(0, controller.signal);
    expect(notifyBlockProductionFn).toHaveBeenCalledOnce();
    expect(notifyBlockProductionFn).toHaveBeenCalledWith(slot, [pubkeys[0]]);
  });

  it("Post-Gloas epoch tick fetches current and next epoch proposer duties", async () => {
    const dutiesEpoch0: routes.validator.ProposerDutyList = [{slot: 0, validatorIndex: 0, pubkey: pubkeys[0]}];
    const dutiesEpoch1: routes.validator.ProposerDutyList = [{slot: 32, validatorIndex: 1, pubkey: pubkeys[1]}];
    const depRootEpoch0 = ZERO_HASH_HEX;
    const depRootEpoch1 = toHex(Buffer.alloc(32, 9));

    api.validator.getProposerDutiesV2.mockImplementation(async ({epoch}) =>
      epoch === 0
        ? mockApiResponse({data: dutiesEpoch0, meta: {dependentRoot: depRootEpoch0, executionOptimistic: false}})
        : mockApiResponse({data: dutiesEpoch1, meta: {dependentRoot: depRootEpoch1, executionOptimistic: false}})
    );

    const clock = new ClockMock();
    const dutiesService = new BlockDutiesService(
      postGloasConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );

    await clock.tickEpochFns(0, controller.signal);

    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(2);
    expect(api.validator.getProposerDutiesV2.mock.calls.map((c) => c[0].epoch)).toEqual([0, 1]);
    expect(Object.fromEntries(dutiesService["proposers"])).toEqual({
      0: {dependentRoot: depRootEpoch0, data: dutiesEpoch0},
      1: {dependentRoot: depRootEpoch1, data: dutiesEpoch1},
    });
  });

  it("Pre-Fulu epoch tick fetches only current epoch", async () => {
    api.validator.getProposerDuties.mockResolvedValue(
      mockApiResponse({data: [], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    const clock = new ClockMock();
    new BlockDutiesService(
      preFuluConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );

    await clock.tickEpochFns(0, controller.signal);

    expect(api.validator.getProposerDuties).toHaveBeenCalledTimes(1);
    expect(api.validator.getProposerDuties.mock.calls[0][0]).toEqual({epoch: 0});
  });

  it("Refetches and re-notifies on head-event dep_root mismatch (reorg)", async () => {
    const slot = 1;
    const dependentRootDiff = toHex(Buffer.alloc(32, 1));
    const dutiesBeforeReorg: routes.validator.ProposerDutyList = [{slot, validatorIndex: 0, pubkey: pubkeys[0]}];
    const dutiesAfterReorg: routes.validator.ProposerDutyList = [{slot, validatorIndex: 1, pubkey: pubkeys[1]}];

    api.validator.getProposerDuties.mockResolvedValue(
      mockApiResponse({data: dutiesBeforeReorg, meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    const notifyBlockProductionFn = vi.fn();
    const clock = new ClockMock();
    const dutiesService = new BlockDutiesService(
      preFuluConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );
    dutiesService.setNotifyBlockProductionFn(notifyBlockProductionFn);

    await clock.tickEpochFns(0, controller.signal);
    await clock.tickSlotFns(slot, controller.signal);

    expect(notifyBlockProductionFn).toHaveBeenCalledOnce();
    expect(notifyBlockProductionFn.mock.calls[0]).toEqual([slot, [pubkeys[0]]]);

    // Simulate SSE: new head with a different dep_root for the current epoch
    api.validator.getProposerDuties.mockResolvedValue(
      mockApiResponse({data: dutiesAfterReorg, meta: {dependentRoot: dependentRootDiff, executionOptimistic: false}})
    );
    await onNewHeadCallback({
      slot,
      head: dependentRootDiff,
      previousDutyDependentRoot: ZERO_HASH_HEX,
      currentDutyDependentRoot: dependentRootDiff,
    });

    expect(Object.fromEntries(dutiesService["proposers"])).toEqual({
      0: {dependentRoot: dependentRootDiff, data: dutiesAfterReorg},
    });
    expect(notifyBlockProductionFn).toHaveBeenCalledTimes(2);
    expect(notifyBlockProductionFn.mock.calls[1]).toEqual([slot, [pubkeys[1]]]);
  });

  it("Does not refetch when head-event dep_root matches the cache", async () => {
    const slot = 1;
    const duties: routes.validator.ProposerDutyList = [{slot, validatorIndex: 0, pubkey: pubkeys[0]}];

    api.validator.getProposerDuties.mockResolvedValue(
      mockApiResponse({data: duties, meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    const clock = new ClockMock();
    new BlockDutiesService(
      preFuluConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );

    await clock.tickEpochFns(0, controller.signal);
    expect(api.validator.getProposerDuties).toHaveBeenCalledTimes(1);

    await onNewHeadCallback({
      slot,
      head: ZERO_HASH_HEX,
      previousDutyDependentRoot: ZERO_HASH_HEX,
      currentDutyDependentRoot: ZERO_HASH_HEX,
    });

    // No refetch because dep_root matched
    expect(api.validator.getProposerDuties).toHaveBeenCalledTimes(1);
  });

  it("Post-Gloas head event detects dep_root change for both current and next epoch", async () => {
    const depRootEpoch0 = toHex(Buffer.alloc(32, 10));
    const depRootEpoch1 = toHex(Buffer.alloc(32, 11));
    const depRootEpoch0Reorg = toHex(Buffer.alloc(32, 20));
    const depRootEpoch1Reorg = toHex(Buffer.alloc(32, 21));

    let epoch0DepRoot = depRootEpoch0;
    let epoch1DepRoot = depRootEpoch1;
    api.validator.getProposerDutiesV2.mockImplementation(async ({epoch}) =>
      mockApiResponse({
        data: [],
        meta: {dependentRoot: epoch === 0 ? epoch0DepRoot : epoch1DepRoot, executionOptimistic: false},
      })
    );

    const clock = new ClockMock();
    new BlockDutiesService(
      postGloasConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );

    await clock.tickEpochFns(0, controller.signal);
    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(2);

    // Reorg invalidates both epochs
    epoch0DepRoot = depRootEpoch0Reorg;
    epoch1DepRoot = depRootEpoch1Reorg;
    await onNewHeadCallback({
      slot: 0,
      head: ZERO_HASH_HEX,
      previousDutyDependentRoot: depRootEpoch0Reorg, // post-Gloas (v2) maps to proposer_dep_root(currentEpoch)
      currentDutyDependentRoot: depRootEpoch1Reorg, //  post-Gloas (v2) maps to proposer_dep_root(nextEpoch)
    });

    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(4);
    // Each epoch refetched once
    const refetchEpochs = api.validator.getProposerDutiesV2.mock.calls.slice(2).map((c) => c[0].epoch);
    expect(refetchEpochs.sort()).toEqual([0, 1]);
  });

  it("Pre-Gloas head event in the epoch before the fork refetches the first Gloas epoch as well", async () => {
    const depRoot = toHex(Buffer.alloc(32, 10));
    const depRootReorg = toHex(Buffer.alloc(32, 20));
    const gloasAtEpoch1Config = createChainForkConfig({...getConfig(ForkName.fulu), GLOAS_FORK_EPOCH: 1});

    let currentDepRoot = depRoot;
    api.validator.getProposerDuties.mockImplementation(async () =>
      mockApiResponse({data: [], meta: {dependentRoot: currentDepRoot, executionOptimistic: false}})
    );
    api.validator.getProposerDutiesV2.mockImplementation(async () =>
      mockApiResponse({data: [], meta: {dependentRoot: currentDepRoot, executionOptimistic: false}})
    );

    const clock = new ClockMock();
    new BlockDutiesService(
      gloasAtEpoch1Config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );

    // Epoch 0 is fetched via v1, the first Gloas epoch via v2 ahead of the fork
    await clock.tickEpochFns(0, controller.signal);
    expect(api.validator.getProposerDuties).toHaveBeenCalledExactlyOnceWith({epoch: 0});
    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledExactlyOnceWith({epoch: 1});

    // A boundary reorg in epoch 0 changes the dependent root of both epochs
    currentDepRoot = depRootReorg;
    await onNewHeadCallback({
      slot: 0,
      head: ZERO_HASH_HEX,
      previousDutyDependentRoot: ZERO_HASH_HEX,
      currentDutyDependentRoot: depRootReorg,
    });

    expect(api.validator.getProposerDuties).toHaveBeenCalledTimes(2);
    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(2);
  });

  it("Refetches the Izar upgrade epoch and notifies its new proposer when a head before it changes the last block", async () => {
    const izarAtEpoch1Config = getConfig(ForkName.izar, 1);
    const upgradeSlot = SLOTS_PER_EPOCH;
    const blockRoot = toHex(Buffer.alloc(32, 10));
    const lateBlockRoot = toHex(Buffer.alloc(32, 20));
    // The beacon node serves the proposers its head decides, the head is the last block before the upgrade
    let bnHead = blockRoot;
    const proposerByHead = new Map([
      [blockRoot, 0],
      [lateBlockRoot, 1],
    ]);
    api.validator.getProposerDutiesV2.mockImplementation(async ({epoch}) => {
      const proposer = proposerByHead.get(bnHead) ?? 2;
      return mockApiResponse({
        data: [{slot: epoch * SLOTS_PER_EPOCH, validatorIndex: proposer, pubkey: pubkeys[proposer]}],
        meta: {dependentRoot: bnHead, executionOptimistic: false},
      });
    });
    const getUpgradeEpochPolls = (): number =>
      api.validator.getProposerDutiesV2.mock.calls.filter(([{epoch}]) => epoch === 1).length;

    const notifyBlockProductionFn = vi.fn();
    const clock = new ClockMock();
    const dutiesService = new BlockDutiesService(
      izarAtEpoch1Config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );
    dutiesService.setNotifyBlockProductionFn(notifyBlockProductionFn);

    await clock.tickEpochFns(1, controller.signal);
    await clock.tickSlotFns(upgradeSlot, controller.signal);
    expect(notifyBlockProductionFn).toHaveBeenCalledExactlyOnceWith(upgradeSlot, [pubkeys[0]]);
    expect(getUpgradeEpochPolls()).toBe(1);

    // A late block in the last slot before the upgrade becomes head, its epoch is the one before the upgrade
    bnHead = lateBlockRoot;
    await onNewHeadCallback({
      slot: upgradeSlot - 1,
      head: lateBlockRoot,
      previousDutyDependentRoot: ZERO_HASH_HEX,
      currentDutyDependentRoot: ZERO_HASH_HEX,
    });
    expect(getUpgradeEpochPolls()).toBe(2);
    expect(dutiesService.getblockProposersAtSlot(upgradeSlot)).toEqual([pubkeys[1]]);
    expect(notifyBlockProductionFn).toHaveBeenLastCalledWith(upgradeSlot, [pubkeys[1]]);

    // The late block is reorged out again, the slots after the new head are empty
    bnHead = blockRoot;
    await onNewHeadCallback({
      slot: upgradeSlot - 3,
      head: blockRoot,
      previousDutyDependentRoot: ZERO_HASH_HEX,
      currentDutyDependentRoot: ZERO_HASH_HEX,
    });
    expect(getUpgradeEpochPolls()).toBe(3);
    expect(dutiesService.getblockProposersAtSlot(upgradeSlot)).toEqual([pubkeys[0]]);

    // A head that names the block the duties were drawn from does not refetch them
    await onNewHeadCallback({
      slot: upgradeSlot - 3,
      head: blockRoot,
      previousDutyDependentRoot: ZERO_HASH_HEX,
      currentDutyDependentRoot: lateBlockRoot,
    });
    expect(getUpgradeEpochPolls()).toBe(3);
    expect(notifyBlockProductionFn).toHaveBeenCalledTimes(2);
  });

  it("Refetches the Izar upgrade epoch when a head two epochs before it changes the last block", async () => {
    const blockRoot = toHex(Buffer.alloc(32, 10));
    const reorgedRoot = toHex(Buffer.alloc(32, 20));
    let bnHead = blockRoot;
    api.validator.getProposerDutiesV2.mockImplementation(async () =>
      mockApiResponse({data: [], meta: {dependentRoot: bnHead, executionOptimistic: false}})
    );
    const clock = new ClockMock();
    const dutiesService = new BlockDutiesService(
      getConfig(ForkName.izar, 2),
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );

    await clock.tickEpochFns(2, controller.signal);
    expect(dutiesService.getProposersAtEpoch(2)?.dependentRoot).toBe(blockRoot);

    // The epoch before the upgrade is empty, a reorg replaces the last block of the epoch before it
    bnHead = reorgedRoot;
    await onNewHeadCallback({
      slot: SLOTS_PER_EPOCH - 1,
      head: reorgedRoot,
      previousDutyDependentRoot: ZERO_HASH_HEX,
      currentDutyDependentRoot: ZERO_HASH_HEX,
    });
    expect(dutiesService.getProposersAtEpoch(2)?.dependentRoot).toBe(reorgedRoot);
  });

  it("Refetches the Izar upgrade epoch for the latest head when it changes during a fetch", async () => {
    const blockRoot = toHex(Buffer.alloc(32, 10));
    const lateBlockRoot = toHex(Buffer.alloc(32, 20));
    const otherRoot = toHex(Buffer.alloc(32, 30));
    // The beacon node serves the proposers of the head it has when the request comes in
    let bnHead = blockRoot;
    let fetchGate = Promise.resolve();
    let releaseFetch = (): void => {};
    const holdFetches = (): void => {
      fetchGate = new Promise((resolve) => {
        releaseFetch = resolve;
      });
    };
    api.validator.getProposerDutiesV2.mockImplementation(async ({epoch}) => {
      const dependentRoot = bnHead;
      if (epoch === 1) await fetchGate;
      return mockApiResponse({data: [], meta: {dependentRoot, executionOptimistic: false}});
    });
    const getUpgradeEpochPolls = (): number =>
      api.validator.getProposerDutiesV2.mock.calls.filter(([{epoch}]) => epoch === 1).length;
    const headBeforeUpgrade = (head: string): HeadEventData => ({
      slot: SLOTS_PER_EPOCH - 1,
      head,
      previousDutyDependentRoot: ZERO_HASH_HEX,
      currentDutyDependentRoot: ZERO_HASH_HEX,
    });
    const clock = new ClockMock();
    const dutiesService = new BlockDutiesService(
      getConfig(ForkName.izar, 1),
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );

    // A late block before the upgrade becomes head while the fetch at the start of the upgrade epoch is in flight
    holdFetches();
    const epochTick = clock.tickEpochFns(1, controller.signal);
    await vi.waitFor(() => expect(getUpgradeEpochPolls()).toBe(1));
    bnHead = lateBlockRoot;
    await onNewHeadCallback(headBeforeUpgrade(lateBlockRoot));
    releaseFetch();
    await epochTick;
    expect(dutiesService.getProposersAtEpoch(1)?.dependentRoot).toBe(lateBlockRoot);
    expect(getUpgradeEpochPolls()).toBe(2);

    // The head changes twice and goes back to the late block while the refetch for the first change is in flight
    holdFetches();
    const headEvents: Promise<void>[] = [];
    for (const head of [otherRoot, blockRoot, lateBlockRoot]) {
      bnHead = head;
      headEvents.push(onNewHeadCallback(headBeforeUpgrade(head)));
    }
    releaseFetch();
    await Promise.all(headEvents);
    expect(dutiesService.getProposersAtEpoch(1)?.dependentRoot).toBe(lateBlockRoot);
    expect(getUpgradeEpochPolls()).toBe(4);
  });

  it("Post-Gloas head event does not refetch the next epoch when only the head changes", async () => {
    api.validator.getProposerDutiesV2.mockResolvedValue(
      mockApiResponse({data: [], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    const clock = new ClockMock();
    new BlockDutiesService(
      postGloasConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );

    await clock.tickEpochFns(0, controller.signal);
    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(2);

    await onNewHeadCallback({
      slot: SLOTS_PER_EPOCH - 1,
      head: toHex(Buffer.alloc(32, 10)),
      previousDutyDependentRoot: ZERO_HASH_HEX,
      currentDutyDependentRoot: ZERO_HASH_HEX,
    });
    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(2);
  });

  it("Pre-Fulu last slot of epoch schedules a boundary fetch for nextEpoch", async () => {
    const epoch0Duties: routes.validator.ProposerDutyList = [];
    const epoch1Duties: routes.validator.ProposerDutyList = [{slot: 32, validatorIndex: 0, pubkey: pubkeys[0]}];

    api.validator.getProposerDuties.mockImplementation(async ({epoch}) =>
      mockApiResponse({
        data: epoch === 0 ? epoch0Duties : epoch1Duties,
        meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false},
      })
    );

    const clock = new ClockMock();
    new BlockDutiesService(
      preFuluConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );

    await clock.tickEpochFns(0, controller.signal);
    expect(api.validator.getProposerDuties).toHaveBeenCalledTimes(1);
    expect(api.validator.getProposerDuties.mock.calls[0][0]).toEqual({epoch: 0});

    // Last slot of epoch 0 → schedules `pollBeaconProposersBeforeBoundary` (fire-and-forget).
    // ClockMock returns 0 for `msToSlot`, so the sleep resolves immediately.
    await clock.tickSlotFns(31, controller.signal);
    // Yield to let the fire-and-forget poll resolve
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(api.validator.getProposerDuties).toHaveBeenCalledTimes(2);
    expect(api.validator.getProposerDuties.mock.calls[1][0]).toEqual({epoch: 1});
  });

  it("Pre-Fulu mid-epoch slot tick does NOT schedule a boundary fetch", async () => {
    api.validator.getProposerDuties.mockResolvedValue(
      mockApiResponse({data: [], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    const clock = new ClockMock();
    new BlockDutiesService(
      preFuluConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );

    await clock.tickEpochFns(0, controller.signal);
    expect(api.validator.getProposerDuties).toHaveBeenCalledTimes(1);

    // Mid-epoch slot tick: notify only, no boundary fetch
    await clock.tickSlotFns(15, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(api.validator.getProposerDuties).toHaveBeenCalledTimes(1);
  });

  it("Post-Gloas last slot of epoch does NOT schedule a boundary fetch", async () => {
    api.validator.getProposerDutiesV2.mockResolvedValue(
      mockApiResponse({data: [], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    const clock = new ClockMock();
    new BlockDutiesService(
      postGloasConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );

    await clock.tickEpochFns(0, controller.signal);
    const callsAfterEpochTick = api.validator.getProposerDutiesV2.mock.calls.length;

    await clock.tickSlotFns(31, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));

    // No extra fetch beyond what `runEveryEpoch` already did, the boundary poll is pre-Gloas only
    expect(api.validator.getProposerDutiesV2.mock.calls.length).toBe(callsAfterEpochTick);
  });

  it("Fulu (pre-Gloas) uses the v1 endpoint and the boundary-poll path, not v2", async () => {
    const epoch0Duties: routes.validator.ProposerDutyList = [];
    const epoch1Duties: routes.validator.ProposerDutyList = [{slot: 32, validatorIndex: 0, pubkey: pubkeys[0]}];

    api.validator.getProposerDuties.mockImplementation(async ({epoch}) =>
      mockApiResponse({
        data: epoch === 0 ? epoch0Duties : epoch1Duties,
        meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false},
      })
    );

    const clock = new ClockMock();
    new BlockDutiesService(
      fuluConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );

    // Epoch tick fetches only the current epoch via v1 (no v2, no next-epoch pre-fetch)
    await clock.tickEpochFns(0, controller.signal);
    expect(api.validator.getProposerDutiesV2).not.toHaveBeenCalled();
    expect(api.validator.getProposerDuties).toHaveBeenCalledTimes(1);
    expect(api.validator.getProposerDuties.mock.calls[0][0]).toEqual({epoch: 0});

    // Last slot of the epoch schedules the boundary fetch for nextEpoch, still via v1
    await clock.tickSlotFns(31, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(api.validator.getProposerDutiesV2).not.toHaveBeenCalled();
    expect(api.validator.getProposerDuties).toHaveBeenCalledTimes(2);
    expect(api.validator.getProposerDuties.mock.calls[1][0]).toEqual({epoch: 1});
  });

  it.each(["syncing", "unreachable"])("Should fetch duties when node is resynced after it was %s", async (state) => {
    const epoch = 1;
    const resyncedSlot = SLOTS_PER_EPOCH + 2;
    const duties: routes.validator.ProposerDutyList = [
      {slot: resyncedSlot, validatorIndex: 0, pubkey: pubkeys[0]},
      {slot: resyncedSlot + 1, validatorIndex: 1, pubkey: pubkeys[1]},
    ];
    const mockUnavailable = (): void => {
      if (state === "syncing") {
        api.node.getSyncingStatus.mockResolvedValue(
          mockApiResponse({
            data: {headSlot: 0, syncDistance: 34, isSyncing: true, isOptimistic: false, elOffline: false},
          })
        );
      } else {
        api.node.getSyncingStatus.mockRejectedValue(Error("ECONNREFUSED"));
      }
      api.validator.getProposerDutiesV2.mockRejectedValue(Error("Beacon node unavailable"));
    };
    const mockSynced = (): void => {
      api.node.getSyncingStatus.mockResolvedValue(
        mockApiResponse({
          data: {headSlot: resyncedSlot, syncDistance: 0, isSyncing: false, isOptimistic: false, elOffline: false},
        })
      );
      api.validator.getProposerDutiesV2.mockImplementation(async (args) =>
        mockApiResponse({
          data: args.epoch === epoch ? duties : [],
          meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false},
        })
      );
    };

    const notifyBlockProductionFn = vi.fn();
    const clock = new ClockMock();
    // Tick separately, the syncing status is only known after the slot task of the duties service ran
    const syncingStatusClock = new ClockMock();
    const dutiesService = new BlockDutiesService(
      postGloasConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      new SyncingStatusTracker(loggerVc, api, syncingStatusClock, null),
      null
    );
    dutiesService.setNotifyBlockProductionFn(notifyBlockProductionFn);
    const tickSlot = async (slot: number): Promise<void> => {
      await clock.tickSlotFns(slot, controller.signal);
      await syncingStatusClock.tickSlotFns(slot, controller.signal);
    };

    mockUnavailable();
    await clock.tickEpochFns(epoch, controller.signal);
    await tickSlot(resyncedSlot - 1);
    expect(dutiesService.getProposersAtEpoch(epoch)).toBeUndefined();

    // Duties of the current and next epoch are fetched, and the proposer of the current slot is notified
    mockSynced();
    await tickSlot(resyncedSlot);
    expect(dutiesService.getProposersAtEpoch(epoch)?.data).toEqual(duties);
    expect(dutiesService.getProposersAtEpoch(epoch + 1)?.data).toEqual([]);
    expect(notifyBlockProductionFn.mock.calls).toEqual([[resyncedSlot, [pubkeys[0]]]]);

    // Resynced again in a slot with a proposer that was already notified, must not propose twice
    mockUnavailable();
    await syncingStatusClock.tickSlotFns(resyncedSlot, controller.signal);
    mockSynced();
    api.validator.getProposerDutiesV2.mockClear();
    await tickSlot(resyncedSlot + 1);
    expect(api.validator.getProposerDutiesV2).toHaveBeenCalledTimes(2);
    expect(notifyBlockProductionFn.mock.calls).toEqual([
      [resyncedSlot, [pubkeys[0]]],
      [resyncedSlot + 1, [pubkeys[1]]],
    ]);
  });

  it("Should not fetch duties twice when node is resynced on first slot of epoch", async () => {
    api.node.getSyncingStatus.mockRejectedValueOnce(Error("ECONNREFUSED"));
    api.validator.getProposerDutiesV2.mockResolvedValue(
      mockApiResponse({data: [], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    const clock = new ClockMock();
    new BlockDutiesService(
      postGloasConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      new SyncingStatusTracker(loggerVc, api, clock, null),
      null
    );

    await clock.tickSlotFns(SLOTS_PER_EPOCH - 1, controller.signal);
    api.node.getSyncingStatus.mockResolvedValue(
      mockApiResponse({data: {headSlot: 31, syncDistance: 0, isSyncing: false, isOptimistic: false, elOffline: false}})
    );
    await clock.tickEpochFns(1, controller.signal);
    await clock.tickSlotFns(SLOTS_PER_EPOCH, controller.signal);

    expect(api.validator.getProposerDutiesV2.mock.calls.map((c) => c[0].epoch)).toEqual([1, 2]);
  });

  it("Should remove signer from duty across epochs", async () => {
    const duties: routes.validator.ProposerDutyList = [
      {slot: 0, validatorIndex: 0, pubkey: pubkeys[0]},
      {slot: 0, validatorIndex: 1, pubkey: pubkeys[1]},
      {slot: 33, validatorIndex: 2, pubkey: pubkeys[2]},
    ];
    const dutiesRemoved: routes.validator.ProposerDutyList = [
      {slot: 0, validatorIndex: 1, pubkey: pubkeys[1]},
      {slot: 33, validatorIndex: 2, pubkey: pubkeys[2]},
    ];

    api.validator.getProposerDuties.mockResolvedValue(
      mockApiResponse({data: duties, meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    const clock = new ClockMock();
    const dutiesService = new BlockDutiesService(
      preFuluConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null
    );

    await clock.tickEpochFns(0, controller.signal);
    await clock.tickEpochFns(1, controller.signal);

    expect(Object.fromEntries(dutiesService["proposers"])).toEqual({
      0: {dependentRoot: ZERO_HASH_HEX, data: duties},
      1: {dependentRoot: ZERO_HASH_HEX, data: duties},
    });

    dutiesService.removeDutiesForKey(toHexString(pubkeys[0]));

    expect(Object.fromEntries(dutiesService["proposers"])).toEqual({
      0: {dependentRoot: ZERO_HASH_HEX, data: dutiesRemoved},
      1: {dependentRoot: ZERO_HASH_HEX, data: dutiesRemoved},
    });
  });

  it("tells its proposal duty observer of each fetch of the duties it acts on, and of a removed key", async () => {
    const duties: routes.validator.ProposerDutyList = [
      {slot: 1, validatorIndex: 0, pubkey: pubkeys[0]},
      {slot: 2, validatorIndex: 1, pubkey: pubkeys[1]},
    ];
    const dependentRoot = toHex(Buffer.alloc(32, 1));
    api.validator.getProposerDuties.mockResolvedValue(
      mockApiResponse({data: duties, meta: {dependentRoot, executionOptimistic: false}})
    );
    // Not doppelganger safe, so not acted on
    vi.spyOn(validatorStore, "isDoppelgangerSafe").mockImplementation((pubkey) => pubkey !== toHex(pubkeys[1]));
    const observer = {onProposerDuties: vi.fn(), onDutiesRemoved: vi.fn(), onProposal: vi.fn()};
    const clock = new ClockMock();
    const dutiesService = new BlockDutiesService(
      preFuluConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      syncingStatusTracker,
      null,
      observer
    );
    const notifyBlockProductionFn = vi.fn(() => expect(observer.onProposerDuties).toHaveBeenCalled());
    dutiesService.setNotifyBlockProductionFn(notifyBlockProductionFn);

    await clock.tickSlotFns(1, controller.signal);
    await clock.tickEpochFns(0, controller.signal);
    dutiesService.removeDutiesForKey(toHex(pubkeys[0]));

    // Before the proposers of the slot are notified
    expect(notifyBlockProductionFn).toHaveBeenCalledOnce();
    expect(observer.onProposerDuties).toHaveBeenCalledExactlyOnceWith(0, dependentRoot, [duties[0]]);
    expect(validatorStore.isDoppelgangerSafe).toHaveBeenCalledWith(toHex(pubkeys[1]), 1);
    expect(observer.onDutiesRemoved).toHaveBeenCalledExactlyOnceWith(toHex(pubkeys[0]));
  });
});
