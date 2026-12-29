import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {toHexString} from "@chainsafe/ssz";
import {routes} from "@lodestar/api";
import {createChainForkConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {SecretKey} from "@lodestar/native/blst";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {gloas, ssz} from "@lodestar/types";
import {LogLevel} from "@lodestar/utils";
import {ChainHeaderTracker} from "../../../src/services/chainHeaderTracker.js";
import {ValidatorEventEmitter} from "../../../src/services/emitter.js";
import {PtcService} from "../../../src/services/ptc.js";
import {PtcDutiesService} from "../../../src/services/ptcDuties.js";
import {SyncingStatusTracker} from "../../../src/services/syncingStatusTracker.js";
import {ValidatorStore} from "../../../src/services/validatorStore.js";
import {getApiClientStub, mockApiResponse} from "../../utils/apiStub.js";
import {ClockMock} from "../../utils/clock.js";
import {loggerVc} from "../../utils/logger.js";
import {ZERO_HASH, ZERO_HASH_HEX} from "../../utils/types.js";

vi.mock("../../../src/services/validatorStore.js");
vi.mock("../../../src/services/emitter.js");
vi.mock("../../../src/services/chainHeaderTracker.js");
vi.mock("../../../src/services/syncingStatusTracker.js");

describe("PtcService", () => {
  const api = getApiClientStub();
  // @ts-expect-error - Mocked class doesn't need parameters
  const validatorStore = vi.mocked(new ValidatorStore({}, {defaultConfig: {}}));
  const emitter = vi.mocked(new ValidatorEventEmitter());
  // @ts-expect-error - Mocked class doesn't need parameters
  const chainHeadTracker = vi.mocked(new ChainHeaderTracker());
  // @ts-expect-error - Mocked class doesn't need parameters
  const syncingStatusTracker = vi.mocked(new SyncingStatusTracker({}, api, new ClockMock(), null));

  let pubkeys: Uint8Array[];
  let controller: AbortController;

  beforeEach(() => {
    controller = new AbortController();
    const secretKeys = Array.from({length: 1}, (_, i) => SecretKey.fromBytes(Buffer.alloc(32, i + 1)));
    pubkeys = secretKeys.map((sk) => sk.toPublicKey().toBytes());

    vi.spyOn(validatorStore, "votingPubkeys");
    vi.spyOn(validatorStore, "getAllLocalIndices");
    vi.spyOn(validatorStore, "pollValidatorIndices");
    vi.spyOn(validatorStore, "hasVotingPubkey");
    vi.spyOn(validatorStore, "isDoppelgangerSafe");
    vi.spyOn(validatorStore, "hasSomeValidators");
    vi.spyOn(validatorStore, "signPayloadAttestation");

    validatorStore.votingPubkeys.mockReturnValue(pubkeys.map(toHexString));
    validatorStore.getAllLocalIndices.mockReturnValue([0]);
    validatorStore.pollValidatorIndices.mockResolvedValue([]);
    validatorStore.hasVotingPubkey.mockReturnValue(true);
    validatorStore.isDoppelgangerSafe.mockReturnValue(true);
    validatorStore.hasSomeValidators.mockReturnValue(true);
  });

  afterEach(() => {
    controller.abort();
    vi.resetAllMocks();
  });

  it("Should produce, sign, and publish payload attestation messages", async () => {
    const slot = 0;
    const clock = new ClockMock();
    const config = createChainForkConfig({...defaultConfig, GLOAS_FORK_EPOCH: 0});
    const ptcService = new PtcService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      emitter,
      chainHeadTracker,
      syncingStatusTracker,
      null
    );

    const duty: routes.validator.PtcDuty = {
      slot,
      validatorIndex: 0,
      pubkey: pubkeys[0],
    };
    const payloadAttestationData = ssz.gloas.PayloadAttestationData.defaultValue();
    const payloadAttestationMessage: gloas.PayloadAttestationMessage = {
      validatorIndex: duty.validatorIndex,
      data: payloadAttestationData,
      signature: ZERO_HASH,
    };

    vi.spyOn(ptcService["dutiesService"], "getDutiesAtSlot").mockReturnValue([duty]);
    ptcService["waitForCanonicalPayload"] = vi.fn().mockResolvedValue(undefined);
    api.validator.producePayloadAttestationData.mockResolvedValue(
      mockApiResponse({data: payloadAttestationData, meta: {version: config.getForkName(slot)}})
    );
    validatorStore.signPayloadAttestation.mockResolvedValue(payloadAttestationMessage);
    api.beacon.submitPayloadAttestationMessages.mockResolvedValue(mockApiResponse({}));

    await clock.tickSlotFns(slot, controller.signal);

    expect(api.validator.producePayloadAttestationData).toHaveBeenCalledWith({slot});
    expect(validatorStore.signPayloadAttestation).toHaveBeenCalledWith(
      duty,
      payloadAttestationData,
      clock.getCurrentSlot(),
      loggerVc
    );
    expect(api.beacon.submitPayloadAttestationMessages).toHaveBeenCalledWith({
      payloadAttestationMessages: [payloadAttestationMessage],
    });
  });

  it.each([
    {name: "holds back the vote", payloadAvailable: true, activeSlots: {from: 0, to: 0}, waits: true, logs: true},
    {name: "has nothing to hold back", payloadAvailable: false, activeSlots: undefined, waits: true, logs: false},
    {name: "is not active", payloadAvailable: true, activeSlots: {from: 1, to: 1}, waits: false, logs: false},
  ])("Should attest at the PTC deadline and log it only if it $name", async (testCase) => {
    vi.useFakeTimers();
    try {
      const slot = 0;
      const clock = new ClockMock();
      const config = createChainForkConfig({...defaultConfig, GLOAS_FORK_EPOCH: 0});
      const ptcService = new PtcService(
        config,
        loggerVc,
        api,
        clock,
        validatorStore,
        emitter,
        chainHeadTracker,
        syncingStatusTracker,
        null,
        {adversarialActiveSlots: testCase.activeSlots, adversarialPtcAttestAtDeadline: true}
      );
      const warn = vi.spyOn(loggerVc, LogLevel.warn);
      const duty: routes.validator.PtcDuty = {slot, validatorIndex: 0, pubkey: pubkeys[0]};
      const data = ssz.gloas.PayloadAttestationData.defaultValue();
      vi.spyOn(ptcService["dutiesService"], "getDutiesAtSlot").mockReturnValue([duty]);
      ptcService["waitForCanonicalPayload"] = () =>
        testCase.payloadAvailable ? Promise.resolve() : new Promise<void>(() => {});
      api.validator.producePayloadAttestationData.mockResolvedValue(
        mockApiResponse({data, meta: {version: config.getForkName(slot)}})
      );
      validatorStore.signPayloadAttestation.mockResolvedValue({validatorIndex: 0, data, signature: ZERO_HASH});
      api.beacon.submitPayloadAttestationMessages.mockResolvedValue(mockApiResponse({}));

      const tick = clock.tickSlotFns(slot, controller.signal);
      const dueMs = config.getPayloadAttestationDueMs(config.getForkName(slot));
      await vi.advanceTimersByTimeAsync(dueMs - 1);
      expect(api.beacon.submitPayloadAttestationMessages).toHaveBeenCalledTimes(testCase.waits ? 0 : 1);
      await vi.advanceTimersByTimeAsync(1);
      await tick;

      expect(api.beacon.submitPayloadAttestationMessages).toHaveBeenCalledOnce();
      expect(warn.mock.calls.map(([message]) => message)).toEqual(
        testCase.logs ? ["ADVERSARIAL: ptc.attestAtDeadline"] : []
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<{mode: "flip" | "silent"; activeSlots?: {from: number; to: number}; vote: boolean | null; logs: boolean}>([
    {mode: "flip", vote: false, logs: true},
    {mode: "silent", vote: null, logs: true},
    {mode: "flip", activeSlots: {from: 1, to: 1}, vote: true, logs: false},
    {mode: "silent", activeSlots: {from: 1, to: 1}, vote: true, logs: false},
  ])("Should sign at most one vote with adversarial vote %o", async ({mode, activeSlots, vote, logs}) => {
    const slot = 0;
    const clock = new ClockMock();
    const config = createChainForkConfig({...defaultConfig, GLOAS_FORK_EPOCH: 0});
    const ptcService = new PtcService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      emitter,
      chainHeadTracker,
      syncingStatusTracker,
      null,
      {adversarialActiveSlots: activeSlots, adversarialPtcVote: mode}
    );
    const warn = vi.spyOn(loggerVc, LogLevel.warn);
    const duty: routes.validator.PtcDuty = {slot, validatorIndex: 0, pubkey: pubkeys[0]};
    const data = {...ssz.gloas.PayloadAttestationData.defaultValue(), payloadPresent: true, blobDataAvailable: true};
    vi.spyOn(ptcService["dutiesService"], "getDutiesAtSlot").mockReturnValue([duty]);
    ptcService["waitForCanonicalPayload"] = vi.fn().mockResolvedValue(undefined);
    api.validator.producePayloadAttestationData.mockResolvedValue(
      mockApiResponse({data, meta: {version: config.getForkName(slot)}})
    );
    validatorStore.signPayloadAttestation.mockImplementation(async (_duty, data) => ({
      validatorIndex: 0,
      data,
      signature: ZERO_HASH,
    }));
    api.beacon.submitPayloadAttestationMessages.mockResolvedValue(mockApiResponse({}));

    await clock.tickSlotFns(slot, controller.signal);

    const published = api.beacon.submitPayloadAttestationMessages.mock.calls.flatMap(
      ([{payloadAttestationMessages}]) => payloadAttestationMessages
    );
    expect(validatorStore.signPayloadAttestation).toHaveBeenCalledTimes(vote === null ? 0 : 1);
    expect(published.map(({data}) => [data.payloadPresent, data.blobDataAvailable])).toEqual(
      vote === null ? [] : [[vote, vote]]
    );
    expect(warn.mock.calls.map(([message]) => message)).toEqual(logs ? ["ADVERSARIAL: ptc.vote"] : []);
  });

  it("Should skip submission when no beacon block has been seen for the assigned slot", async () => {
    const slot = 0;
    const clock = new ClockMock();
    const config = createChainForkConfig({...defaultConfig, GLOAS_FORK_EPOCH: 0});
    const ptcService = new PtcService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      emitter,
      chainHeadTracker,
      syncingStatusTracker,
      null
    );

    const duty: routes.validator.PtcDuty = {
      slot,
      validatorIndex: 0,
      pubkey: pubkeys[0],
    };

    vi.spyOn(ptcService["dutiesService"], "getDutiesAtSlot").mockReturnValue([duty]);
    ptcService["waitForCanonicalPayload"] = vi.fn().mockResolvedValue(undefined);
    // No canonical block at slot
    api.validator.producePayloadAttestationData.mockResolvedValue(
      mockApiResponse({data: undefined, meta: {version: config.getForkName(slot)}})
    );

    await clock.tickSlotFns(slot, controller.signal);

    expect(api.validator.producePayloadAttestationData).toHaveBeenCalledWith({slot});
    expect(validatorStore.signPayloadAttestation).not.toHaveBeenCalled();
    expect(api.beacon.submitPayloadAttestationMessages).not.toHaveBeenCalled();
  });

  it.each([1, 2])(
    "Should merge duties for a newly discovered validator with %i cached duties",
    async (existingCount) => {
      const clock = new ClockMock();
      const config = createChainForkConfig({...defaultConfig, GLOAS_FORK_EPOCH: 0});
      const duties: routes.validator.PtcDuty[] = Array.from({length: existingCount + 1}, (_, validatorIndex) => ({
        slot: 0,
        validatorIndex,
        pubkey: SecretKey.fromBytes(Buffer.alloc(32, validatorIndex + 1))
          .toPublicKey()
          .toBytes(),
      }));
      const existingIndices = duties.slice(0, existingCount).map((duty) => duty.validatorIndex);
      validatorStore.getAllLocalIndices.mockReturnValue(existingIndices);
      api.validator.getPtcDuties.mockImplementation(async ({epoch, indices}) =>
        mockApiResponse({
          data: duties
            .filter((duty) => indices.includes(duty.validatorIndex))
            .map((duty) => ({...duty, slot: epoch * SLOTS_PER_EPOCH})),
          meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false},
        })
      );
      const ptcDutiesService = new PtcDutiesService(
        config,
        loggerVc,
        api,
        clock,
        validatorStore,
        chainHeadTracker,
        syncingStatusTracker,
        null
      );

      await clock.tickEpochFns(0, controller.signal);
      expect(ptcDutiesService.getDutiesAtSlot(0)).toEqual(duties.slice(0, existingCount));

      validatorStore.pollValidatorIndices.mockResolvedValueOnce([existingCount]);
      await clock.tickEpochFns(0, controller.signal);

      expect(api.validator.getPtcDuties).toHaveBeenCalledWith({epoch: 0, indices: [existingCount]});
      expect(ptcDutiesService.getDutiesAtSlot(0)).toEqual(duties);
      expect(ptcDutiesService.getDutiesAtSlot(SLOTS_PER_EPOCH)).toEqual(
        duties.map((duty) => ({...duty, slot: SLOTS_PER_EPOCH}))
      );
    }
  );

  it("Should redownload PTC duties when dependent root changes", async () => {
    const slot = SLOTS_PER_EPOCH;
    const newDependentRoot = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const clock = new ClockMock();
    const config = createChainForkConfig({...defaultConfig, GLOAS_FORK_EPOCH: 0});
    const duty: routes.validator.PtcDuty = {
      slot,
      validatorIndex: 0,
      pubkey: pubkeys[0],
    };
    const reorgedDuty: routes.validator.PtcDuty = {
      ...duty,
      slot: slot + 1,
    };

    api.validator.getPtcDuties.mockResolvedValue(
      mockApiResponse({data: [duty], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    const ptcDutiesService = new PtcDutiesService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeadTracker,
      syncingStatusTracker,
      null
    );

    await clock.tickEpochFns(1, controller.signal);
    expect(ptcDutiesService.getDutiesAtSlot(slot)).toEqual([duty]);

    api.validator.getPtcDuties.mockResolvedValueOnce(
      mockApiResponse({data: [reorgedDuty], meta: {dependentRoot: newDependentRoot, executionOptimistic: false}})
    );

    await ptcDutiesService["onNewHead"]({
      slot,
      head: newDependentRoot,
      previousDutyDependentRoot: newDependentRoot,
      currentDutyDependentRoot: ZERO_HASH_HEX,
    });

    expect(ptcDutiesService.getDutiesAtSlot(slot + 1)).toEqual([reorgedDuty]);
  });

  it("Should redownload PTC duties of the first Gloas epoch when the previous epoch is reorged", async () => {
    const slot = SLOTS_PER_EPOCH;
    const newDependentRoot = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const clock = new ClockMock();
    const config = createChainForkConfig({...defaultConfig, GLOAS_FORK_EPOCH: 1});
    const duty: routes.validator.PtcDuty = {
      slot,
      validatorIndex: 0,
      pubkey: pubkeys[0],
    };
    const reorgedDuty: routes.validator.PtcDuty = {
      ...duty,
      slot: slot + 1,
    };

    api.validator.getPtcDuties.mockResolvedValue(
      mockApiResponse({data: [duty], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    const ptcDutiesService = new PtcDutiesService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeadTracker,
      syncingStatusTracker,
      null
    );

    await clock.tickEpochFns(1, controller.signal);
    expect(ptcDutiesService.getDutiesAtSlot(slot)).toEqual([duty]);

    // The last block of the previous epoch also decides the next epoch duties, both are redownloaded
    api.validator.getPtcDuties.mockResolvedValue(
      mockApiResponse({data: [reorgedDuty], meta: {dependentRoot: newDependentRoot, executionOptimistic: false}})
    );

    await ptcDutiesService["onNewHead"]({
      slot,
      head: newDependentRoot,
      previousDutyDependentRoot: ZERO_HASH_HEX,
      currentDutyDependentRoot: newDependentRoot,
    });

    expect(ptcDutiesService.getDutiesAtSlot(slot + 1)).toEqual([reorgedDuty]);
  });

  it("Should redownload PTC duties of the Izar upgrade epoch when the last block before it is reorged", async () => {
    const slot = SLOTS_PER_EPOCH;
    const newDependentRoot = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const clock = new ClockMock();
    const config = createChainForkConfig({
      ...defaultConfig,
      GLOAS_FORK_EPOCH: 0,
      HEZE_FORK_EPOCH: 0,
      IZAR_FORK_EPOCH: 1,
    });
    const duty: routes.validator.PtcDuty = {slot, validatorIndex: 0, pubkey: pubkeys[0]};
    const reorgedDuty: routes.validator.PtcDuty = {...duty, slot: slot + 1};

    api.validator.getPtcDuties.mockResolvedValue(
      mockApiResponse({data: [duty], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );
    const ptcDutiesService = new PtcDutiesService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeadTracker,
      syncingStatusTracker,
      null
    );
    await clock.tickEpochFns(1, controller.signal);
    expect(ptcDutiesService.getDutiesAtSlot(slot)).toEqual([duty]);

    api.validator.getPtcDuties.mockResolvedValue(
      mockApiResponse({data: [reorgedDuty], meta: {dependentRoot: newDependentRoot, executionOptimistic: false}})
    );
    await ptcDutiesService["onNewHead"]({
      slot,
      head: newDependentRoot,
      previousDutyDependentRoot: ZERO_HASH_HEX,
      currentDutyDependentRoot: newDependentRoot,
    });

    expect(ptcDutiesService.getDutiesAtSlot(slot + 1)).toEqual([reorgedDuty]);
  });

  it("Should redownload PTC duties of the Izar upgrade epoch when a head before it changes the last block", async () => {
    const lastSlotBeforeUpgrade = SLOTS_PER_EPOCH - 1;
    const lateBlockRoot = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const clock = new ClockMock();
    const config = createChainForkConfig({
      ...defaultConfig,
      GLOAS_FORK_EPOCH: 0,
      HEZE_FORK_EPOCH: 0,
      IZAR_FORK_EPOCH: 1,
    });
    // The beacon node serves the duties its head decides, the head is the last block before the upgrade
    let bnHead = ZERO_HASH_HEX;
    const dutySlotByHead = new Map([
      [ZERO_HASH_HEX, SLOTS_PER_EPOCH],
      [lateBlockRoot, SLOTS_PER_EPOCH + 1],
    ]);
    api.validator.getPtcDuties.mockImplementation(async ({epoch}) =>
      mockApiResponse({
        data: [
          {
            slot: (dutySlotByHead.get(bnHead) ?? 0) + (epoch - 1) * SLOTS_PER_EPOCH,
            validatorIndex: 0,
            pubkey: pubkeys[0],
          },
        ],
        meta: {dependentRoot: bnHead, executionOptimistic: false},
      })
    );
    const ptcDutiesService = new PtcDutiesService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeadTracker,
      syncingStatusTracker,
      null
    );
    const getUpgradeEpochPolls = (): number =>
      api.validator.getPtcDuties.mock.calls.filter(([{epoch}]) => epoch === 1).length;

    await clock.tickEpochFns(1, controller.signal);
    expect(ptcDutiesService.getDutiesAtSlot(SLOTS_PER_EPOCH)).toHaveLength(1);
    expect(getUpgradeEpochPolls()).toBe(1);

    // A late block in the last slot before the upgrade becomes head, its epoch is the one before the upgrade
    bnHead = lateBlockRoot;
    await ptcDutiesService["onNewHead"]({
      slot: lastSlotBeforeUpgrade,
      head: lateBlockRoot,
      previousDutyDependentRoot: ZERO_HASH_HEX,
      currentDutyDependentRoot: ZERO_HASH_HEX,
    });
    expect(ptcDutiesService.getDutiesAtSlot(SLOTS_PER_EPOCH)).toEqual([]);
    expect(ptcDutiesService.getDutiesAtSlot(SLOTS_PER_EPOCH + 1)).toHaveLength(1);
    expect(getUpgradeEpochPolls()).toBe(2);

    // The late block is reorged out again, the slots after the new head are empty
    bnHead = ZERO_HASH_HEX;
    await ptcDutiesService["onNewHead"]({
      slot: lastSlotBeforeUpgrade - 2,
      head: ZERO_HASH_HEX,
      previousDutyDependentRoot: ZERO_HASH_HEX,
      currentDutyDependentRoot: ZERO_HASH_HEX,
    });
    expect(ptcDutiesService.getDutiesAtSlot(SLOTS_PER_EPOCH)).toHaveLength(1);
    expect(getUpgradeEpochPolls()).toBe(3);

    // A head that names the block the duties were drawn from does not redownload them
    await ptcDutiesService["onNewHead"]({
      slot: lastSlotBeforeUpgrade - 2,
      head: ZERO_HASH_HEX,
      previousDutyDependentRoot: ZERO_HASH_HEX,
      currentDutyDependentRoot: lateBlockRoot,
    });
    expect(getUpgradeEpochPolls()).toBe(3);
  });

  it("Should redownload PTC duties of the Izar upgrade epoch when a head two epochs before it changes", async () => {
    const reorgedRoot = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const clock = new ClockMock();
    const config = createChainForkConfig({
      ...defaultConfig,
      GLOAS_FORK_EPOCH: 0,
      HEZE_FORK_EPOCH: 0,
      IZAR_FORK_EPOCH: 2,
    });
    let bnHead = ZERO_HASH_HEX;
    api.validator.getPtcDuties.mockImplementation(async () =>
      mockApiResponse({data: [], meta: {dependentRoot: bnHead, executionOptimistic: false}})
    );
    const ptcDutiesService = new PtcDutiesService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeadTracker,
      syncingStatusTracker,
      null
    );

    await clock.tickEpochFns(2, controller.signal);
    expect(ptcDutiesService["dutiesByIndexByEpoch"].get(2)?.dependentRoot).toBe(ZERO_HASH_HEX);

    // The epoch before the upgrade is empty, a reorg replaces the last block of the epoch before it
    bnHead = reorgedRoot;
    await ptcDutiesService["onNewHead"]({
      slot: SLOTS_PER_EPOCH - 1,
      head: reorgedRoot,
      previousDutyDependentRoot: ZERO_HASH_HEX,
      currentDutyDependentRoot: ZERO_HASH_HEX,
    });
    expect(ptcDutiesService["dutiesByIndexByEpoch"].get(2)?.dependentRoot).toBe(reorgedRoot);
  });

  it("Should redownload PTC duties of the Izar upgrade epoch for the latest head when it changes during a download", async () => {
    const lateBlockRoot = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const otherRoot = "0x2222222222222222222222222222222222222222222222222222222222222222";
    const clock = new ClockMock();
    const config = createChainForkConfig({
      ...defaultConfig,
      GLOAS_FORK_EPOCH: 0,
      HEZE_FORK_EPOCH: 0,
      IZAR_FORK_EPOCH: 1,
    });
    // The beacon node serves the duties of the head it has when the request comes in
    let bnHead = ZERO_HASH_HEX;
    let fetchGate = Promise.resolve();
    let releaseFetch = (): void => {};
    const holdFetches = (): void => {
      fetchGate = new Promise((resolve) => {
        releaseFetch = resolve;
      });
    };
    api.validator.getPtcDuties.mockImplementation(async ({epoch}) => {
      const dependentRoot = bnHead;
      if (epoch === 1) await fetchGate;
      return mockApiResponse({data: [], meta: {dependentRoot, executionOptimistic: false}});
    });
    const ptcDutiesService = new PtcDutiesService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeadTracker,
      syncingStatusTracker,
      null
    );
    const getUpgradeEpochPolls = (): number =>
      api.validator.getPtcDuties.mock.calls.filter(([{epoch}]) => epoch === 1).length;
    const getUpgradeEpochDependentRoot = (): string | undefined =>
      ptcDutiesService["dutiesByIndexByEpoch"].get(1)?.dependentRoot;
    const onHeadBeforeUpgrade = (head: string): Promise<void> =>
      ptcDutiesService["onNewHead"]({
        slot: SLOTS_PER_EPOCH - 1,
        head,
        previousDutyDependentRoot: ZERO_HASH_HEX,
        currentDutyDependentRoot: ZERO_HASH_HEX,
      });

    // A late block before the upgrade becomes head while the download at the start of the upgrade epoch is in flight
    holdFetches();
    const epochTick = clock.tickEpochFns(1, controller.signal);
    await vi.waitFor(() => expect(getUpgradeEpochPolls()).toBe(1));
    bnHead = lateBlockRoot;
    await onHeadBeforeUpgrade(lateBlockRoot);
    releaseFetch();
    await epochTick;
    expect(getUpgradeEpochDependentRoot()).toBe(lateBlockRoot);
    expect(getUpgradeEpochPolls()).toBe(2);

    // The head changes twice and goes back to the late block while the download for the first change is in flight
    holdFetches();
    const headEvents: Promise<void>[] = [];
    for (const head of [otherRoot, ZERO_HASH_HEX, lateBlockRoot]) {
      bnHead = head;
      headEvents.push(onHeadBeforeUpgrade(head));
    }
    releaseFetch();
    await Promise.all(headEvents);
    expect(getUpgradeEpochDependentRoot()).toBe(lateBlockRoot);
    expect(getUpgradeEpochPolls()).toBe(4);
  });

  it("Should not poll PTC duties before the first Gloas epoch", async () => {
    const clock = new ClockMock();
    const config = createChainForkConfig({...defaultConfig, GLOAS_FORK_EPOCH: 1});
    api.validator.getPtcDuties.mockResolvedValue(
      mockApiResponse({data: [], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    new PtcDutiesService(config, loggerVc, api, clock, validatorStore, chainHeadTracker, syncingStatusTracker, null);

    await clock.tickEpochFns(0, controller.signal);
    expect(api.validator.getPtcDuties).not.toHaveBeenCalled();

    await clock.tickEpochFns(1, controller.signal);
    expect(api.validator.getPtcDuties).toHaveBeenCalledWith({epoch: 1, indices: [0]});
    expect(api.validator.getPtcDuties).toHaveBeenCalledWith({epoch: 2, indices: [0]});
  });

  it("Should not wait for the payload at a slot without duties", async () => {
    const clock = new ClockMock();
    const config = createChainForkConfig({...defaultConfig, GLOAS_FORK_EPOCH: 0});
    const ptcService = new PtcService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      emitter,
      chainHeadTracker,
      syncingStatusTracker,
      null
    );
    const waitForCanonicalPayload = vi.fn().mockResolvedValue(undefined);
    ptcService["waitForCanonicalPayload"] = waitForCanonicalPayload;

    await clock.tickSlotFns(1, controller.signal);

    expect(waitForCanonicalPayload).not.toHaveBeenCalled();
    expect(api.validator.producePayloadAttestationData).not.toHaveBeenCalled();
  });

  it("Should perform duties of the first Gloas slot polled after the slot started", async () => {
    const clock = new ClockMock();
    const config = createChainForkConfig({...defaultConfig, GLOAS_FORK_EPOCH: 1});
    const slot = SLOTS_PER_EPOCH;
    const ptcService = new PtcService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      emitter,
      chainHeadTracker,
      syncingStatusTracker,
      null
    );

    const duty: routes.validator.PtcDuty = {
      slot,
      validatorIndex: 0,
      pubkey: pubkeys[0],
    };
    const payloadAttestationData = ssz.gloas.PayloadAttestationData.defaultValue();
    const payloadAttestationMessage: gloas.PayloadAttestationMessage = {
      validatorIndex: duty.validatorIndex,
      data: payloadAttestationData,
      signature: ZERO_HASH,
    };

    api.validator.getPtcDuties.mockImplementation(async ({epoch}) =>
      mockApiResponse({
        data: [{...duty, slot: epoch * SLOTS_PER_EPOCH}],
        meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false},
      })
    );
    let onPayloadAvailable!: () => void;
    ptcService["waitForCanonicalPayload"] = vi.fn().mockReturnValue(
      new Promise<void>((resolve) => {
        onPayloadAvailable = resolve;
      })
    );
    api.validator.producePayloadAttestationData.mockResolvedValue(
      mockApiResponse({data: payloadAttestationData, meta: {version: config.getForkName(slot)}})
    );
    validatorStore.signPayloadAttestation.mockResolvedValue(payloadAttestationMessage);
    api.beacon.submitPayloadAttestationMessages.mockResolvedValue(mockApiResponse({}));

    // Slot task starts before duties of the epoch are polled
    const slotTask = clock.tickSlotFns(slot, controller.signal);
    await clock.tickEpochFns(1, controller.signal);
    onPayloadAvailable();
    await slotTask;

    expect(api.beacon.submitPayloadAttestationMessages).toHaveBeenCalledWith({
      payloadAttestationMessages: [payloadAttestationMessage],
    });
  });

  it("Should perform duties of the Izar upgrade epoch polled after its first slot started", async () => {
    const clock = new ClockMock();
    const config = createChainForkConfig({
      ...defaultConfig,
      GLOAS_FORK_EPOCH: 0,
      HEZE_FORK_EPOCH: 0,
      IZAR_FORK_EPOCH: 1,
    });
    const slot = SLOTS_PER_EPOCH;
    const ptcService = new PtcService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      emitter,
      chainHeadTracker,
      syncingStatusTracker,
      null
    );

    const duty: routes.validator.PtcDuty = {slot, validatorIndex: 0, pubkey: pubkeys[0]};
    const payloadAttestationData = ssz.gloas.PayloadAttestationData.defaultValue();
    const payloadAttestationMessage: gloas.PayloadAttestationMessage = {
      validatorIndex: duty.validatorIndex,
      data: payloadAttestationData,
      signature: ZERO_HASH,
    };

    api.validator.getPtcDuties.mockImplementation(async ({epoch}) =>
      mockApiResponse({
        data: [{...duty, slot: epoch * SLOTS_PER_EPOCH}],
        meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false},
      })
    );
    let onPayloadAvailable!: () => void;
    ptcService["waitForCanonicalPayload"] = vi.fn().mockReturnValue(
      new Promise<void>((resolve) => {
        onPayloadAvailable = resolve;
      })
    );
    api.validator.producePayloadAttestationData.mockResolvedValue(
      mockApiResponse({data: payloadAttestationData, meta: {version: config.getForkName(slot)}})
    );
    validatorStore.signPayloadAttestation.mockResolvedValue(payloadAttestationMessage);
    api.beacon.submitPayloadAttestationMessages.mockResolvedValue(mockApiResponse({}));

    // Duties of the upgrade epoch are only polled at its start, the slot task starts before they are in
    const slotTask = clock.tickSlotFns(slot, controller.signal);
    await clock.tickEpochFns(1, controller.signal);
    onPayloadAvailable();
    await slotTask;

    expect(api.beacon.submitPayloadAttestationMessages).toHaveBeenCalledWith({
      payloadAttestationMessages: [payloadAttestationMessage],
    });
  });
});
