import {toBufferBE} from "@vekexasia/bigint-buffer2";
import {Mocked, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from "vitest";
import {toHexString} from "@chainsafe/ssz";
import {routes} from "@lodestar/api";
import {createChainForkConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {SecretKey} from "@lodestar/native/blst";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {AttestationDutiesService} from "../../../src/services/attestationDuties.js";
import {ChainHeaderTracker, HeadEventData} from "../../../src/services/chainHeaderTracker.js";
import {SyncingStatusTracker} from "../../../src/services/syncingStatusTracker.js";
import {ValidatorStore} from "../../../src/services/validatorStore.js";
import {getApiClientStub, mockApiResponse} from "../../utils/apiStub.js";
import {ClockMock} from "../../utils/clock.js";
import {loggerVc} from "../../utils/logger.js";
import {ZERO_HASH_HEX} from "../../utils/types.js";
import {initValidatorStore} from "../../utils/validatorStore.js";

vi.mock("../../../src/services/chainHeaderTracker.js");

const forksAtGenesis = {
  ALTAIR_FORK_EPOCH: 0,
  BELLATRIX_FORK_EPOCH: 0,
  CAPELLA_FORK_EPOCH: 0,
  DENEB_FORK_EPOCH: 0,
  ELECTRA_FORK_EPOCH: 0,
  FULU_FORK_EPOCH: 0,
  GLOAS_FORK_EPOCH: 0,
  HEZE_FORK_EPOCH: 0,
  IZAR_FORK_EPOCH: 0,
};

describe("AttestationDutiesService", () => {
  const api = getApiClientStub();
  const config = createChainForkConfig(chainConfig);

  let validatorStore: ValidatorStore;

  // @ts-expect-error - Mocked class don't need parameters
  const chainHeadTracker = new ChainHeaderTracker() as Mocked<ChainHeaderTracker>;
  let pubkeys: Uint8Array[]; // Initialize pubkeys in before() so bls is already initialized

  // Sample validator
  const index = 4;
  // Sample validator
  const defaultValidator: routes.beacon.ValidatorResponse = {
    index,
    balance: 32e9,
    status: "active_ongoing",
    validator: ssz.phase0.Validator.defaultValue(),
  };

  beforeAll(async () => {
    const secretKeys = [SecretKey.fromBytes(toBufferBE(BigInt(98), 32))];
    pubkeys = secretKeys.map((sk) => sk.toPublicKey().toBytes());
    validatorStore = await initValidatorStore(secretKeys, api, chainConfig);
  });

  let controller: AbortController; // To stop clock
  beforeEach(() => {
    controller = new AbortController();
    // Reply with an active validator that has an index
    const validatorResponse = {
      ...defaultValidator,
      index,
      validator: {...defaultValidator.validator, pubkey: pubkeys[0]},
    };
    api.beacon.postStateValidators.mockResolvedValue(
      mockApiResponse({data: [validatorResponse], meta: {executionOptimistic: false, finalized: false}})
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    controller.abort();
  });

  it("Should fetch indexes and duties", async () => {
    // Reply with some duties
    const slot = 1;
    const epoch = computeEpochAtSlot(slot);
    const duty: routes.validator.AttesterDuty = {
      slot: slot,
      committeeIndex: 1,
      committeeLength: 120,
      committeesAtSlot: 120,
      validatorCommitteeIndex: 1,
      validatorIndex: index,
      pubkey: pubkeys[0],
    };
    api.validator.getAttesterDuties.mockResolvedValue(
      mockApiResponse({data: [duty], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    // Accept all subscriptions
    api.validator.prepareBeaconCommitteeSubnet.mockResolvedValue(mockApiResponse({}));

    // Clock will call runDutiesTasks() immediately
    const clock = new ClockMock();
    const syncingStatusTracker = new SyncingStatusTracker(loggerVc, api, clock, null);
    const dutiesService = new AttestationDutiesService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeadTracker,
      syncingStatusTracker,
      null
    );

    // Trigger clock onSlot for slot 0
    await clock.tickEpochFns(0, controller.signal);

    // Validator index should be persisted
    expect(validatorStore.getAllLocalIndices()).toEqual([index]);
    expect(validatorStore.getPubkeyOfIndex(index)).toBe(toHexString(pubkeys[0]));

    // Duties for this and next epoch should be persisted
    expect(Object.fromEntries(dutiesService["dutiesByIndexByEpoch"].get(epoch)?.dutiesByIndex || new Map())).toEqual({
      // Since the ZERO_HASH won't pass the isAggregator test, selectionProof is null
      [index]: {duty, selectionProof: null},
    });
    expect(
      Object.fromEntries(dutiesService["dutiesByIndexByEpoch"].get(epoch + 1)?.dutiesByIndex || new Map())
    ).toEqual({
      // Since the ZERO_HASH won't pass the isAggregator test, selectionProof is null
      [index]: {duty, selectionProof: null},
    });

    expect(dutiesService.getDutiesAtSlot(slot)).toEqual([{duty, selectionProof: null}]);

    expect(api.validator.prepareBeaconCommitteeSubnet).toHaveBeenCalledOnce();
  });

  it("Should not sign selection proofs from Izar on", async () => {
    const slot = 1;
    const duty: routes.validator.AttesterDuty = {
      slot,
      committeeIndex: 1,
      committeeLength: 1,
      committeesAtSlot: 1,
      validatorCommitteeIndex: 0,
      validatorIndex: index,
      pubkey: pubkeys[0],
    };
    api.validator.getAttesterDuties.mockResolvedValue(
      mockApiResponse({data: [duty], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );
    api.validator.prepareBeaconCommitteeSubnet.mockResolvedValue(mockApiResponse({}));
    const signSelectionProof = vi.spyOn(validatorStore, "signAttestationSelectionProof");

    const clock = new ClockMock();
    const izarConfig = createChainForkConfig({...chainConfig, ...forksAtGenesis});
    const dutiesService = new AttestationDutiesService(
      izarConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeadTracker,
      new SyncingStatusTracker(loggerVc, api, clock, null),
      null
    );
    await clock.tickEpochFns(0, controller.signal);

    expect(dutiesService.getDutiesAtSlot(slot)).toEqual([{duty, selectionProof: null}]);
    expect(signSelectionProof).not.toHaveBeenCalled();
    expect(api.validator.prepareBeaconCommitteeSubnet).toHaveBeenCalledWith({
      subscriptions: expect.arrayContaining([expect.objectContaining({validatorIndex: index, isAggregator: false})]),
    });
  });

  it.each([1, 2])(
    "Should merge duties for a newly discovered validator with %i cached duties",
    async (existingCount) => {
      const slot = 1;
      const epoch = computeEpochAtSlot(slot);
      const duties: routes.validator.AttesterDuty[] = Array.from({length: existingCount + 1}, (_, validatorIndex) => ({
        slot,
        committeeIndex: 0,
        committeeLength: 120,
        committeesAtSlot: 1,
        validatorCommitteeIndex: validatorIndex,
        validatorIndex,
        pubkey: SecretKey.fromBytes(toBufferBE(BigInt(validatorIndex + 1), 32))
          .toPublicKey()
          .toBytes(),
      }));

      api.validator.getAttesterDuties.mockImplementation(async ({indices}) =>
        mockApiResponse({
          data: duties.filter((duty) => indices.includes(duty.validatorIndex)),
          meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false},
        })
      );
      api.validator.prepareBeaconCommitteeSubnet.mockResolvedValue(mockApiResponse({}));

      const existingIndices = duties.slice(0, existingCount).map((duty) => duty.validatorIndex);
      vi.spyOn(validatorStore, "getAllLocalIndices").mockReturnValue(existingIndices);
      const pollValidatorIndices = vi.spyOn(validatorStore, "pollValidatorIndices").mockResolvedValue([]);
      vi.spyOn(validatorStore, "hasVotingPubkey").mockReturnValue(true);
      vi.spyOn(validatorStore, "isDoppelgangerSafe").mockReturnValue(true);
      vi.spyOn(validatorStore, "signAttestationSelectionProof").mockResolvedValue(new Uint8Array(96));

      const clock = new ClockMock();
      const syncingStatusTracker = new SyncingStatusTracker(loggerVc, api, clock, null);
      const dutiesService = new AttestationDutiesService(
        config,
        loggerVc,
        api,
        clock,
        validatorStore,
        chainHeadTracker,
        syncingStatusTracker,
        null
      );

      await clock.tickEpochFns(epoch, controller.signal);
      expect(dutiesService.getDutiesAtSlot(slot).map(({duty}) => duty)).toEqual(duties.slice(0, existingCount));

      pollValidatorIndices.mockResolvedValueOnce([existingCount]);
      await clock.tickEpochFns(epoch, controller.signal);

      expect(api.validator.getAttesterDuties).toHaveBeenCalledWith({epoch, indices: [existingCount]});
      expect(validatorStore.isDoppelgangerSafe).toHaveBeenCalledWith(
        toHexString(duties[existingCount].pubkey),
        existingCount
      );
      expect(dutiesService.getDutiesAtSlot(slot).map(({duty}) => duty)).toEqual(duties);
    }
  );

  it("Should keep duties of other validators if a selection proof fails", async () => {
    const slot = 1;
    const epoch = computeEpochAtSlot(slot);
    const duties: routes.validator.AttesterDuty[] = Array.from({length: 2}, (_, validatorIndex) => ({
      slot,
      committeeIndex: 0,
      committeeLength: 120,
      committeesAtSlot: 1,
      validatorCommitteeIndex: validatorIndex,
      validatorIndex,
      pubkey: SecretKey.fromBytes(toBufferBE(BigInt(validatorIndex + 1), 32))
        .toPublicKey()
        .toBytes(),
    }));

    api.validator.getAttesterDuties.mockResolvedValue(
      mockApiResponse({data: duties, meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );
    api.validator.prepareBeaconCommitteeSubnet.mockResolvedValue(mockApiResponse({}));

    vi.spyOn(validatorStore, "getAllLocalIndices").mockReturnValue([0, 1]);
    vi.spyOn(validatorStore, "pollValidatorIndices").mockResolvedValue([]);
    vi.spyOn(validatorStore, "hasVotingPubkey").mockReturnValue(true);
    vi.spyOn(validatorStore, "isDoppelgangerSafe").mockReturnValue(true);
    const signSelectionProof = vi
      .spyOn(validatorStore, "signAttestationSelectionProof")
      .mockImplementation(async (pubkey) => {
        if (pubkey === duties[0].pubkey) throw Error("Remote signer error");
        return new Uint8Array(96);
      });

    const clock = new ClockMock();
    const syncingStatusTracker = new SyncingStatusTracker(loggerVc, api, clock, null);
    const dutiesService = new AttestationDutiesService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeadTracker,
      syncingStatusTracker,
      null
    );

    await clock.tickEpochFns(epoch, controller.signal);
    expect(dutiesService.getDutiesAtSlot(slot).map(({duty}) => duty)).toEqual([duties[1]]);

    // Retried on the next poll
    signSelectionProof.mockResolvedValue(new Uint8Array(96));
    await clock.tickEpochFns(epoch, controller.signal);
    expect(dutiesService.getDutiesAtSlot(slot).map(({duty}) => duty)).toEqual([duties[1], duties[0]]);
  });

  it("Should remove signer from attestation duties", async () => {
    // Reply with some duties
    const slot = 1;
    const duty: routes.validator.AttesterDuty = {
      slot: slot,
      committeeIndex: 1,
      committeeLength: 120,
      committeesAtSlot: 120,
      validatorCommitteeIndex: 1,
      validatorIndex: index,
      pubkey: pubkeys[0],
    };
    api.validator.getAttesterDuties.mockResolvedValue(
      mockApiResponse({data: [duty], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    // Accept all subscriptions
    api.validator.prepareBeaconCommitteeSubnet.mockResolvedValue(mockApiResponse({}));

    // Clock will call runDutiesTasks() immediately
    const clock = new ClockMock();
    const syncingStatusTracker = new SyncingStatusTracker(loggerVc, api, clock, null);
    const dutiesService = new AttestationDutiesService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeadTracker,
      syncingStatusTracker,
      null
    );

    // Trigger clock onSlot for slot 0
    await clock.tickEpochFns(0, controller.signal);

    // first confirm duties for this and next epoch should be persisted
    expect(Object.fromEntries(dutiesService["dutiesByIndexByEpoch"].get(0)?.dutiesByIndex || new Map())).toEqual({
      4: {duty: duty, selectionProof: null},
    });
    expect(Object.fromEntries(dutiesService["dutiesByIndexByEpoch"].get(1)?.dutiesByIndex || new Map())).toEqual({
      4: {duty: duty, selectionProof: null},
    });
    // then remove
    dutiesService.removeDutiesForKey(toHexString(pubkeys[0]));
    expect(Object.fromEntries(dutiesService["dutiesByIndexByEpoch"])).toEqual({});
  });

  it("Should fetch duties when node is resynced", async () => {
    // Node is syncing
    api.node.getSyncingStatus.mockResolvedValue(
      mockApiResponse({data: {headSlot: 0, syncDistance: 1, isSyncing: true, isOptimistic: false, elOffline: false}})
    );
    api.validator.getAttesterDuties.mockRejectedValue(Error("Node is syncing"));
    api.validator.prepareBeaconCommitteeSubnet.mockRejectedValue(Error("Node is syncing"));

    // Clock will call runDutiesTasks() immediately
    const clock = new ClockMock();
    const syncingStatusTracker = new SyncingStatusTracker(loggerVc, api, clock, null);
    const dutiesService = new AttestationDutiesService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeadTracker,
      syncingStatusTracker,
      null
    );

    // Trigger clock for slot and epoch
    await clock.tickEpochFns(0, controller.signal);
    await clock.tickSlotFns(1, controller.signal);

    const dutySlot = 3;
    const epoch = computeEpochAtSlot(dutySlot);

    // Duties for slot should be empty as node is still syncing
    expect(dutiesService.getDutiesAtSlot(dutySlot)).toEqual([]);

    // Node is synced now
    api.node.getSyncingStatus.mockResolvedValue(
      mockApiResponse({data: {headSlot: 1, syncDistance: 0, isSyncing: false, isOptimistic: false, elOffline: false}})
    );

    // Reply with some duties on next call
    const duty: routes.validator.AttesterDuty = {
      slot: dutySlot,
      committeeIndex: 1,
      committeeLength: 120,
      committeesAtSlot: 120,
      validatorCommitteeIndex: 1,
      validatorIndex: index,
      pubkey: pubkeys[0],
    };
    api.validator.getAttesterDuties.mockResolvedValue(
      mockApiResponse({data: [duty], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    // Accept all subscriptions
    api.validator.prepareBeaconCommitteeSubnet.mockResolvedValue(mockApiResponse({}));

    // Only tick clock for slot to not trigger regular polling
    await clock.tickSlotFns(2, controller.signal);

    // Validator index should be persisted
    expect(validatorStore.getAllLocalIndices()).toEqual([index]);
    expect(validatorStore.getPubkeyOfIndex(index)).toBe(toHexString(pubkeys[0]));

    // Duties for this and next epoch should be persisted
    expect(Object.fromEntries(dutiesService["dutiesByIndexByEpoch"].get(epoch)?.dutiesByIndex || new Map())).toEqual({
      // Since the ZERO_HASH won't pass the isAggregator test, selectionProof is null
      [index]: {duty, selectionProof: null},
    });
    expect(
      Object.fromEntries(dutiesService["dutiesByIndexByEpoch"].get(epoch + 1)?.dutiesByIndex || new Map())
    ).toEqual({
      // Since the ZERO_HASH won't pass the isAggregator test, selectionProof is null
      [index]: {duty, selectionProof: null},
    });

    expect(dutiesService.getDutiesAtSlot(dutySlot)).toEqual([{duty, selectionProof: null}]);

    expect(api.validator.prepareBeaconCommitteeSubnet).toHaveBeenCalledOnce();
  });

  it("Should fetch duties with distributed aggregation selection", async () => {
    // Reply with some duties
    const slot = 1;
    const epoch = computeEpochAtSlot(slot);
    const duty: routes.validator.AttesterDuty = {
      slot: slot,
      committeeIndex: 1,
      committeeLength: 120,
      committeesAtSlot: 120,
      validatorCommitteeIndex: 1,
      validatorIndex: index,
      pubkey: pubkeys[0],
    };
    api.validator.getAttesterDuties.mockResolvedValue(
      mockApiResponse({data: [duty], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );

    // Accept all subscriptions
    api.validator.prepareBeaconCommitteeSubnet.mockResolvedValue(mockApiResponse({}));

    // Mock distributed validator middleware client selections endpoint
    // and return a selection proof that passes `is_aggregator` test
    const aggregatorSelectionProof = Buffer.alloc(1, 0x10);
    api.validator.submitBeaconCommitteeSelections.mockResolvedValue(
      mockApiResponse({data: [{validatorIndex: index, slot, selectionProof: aggregatorSelectionProof}]})
    );

    // Clock will call runDutiesTasks() immediately
    const clock = new ClockMock();
    const syncingStatusTracker = new SyncingStatusTracker(loggerVc, api, clock, null);
    const dutiesService = new AttestationDutiesService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeadTracker,
      syncingStatusTracker,
      null,
      {distributedAggregationSelection: true}
    );

    // Trigger clock onSlot for slot 0
    await clock.tickEpochFns(0, controller.signal);

    // Validator index should be persisted
    expect(validatorStore.getAllLocalIndices()).toEqual([index]);
    expect(validatorStore.getPubkeyOfIndex(index)).toBe(toHexString(pubkeys[0]));

    // Must submit partial beacon committee selection proofs for current and next epoch
    expect(api.validator.submitBeaconCommitteeSelections).toHaveBeenCalledTimes(2);
    expect(api.validator.submitBeaconCommitteeSelections).toHaveBeenCalledWith({
      selections: [
        expect.objectContaining({
          validatorIndex: index,
          slot,
        }),
      ],
    });

    // Duties for current epoch should be persisted with selection proof set for aggregator
    const dutiesAtEpoch = dutiesService["dutiesByIndexByEpoch"].get(epoch);
    expect(dutiesAtEpoch).toBeDefined();
    const dutyAndProof = dutiesAtEpoch?.dutiesByIndex.get(index);
    expect(dutyAndProof).toBeDefined();
    expect(dutyAndProof?.duty).toEqual(duty);
    // Selection proof should be set since the mocked proof passes `is_aggregator`
    expect(dutyAndProof?.selectionProof).toEqual(aggregatorSelectionProof);

    // Must subscribe validator as aggregator on beacon committee subnet
    expect(api.validator.prepareBeaconCommitteeSubnet).toHaveBeenCalledOnce();
    expect(api.validator.prepareBeaconCommitteeSubnet).toHaveBeenCalledWith({
      subscriptions: expect.arrayContaining([
        expect.objectContaining({
          validatorIndex: index,
          slot,
          isAggregator: true,
        }),
      ]),
    });
  });

  describe("Reorg handling", () => {
    const oldDependentRoot = toRootHex(Buffer.alloc(32, 1));
    const newDependentRoot = toRootHex(Buffer.alloc(32, 2));
    const headBlockRoot = toRootHex(Buffer.alloc(32, 3));

    let clock: ClockMock;
    let dutiesService: AttestationDutiesService;
    let onNewHeadCallback: (headEvent: HeadEventData) => Promise<void>;

    beforeEach(() => {
      api.validator.prepareBeaconCommitteeSubnet.mockResolvedValue(mockApiResponse({}));

      clock = new ClockMock();
      const syncingStatusTracker = new SyncingStatusTracker(loggerVc, api, clock, null);

      vi.spyOn(chainHeadTracker, "runOnNewHead");
      chainHeadTracker.runOnNewHead.mockImplementation((callback) => {
        onNewHeadCallback = callback;
      });

      dutiesService = new AttestationDutiesService(
        config,
        loggerVc,
        api,
        clock,
        validatorStore,
        chainHeadTracker,
        syncingStatusTracker,
        null
      );
    });

    it("Should resubscribe to beacon subnets when current epoch dependent root changes", async () => {
      const slot = 5;
      const currentEpoch = computeEpochAtSlot(slot);

      const duty: routes.validator.AttesterDuty = {
        slot,
        committeeIndex: 1,
        committeeLength: 120,
        committeesAtSlot: 120,
        validatorCommitteeIndex: 1,
        validatorIndex: index,
        pubkey: pubkeys[0],
      };

      api.validator.getAttesterDuties.mockResolvedValue(
        mockApiResponse({
          data: [duty],
          meta: {dependentRoot: oldDependentRoot, executionOptimistic: false},
        })
      );

      await clock.tickEpochFns(currentEpoch, controller.signal);

      expect(dutiesService["dutiesByIndexByEpoch"].get(currentEpoch)?.dutiesByIndex.get(index)?.duty).toEqual(duty);
      expect(api.validator.prepareBeaconCommitteeSubnet).toHaveBeenCalledTimes(1);

      const reorgedDuty: routes.validator.AttesterDuty = {...duty, slot: slot + 1, committeeIndex: 3};
      api.validator.getAttesterDuties.mockResolvedValue(
        mockApiResponse({
          data: [reorgedDuty],
          meta: {dependentRoot: newDependentRoot, executionOptimistic: false},
        })
      );

      await onNewHeadCallback({
        slot,
        head: headBlockRoot,
        previousDutyDependentRoot: newDependentRoot,
        currentDutyDependentRoot: oldDependentRoot,
      });

      expect(api.validator.prepareBeaconCommitteeSubnet).toHaveBeenCalledTimes(2);
      expect(api.validator.prepareBeaconCommitteeSubnet).toHaveBeenLastCalledWith({
        subscriptions: [
          {
            validatorIndex: reorgedDuty.validatorIndex,
            committeesAtSlot: reorgedDuty.committeesAtSlot,
            committeeIndex: reorgedDuty.committeeIndex,
            slot: reorgedDuty.slot,
            isAggregator: false,
          },
        ],
      });
      expect(dutiesService["dutiesByIndexByEpoch"].get(currentEpoch)?.dutiesByIndex.get(index)?.duty).toEqual(
        reorgedDuty
      );
    });

    it("Should redownload duties of the Izar upgrade epoch when the last block before it changes", async () => {
      const izarConfig = createChainForkConfig({...chainConfig, ...forksAtGenesis, IZAR_FORK_EPOCH: 1});
      const izarDutiesService = new AttestationDutiesService(
        izarConfig,
        loggerVc,
        api,
        clock,
        validatorStore,
        chainHeadTracker,
        new SyncingStatusTracker(loggerVc, api, clock, null),
        null
      );
      const slot = SLOTS_PER_EPOCH;
      const duty: routes.validator.AttesterDuty = {
        slot,
        committeeIndex: 1,
        committeeLength: 120,
        committeesAtSlot: 120,
        validatorCommitteeIndex: 1,
        validatorIndex: index,
        pubkey: pubkeys[0],
      };
      api.validator.getAttesterDuties.mockResolvedValue(
        mockApiResponse({data: [duty], meta: {dependentRoot: oldDependentRoot, executionOptimistic: false}})
      );
      await clock.tickEpochFns(1, controller.signal);
      expect(izarDutiesService["dutiesByIndexByEpoch"].get(1)?.dutiesByIndex.get(index)?.duty).toEqual(duty);

      const reorgedDuty: routes.validator.AttesterDuty = {...duty, slot: slot + 1};
      api.validator.getAttesterDuties.mockResolvedValue(
        mockApiResponse({data: [reorgedDuty], meta: {dependentRoot: newDependentRoot, executionOptimistic: false}})
      );
      // The previous duty dependent root is unchanged, the last block before the upgrade is not
      await onNewHeadCallback({
        slot,
        head: headBlockRoot,
        previousDutyDependentRoot: oldDependentRoot,
        currentDutyDependentRoot: newDependentRoot,
      });
      expect(izarDutiesService["dutiesByIndexByEpoch"].get(1)?.dutiesByIndex.get(index)?.duty).toEqual(reorgedDuty);
    });

    it("Should redownload duties of the Izar upgrade epoch when a head before it changes the last block", async () => {
      const izarConfig = createChainForkConfig({...chainConfig, ...forksAtGenesis, IZAR_FORK_EPOCH: 1});
      const izarDutiesService = new AttestationDutiesService(
        izarConfig,
        loggerVc,
        api,
        clock,
        validatorStore,
        chainHeadTracker,
        new SyncingStatusTracker(loggerVc, api, clock, null),
        null
      );
      const lastSlotBeforeUpgrade = SLOTS_PER_EPOCH - 1;
      // The beacon node serves the duties its head decides, the head is the last block before the upgrade
      let bnHead = oldDependentRoot;
      const dutySlotByHead = new Map([
        [oldDependentRoot, SLOTS_PER_EPOCH],
        [newDependentRoot, SLOTS_PER_EPOCH + 1],
      ]);
      api.validator.getAttesterDuties.mockImplementation(async ({epoch}) =>
        mockApiResponse({
          data: [
            {
              slot: (dutySlotByHead.get(bnHead) ?? 0) + (epoch - 1) * SLOTS_PER_EPOCH,
              committeeIndex: 1,
              committeeLength: 120,
              committeesAtSlot: 120,
              validatorCommitteeIndex: 1,
              validatorIndex: index,
              pubkey: pubkeys[0],
            },
          ],
          meta: {dependentRoot: bnHead, executionOptimistic: false},
        })
      );
      const getUpgradeEpochDuty = (): routes.validator.AttesterDuty | undefined =>
        izarDutiesService["dutiesByIndexByEpoch"].get(1)?.dutiesByIndex.get(index)?.duty;
      const getUpgradeEpochPolls = (): number =>
        api.validator.getAttesterDuties.mock.calls.filter(([{epoch}]) => epoch === 1).length;

      await clock.tickEpochFns(1, controller.signal);
      expect(getUpgradeEpochDuty()?.slot).toBe(SLOTS_PER_EPOCH);
      const pollsAfterEpochTick = getUpgradeEpochPolls();

      // A late block in the last slot before the upgrade becomes head, its epoch is the one before the upgrade
      bnHead = newDependentRoot;
      await onNewHeadCallback({
        slot: lastSlotBeforeUpgrade,
        head: newDependentRoot,
        previousDutyDependentRoot: ZERO_HASH_HEX,
        currentDutyDependentRoot: ZERO_HASH_HEX,
      });
      expect(getUpgradeEpochDuty()?.slot).toBe(SLOTS_PER_EPOCH + 1);
      expect(getUpgradeEpochPolls()).toBe(pollsAfterEpochTick + 1);

      // The late block is reorged out again, the slots after the new head are empty
      bnHead = oldDependentRoot;
      await onNewHeadCallback({
        slot: lastSlotBeforeUpgrade - 2,
        head: oldDependentRoot,
        previousDutyDependentRoot: ZERO_HASH_HEX,
        currentDutyDependentRoot: ZERO_HASH_HEX,
      });
      expect(getUpgradeEpochDuty()?.slot).toBe(SLOTS_PER_EPOCH);
      expect(getUpgradeEpochPolls()).toBe(pollsAfterEpochTick + 2);

      // A head that names the block the duties were drawn from does not redownload them
      await onNewHeadCallback({
        slot: lastSlotBeforeUpgrade - 2,
        head: oldDependentRoot,
        previousDutyDependentRoot: ZERO_HASH_HEX,
        currentDutyDependentRoot: newDependentRoot,
      });
      expect(getUpgradeEpochPolls()).toBe(pollsAfterEpochTick + 2);
    });

    it("Should redownload duties of the Izar upgrade epoch when a head two epochs before it changes", async () => {
      const izarClock = new ClockMock();
      const izarDutiesService = new AttestationDutiesService(
        createChainForkConfig({...chainConfig, ...forksAtGenesis, IZAR_FORK_EPOCH: 2}),
        loggerVc,
        api,
        izarClock,
        validatorStore,
        chainHeadTracker,
        new SyncingStatusTracker(loggerVc, api, izarClock, null),
        null
      );
      let bnHead = oldDependentRoot;
      api.validator.getAttesterDuties.mockImplementation(async () =>
        mockApiResponse({data: [], meta: {dependentRoot: bnHead, executionOptimistic: false}})
      );

      await izarClock.tickEpochFns(2, controller.signal);
      expect(izarDutiesService["dutiesByIndexByEpoch"].get(2)?.dependentRoot).toBe(oldDependentRoot);

      // The rest of its epoch and the epoch before the upgrade are empty, a reorg replaces the last block before it
      bnHead = newDependentRoot;
      await onNewHeadCallback({
        slot: SLOTS_PER_EPOCH - 2,
        head: newDependentRoot,
        previousDutyDependentRoot: ZERO_HASH_HEX,
        currentDutyDependentRoot: ZERO_HASH_HEX,
      });
      expect(izarDutiesService["dutiesByIndexByEpoch"].get(2)?.dependentRoot).toBe(newDependentRoot);
    });

    it("Should redownload duties of the Izar upgrade epoch for the latest head when it changes during a download", async () => {
      const izarClock = new ClockMock();
      const izarDutiesService = new AttestationDutiesService(
        createChainForkConfig({...chainConfig, ...forksAtGenesis, IZAR_FORK_EPOCH: 1}),
        loggerVc,
        api,
        izarClock,
        validatorStore,
        chainHeadTracker,
        new SyncingStatusTracker(loggerVc, api, izarClock, null),
        null
      );
      // The beacon node serves the duties of the head it has when the request comes in
      let bnHead = oldDependentRoot;
      let fetchGate = Promise.resolve();
      let releaseFetch = (): void => {};
      const holdFetches = (): void => {
        fetchGate = new Promise((resolve) => {
          releaseFetch = resolve;
        });
      };
      api.validator.getAttesterDuties.mockImplementation(async ({epoch}) => {
        const dependentRoot = bnHead;
        if (epoch === 1) await fetchGate;
        return mockApiResponse({data: [], meta: {dependentRoot, executionOptimistic: false}});
      });
      const getUpgradeEpochPolls = (): number =>
        api.validator.getAttesterDuties.mock.calls.filter(([{epoch}]) => epoch === 1).length;
      const getUpgradeEpochDependentRoot = (): string | undefined =>
        izarDutiesService["dutiesByIndexByEpoch"].get(1)?.dependentRoot;
      const onHeadBeforeUpgrade = (head: string): Promise<void> =>
        onNewHeadCallback({
          slot: SLOTS_PER_EPOCH - 1,
          head,
          previousDutyDependentRoot: ZERO_HASH_HEX,
          currentDutyDependentRoot: ZERO_HASH_HEX,
        });

      // A late block before the upgrade becomes head while the download at the start of the upgrade epoch is in flight
      holdFetches();
      const epochTick = izarClock.tickEpochFns(1, controller.signal);
      await vi.waitFor(() => expect(getUpgradeEpochPolls()).toBe(1));
      bnHead = newDependentRoot;
      await onHeadBeforeUpgrade(newDependentRoot);
      releaseFetch();
      await epochTick;
      expect(getUpgradeEpochDependentRoot()).toBe(newDependentRoot);
      expect(getUpgradeEpochPolls()).toBe(2);

      // The head changes twice and goes back to the late block while the download for the first change is in flight
      holdFetches();
      const headEvents: Promise<void>[] = [];
      for (const head of [headBlockRoot, oldDependentRoot, newDependentRoot]) {
        bnHead = head;
        headEvents.push(onHeadBeforeUpgrade(head));
      }
      releaseFetch();
      await Promise.all(headEvents);
      expect(getUpgradeEpochDependentRoot()).toBe(newDependentRoot);
      expect(getUpgradeEpochPolls()).toBe(4);
    });

    it("Should redownload duties of the Izar upgrade epoch when the subscriptions of the epoch after it fail", async () => {
      const izarClock = new ClockMock();
      const izarDutiesService = new AttestationDutiesService(
        createChainForkConfig({...chainConfig, ...forksAtGenesis, IZAR_FORK_EPOCH: 1}),
        loggerVc,
        api,
        izarClock,
        validatorStore,
        chainHeadTracker,
        new SyncingStatusTracker(loggerVc, api, izarClock, null),
        null
      );
      let bnHead = oldDependentRoot;
      api.validator.getAttesterDuties.mockImplementation(async ({epoch}) =>
        mockApiResponse({
          data: [
            {
              slot: epoch * SLOTS_PER_EPOCH,
              committeeIndex: 1,
              committeeLength: 120,
              committeesAtSlot: 120,
              validatorCommitteeIndex: 1,
              validatorIndex: index,
              pubkey: pubkeys[0],
            },
          ],
          meta: {dependentRoot: bnHead, executionOptimistic: false},
        })
      );
      await izarClock.tickEpochFns(1, controller.signal);
      expect(izarDutiesService["dutiesByIndexByEpoch"].get(2)?.dependentRoot).toBe(oldDependentRoot);

      bnHead = newDependentRoot;
      api.validator.prepareBeaconCommitteeSubnet.mockRejectedValue(Error("Subscription failed"));
      await expect(
        onNewHeadCallback({
          slot: SLOTS_PER_EPOCH - 1,
          head: newDependentRoot,
          previousDutyDependentRoot: ZERO_HASH_HEX,
          currentDutyDependentRoot: ZERO_HASH_HEX,
        })
      ).rejects.toThrow("Subscription failed");
      expect(izarDutiesService["dutiesByIndexByEpoch"].get(1)?.dependentRoot).toBe(newDependentRoot);
    });

    it("Should resubscribe to beacon subnets when next epoch dependent root changes", async () => {
      const slot = 5;
      const currentEpoch = computeEpochAtSlot(slot);
      const nextEpoch = currentEpoch + 1;

      const currentEpochDuty: routes.validator.AttesterDuty = {
        slot,
        committeeIndex: 1,
        committeeLength: 120,
        committeesAtSlot: 120,
        validatorCommitteeIndex: 1,
        validatorIndex: index,
        pubkey: pubkeys[0],
      };

      const nextEpochDuty: routes.validator.AttesterDuty = {
        slot: slot + SLOTS_PER_EPOCH,
        committeeIndex: 2,
        committeeLength: 120,
        committeesAtSlot: 120,
        validatorCommitteeIndex: 1,
        validatorIndex: index,
        pubkey: pubkeys[0],
      };

      // First call for current epoch
      api.validator.getAttesterDuties.mockResolvedValueOnce(
        mockApiResponse({
          data: [currentEpochDuty],
          meta: {dependentRoot: oldDependentRoot, executionOptimistic: false},
        })
      );

      // Second call for next epoch
      api.validator.getAttesterDuties.mockResolvedValueOnce(
        mockApiResponse({
          data: [nextEpochDuty],
          meta: {dependentRoot: oldDependentRoot, executionOptimistic: false},
        })
      );

      await clock.tickEpochFns(currentEpoch, controller.signal);

      expect(dutiesService["dutiesByIndexByEpoch"].get(currentEpoch)?.dutiesByIndex.get(index)?.duty).toEqual(
        currentEpochDuty
      );
      expect(dutiesService["dutiesByIndexByEpoch"].get(nextEpoch)?.dutiesByIndex.get(index)?.duty).toEqual(
        nextEpochDuty
      );
      expect(api.validator.prepareBeaconCommitteeSubnet).toHaveBeenCalledTimes(1);

      const reorgedNextEpochDuty: routes.validator.AttesterDuty = {...nextEpochDuty, committeeIndex: 4};
      api.validator.getAttesterDuties.mockResolvedValue(
        mockApiResponse({
          data: [reorgedNextEpochDuty],
          meta: {dependentRoot: newDependentRoot, executionOptimistic: false},
        })
      );

      await onNewHeadCallback({
        slot,
        head: headBlockRoot,
        previousDutyDependentRoot: oldDependentRoot,
        currentDutyDependentRoot: newDependentRoot,
      });

      expect(api.validator.prepareBeaconCommitteeSubnet).toHaveBeenCalledTimes(2);
      expect(api.validator.prepareBeaconCommitteeSubnet).toHaveBeenLastCalledWith({
        subscriptions: [
          {
            validatorIndex: reorgedNextEpochDuty.validatorIndex,
            committeesAtSlot: reorgedNextEpochDuty.committeesAtSlot,
            committeeIndex: reorgedNextEpochDuty.committeeIndex,
            slot: reorgedNextEpochDuty.slot,
            isAggregator: false,
          },
        ],
      });
      expect(dutiesService["dutiesByIndexByEpoch"].get(nextEpoch)?.dutiesByIndex.get(index)?.duty).toEqual(
        reorgedNextEpochDuty
      );
    });

    it("Should not resubscribe to beacon subnets when dependent root is unchanged", async () => {
      const slot = 5;
      const currentEpoch = computeEpochAtSlot(slot);

      const duty: routes.validator.AttesterDuty = {
        slot,
        committeeIndex: 1,
        committeeLength: 120,
        committeesAtSlot: 120,
        validatorCommitteeIndex: 1,
        validatorIndex: index,
        pubkey: pubkeys[0],
      };

      api.validator.getAttesterDuties.mockResolvedValue(
        mockApiResponse({
          data: [duty],
          meta: {dependentRoot: oldDependentRoot, executionOptimistic: false},
        })
      );

      await clock.tickEpochFns(currentEpoch, controller.signal);

      expect(dutiesService["dutiesByIndexByEpoch"].get(currentEpoch)?.dutiesByIndex.get(index)?.duty).toEqual(duty);
      const initialCalls = api.validator.prepareBeaconCommitteeSubnet.mock.calls.length;

      await onNewHeadCallback({
        slot,
        head: headBlockRoot,
        previousDutyDependentRoot: oldDependentRoot,
        currentDutyDependentRoot: oldDependentRoot,
      });

      expect(api.validator.prepareBeaconCommitteeSubnet).toHaveBeenCalledTimes(initialCalls);
    });
  });
});
