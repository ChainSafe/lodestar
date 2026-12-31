import {toBufferBE} from "@vekexasia/bigint-buffer2";
import {Mocked, afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {ApiError, HttpStatusCode, routes} from "@lodestar/api";
import {getConfig} from "@lodestar/config/test-utils";
import {SecretKey} from "@lodestar/native/blst";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {Clock, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Epoch, Slot, ssz} from "@lodestar/types";
import {sleep} from "@lodestar/utils";
import {AttestationDutiesService} from "../../../src/services/attestationDuties.js";
import {BlockDutiesService} from "../../../src/services/blockDuties.js";
import {ChainHeaderTracker} from "../../../src/services/chainHeaderTracker.js";
import {scheduleDutiesTasks} from "../../../src/services/dutiesTasks.js";
import {PtcDutiesService} from "../../../src/services/ptcDuties.js";
import {SyncCommitteeDutiesService} from "../../../src/services/syncCommitteeDuties.js";
import {SyncingStatusTracker} from "../../../src/services/syncingStatusTracker.js";
import {ValidatorStore} from "../../../src/services/validatorStore.js";
import {getApiClientStub, mockApiResponse} from "../../utils/apiStub.js";
import {ClockMock} from "../../utils/clock.js";
import {loggerVc} from "../../utils/logger.js";
import {ZERO_HASH_HEX} from "../../utils/types.js";
import {initValidatorStore} from "../../utils/validatorStore.js";

vi.mock("../../../src/services/chainHeaderTracker.js");

describe("Duties tasks", () => {
  const config = getConfig(ForkName.gloas);
  const secretKey = SecretKey.fromBytes(toBufferBE(BigInt(98), 32));
  const pubkey = secretKey.toPublicKey().toBytes();
  const validatorIndex = 4;
  const epoch = 1;
  const startSlot = computeStartSlotAtEpoch(epoch);
  /** The validator has every duty in this slot of the epoch */
  const dutySlot = startSlot + 2;

  const api = getApiClientStub();
  const {getProposerDutiesV2, getAttesterDuties, getPtcDuties, getSyncCommitteeDuties} = api.validator;
  const dutiesApis = {getProposerDutiesV2, getAttesterDuties, getPtcDuties, getSyncCommitteeDuties};

  let controller: AbortController;
  let validatorStore: ValidatorStore;
  let clock: ClockMock;
  let blockDuties: BlockDutiesService;
  let attestationDuties: AttestationDutiesService;
  let ptcDuties: PtcDutiesService;
  let syncCommitteeDuties: SyncCommitteeDutiesService;
  const notifyBlockProductionFn = vi.fn();

  beforeEach(async () => {
    controller = new AbortController();
    validatorStore = await initValidatorStore([secretKey], api, config);
    clock = new ClockMock();
    // @ts-expect-error - Mocked class don't need parameters
    const chainHeaderTracker = new ChainHeaderTracker() as Mocked<ChainHeaderTracker>;
    const tracker = new SyncingStatusTracker(loggerVc, api, clock, null);
    blockDuties = new BlockDutiesService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      tracker,
      null
    );
    blockDuties.setNotifyBlockProductionFn(notifyBlockProductionFn);
    attestationDuties = new AttestationDutiesService(
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      tracker,
      null
    );
    ptcDuties = new PtcDutiesService(config, loggerVc, api, clock, validatorStore, chainHeaderTracker, tracker, null);
    syncCommitteeDuties = new SyncCommitteeDutiesService(config, loggerVc, api, clock, validatorStore, tracker, null);

    mockSyncingStatus(false);
    api.beacon.postStateValidators.mockResolvedValue(
      mockApiResponse({
        data: [
          {
            index: validatorIndex,
            balance: 32e9,
            status: "active_ongoing",
            validator: {...ssz.phase0.Validator.defaultValue(), pubkey},
          },
        ],
        meta: {executionOptimistic: false, finalized: false},
      })
    );
    api.validator.prepareBeaconCommitteeSubnet.mockResolvedValue(mockApiResponse({}));
    api.validator.prepareSyncCommitteeSubnets.mockResolvedValue(mockApiResponse({}));
  });

  afterEach(() => {
    controller.abort();
    vi.resetAllMocks();
  });

  function mockSyncingStatus(isSyncing: boolean): void {
    api.node.getSyncingStatus.mockResolvedValue(
      mockApiResponse({data: {headSlot: 0, syncDistance: 0, isSyncing, isOptimistic: false, elOffline: false}})
    );
  }

  function mockDutiesUnavailable(): void {
    for (const dutiesApi of Object.values(dutiesApis)) {
      dutiesApi.mockRejectedValue(new ApiError("Node is syncing", HttpStatusCode.SERVICE_UNAVAILABLE, "getDuties"));
    }
  }

  function mockDutiesAvailable(hasDuties = true): void {
    const meta = {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false};
    const dutiesAtEpoch = <T>(dutyEpoch: Epoch, duty: T): T[] => (hasDuties && dutyEpoch === epoch ? [duty] : []);
    const duty = {pubkey, validatorIndex, slot: dutySlot};
    const attesterDuty: routes.validator.AttesterDuty = {
      ...duty,
      committeeIndex: 1,
      committeeLength: 120,
      committeesAtSlot: 1,
      validatorCommitteeIndex: 1,
    };

    getProposerDutiesV2.mockImplementation(async (args) =>
      mockApiResponse({
        // The proposal of the previous slot is missed if the duties are only fetched in the duty slot
        data: [...dutiesAtEpoch(args.epoch, {...duty, slot: dutySlot - 1}), ...dutiesAtEpoch(args.epoch, duty)],
        meta,
      })
    );
    getAttesterDuties.mockImplementation(async (args) =>
      mockApiResponse({data: dutiesAtEpoch(args.epoch, attesterDuty), meta})
    );
    getPtcDuties.mockImplementation(async (args) => mockApiResponse({data: dutiesAtEpoch(args.epoch, duty), meta}));
    getSyncCommitteeDuties.mockImplementation(async (args) =>
      mockApiResponse({
        data: dutiesAtEpoch(args.epoch, {pubkey, validatorIndex, validatorSyncCommitteeIndices: [7]}),
        meta: {executionOptimistic: false},
      })
    );
  }

  /** Returns the number of requests by duty type since the last call */
  function takeRequestCounts(): number[] {
    return Object.values(dutiesApis).map((dutiesApi) => {
      const count = dutiesApi.mock.calls.length;
      dutiesApi.mockClear();
      return count;
    });
  }

  async function getDutyCounts(slot: Slot): Promise<number[]> {
    return [
      blockDuties.getblockProposersAtSlot(slot).length,
      attestationDuties.getDutiesAtSlot(slot)?.length ?? 0,
      ptcDuties.getDutiesAtSlot(slot)?.length ?? 0,
      (await syncCommitteeDuties.getDutiesAtSlot(slot))?.length ?? 0,
    ];
  }

  it("Should fetch duties again every slot until it succeeds if the beacon node reports to be synced", async () => {
    mockDutiesUnavailable();
    await clock.tickEpochFns(epoch, controller.signal);
    await clock.tickSlotFns(startSlot, controller.signal);
    // Proposer duties of the next epoch are not requested if those of the current epoch are not available
    expect(takeRequestCounts()).toEqual([1, 2, 2, 2]);

    await clock.tickSlotFns(dutySlot - 1, controller.signal);
    expect(takeRequestCounts()).toEqual([1, 2, 2, 2]);
    expect(await getDutyCounts(dutySlot)).toEqual([0, 0, 0, 0]);

    mockDutiesAvailable();
    await clock.tickSlotFns(dutySlot, controller.signal);
    expect(takeRequestCounts()).toEqual([2, 2, 2, 2]);
    expect(await getDutyCounts(dutySlot)).toEqual([1, 1, 1, 1]);
    expect(notifyBlockProductionFn).toHaveBeenCalledExactlyOnceWith(dutySlot, [pubkey]);

    await clock.tickSlotFns(dutySlot + 1, controller.signal);
    expect(takeRequestCounts()).toEqual([0, 0, 0, 0]);
    expect(notifyBlockProductionFn).toHaveBeenCalledOnce();
  });

  it("Should fetch duties again after a single failed request", async () => {
    mockDutiesAvailable();
    for (const dutiesApi of Object.values(dutiesApis)) dutiesApi.mockRejectedValueOnce(Error("Timeout"));
    await clock.tickEpochFns(epoch, controller.signal);
    expect(takeRequestCounts()).toEqual([1, 2, 2, 2]);

    await clock.tickSlotFns(startSlot + 1, controller.signal);
    expect(takeRequestCounts()).toEqual([2, 2, 2, 2]);

    await clock.tickSlotFns(startSlot + 2, controller.signal);
    expect(takeRequestCounts()).toEqual([0, 0, 0, 0]);
  });

  it("Should fetch duties again if the validator indices could not be fetched", async () => {
    mockDutiesAvailable();
    // Requested by the attestation, PTC and sync committee duties services
    for (let i = 0; i < 3; i++) api.beacon.postStateValidators.mockRejectedValueOnce(Error("Timeout"));
    await clock.tickEpochFns(epoch, controller.signal);
    expect(takeRequestCounts()).toEqual([2, 0, 0, 0]);

    await clock.tickSlotFns(startSlot + 1, controller.signal);
    expect(takeRequestCounts()).toEqual([0, 2, 2, 2]);
    expect(await getDutyCounts(dutySlot)).toEqual([1, 1, 1, 1]);
  });

  it("Should not fetch duties again if there are none", async () => {
    mockDutiesAvailable(false);
    await clock.tickEpochFns(epoch, controller.signal);
    expect(takeRequestCounts()).toEqual([2, 2, 2, 2]);

    await clock.tickSlotFns(startSlot + 1, controller.signal);
    expect(takeRequestCounts()).toEqual([0, 0, 0, 0]);
  });

  it("Should not fetch duties again if only the subnet subscriptions failed", async () => {
    mockDutiesAvailable();
    api.validator.prepareBeaconCommitteeSubnet.mockRejectedValue(Error("Timeout"));
    api.validator.prepareSyncCommitteeSubnets.mockRejectedValue(Error("Timeout"));
    await clock.tickEpochFns(epoch, controller.signal);
    expect(takeRequestCounts()).toEqual([2, 2, 2, 2]);
    expect(api.validator.prepareBeaconCommitteeSubnet).toHaveBeenCalledOnce();
    expect(api.validator.prepareSyncCommitteeSubnets).toHaveBeenCalledOnce();

    await clock.tickSlotFns(startSlot + 1, controller.signal);
    expect(takeRequestCounts()).toEqual([0, 0, 0, 0]);
  });

  it("Should not fetch duties while a previous request is pending", async () => {
    mockDutiesAvailable();
    let onAttesterDuties: () => void = () => {};
    const attesterDutiesPending = new Promise<void>((resolve) => {
      onAttesterDuties = resolve;
    });
    const attesterDutiesResponse = getAttesterDuties({epoch, indices: [validatorIndex]});
    getAttesterDuties.mockClear();
    getAttesterDuties.mockImplementationOnce(() => attesterDutiesPending.then(() => attesterDutiesResponse));

    const epochTask = clock.tickEpochFns(epoch, controller.signal);
    await vi.waitFor(() => expect(getAttesterDuties).toHaveBeenCalledOnce());
    await clock.tickSlotFns(startSlot + 1, controller.signal);
    expect(getAttesterDuties).toHaveBeenCalledOnce();

    onAttesterDuties();
    await epochTask;
    expect(attestationDuties.getDutiesAtSlot(dutySlot)).toHaveLength(1);
  });

  it.each(["syncing", "unreachable"])("Should not fetch duties while the beacon node is %s", async (state) => {
    if (state === "syncing") {
      mockSyncingStatus(true);
    } else {
      api.node.getSyncingStatus.mockRejectedValue(Error("ECONNREFUSED"));
    }
    mockDutiesUnavailable();
    await clock.tickEpochFns(epoch, controller.signal);
    takeRequestCounts();

    for (let slot = startSlot; slot < startSlot + SLOTS_PER_EPOCH - 2; slot++) {
      await clock.tickSlotFns(slot, controller.signal);
    }
    expect(takeRequestCounts()).toEqual([0, 0, 0, 0]);

    mockSyncingStatus(false);
    mockDutiesAvailable();
    await clock.tickSlotFns(startSlot + SLOTS_PER_EPOCH - 2, controller.signal);
    expect(takeRequestCounts()).toEqual([2, 2, 2, 2]);
  });
});

describe("scheduleDutiesTasks", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("Should run failed tasks again even if a previous run succeeds later", async () => {
    const config = getConfig(ForkName.gloas);
    const slotMs = config.SLOT_DURATION_MS;
    const controller = new AbortController();
    // Start in the second to last slot of epoch 1
    vi.useFakeTimers({now: (computeStartSlotAtEpoch(2) - 2) * slotMs});
    const clock = new Clock(config, loggerVc, {genesisTime: 0});
    const tracker = {isNodeSynced: () => true, runOnResynced: () => {}} as Partial<SyncingStatusTracker>;
    const runDutiesTasks = vi
      .fn<(epoch: Epoch) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      // Second run succeeds after the tasks of epoch 2 failed
      .mockImplementationOnce(() => sleep(1.5 * slotMs).then(() => true))
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);

    scheduleDutiesTasks(clock, tracker as SyncingStatusTracker, runDutiesTasks);
    clock.start(controller.signal);
    await vi.advanceTimersByTimeAsync(2 * slotMs);
    expect(runDutiesTasks.mock.calls).toEqual([[1], [1], [2]]);

    await vi.advanceTimersByTimeAsync(2 * slotMs);
    expect(runDutiesTasks.mock.calls).toEqual([[1], [1], [2], [2]]);
    controller.abort();
  });
});
