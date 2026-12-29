import {MetricValueWithName} from "prom-client";
import {afterEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName, SLOTS_PER_EPOCH, SLOTS_PER_HISTORICAL_ROOT} from "@lodestar/params";
import {BeaconStateView, createCachedBeaconState} from "@lodestar/state-transition";
import {Slot, ssz} from "@lodestar/types";
import {OpSource, RootHexCache, ValidatorMonitor, createValidatorMonitor} from "../../../src/chain/validatorMonitor.js";
import {RegistryMetricCreator} from "../../../src/metrics/index.js";
import {getMockedLogger} from "../../mocks/loggerMock.js";

describe("ValidatorMonitor", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  // Use phase0 config (no altair) to avoid needing full state with block roots
  const config = createChainForkConfig({
    ...defaultChainConfig,
    ALTAIR_FORK_EPOCH: Infinity,
    BELLATRIX_FORK_EPOCH: Infinity,
    CAPELLA_FORK_EPOCH: Infinity,
    DENEB_FORK_EPOCH: Infinity,
    ELECTRA_FORK_EPOCH: Infinity,
  });

  const genesisTime = Math.floor(Date.now() / 1000) - 3600; // 1 hour ago
  const logger = testLogger("validatorMonitor");

  // Helper to create a minimal mock head state for phase0
  function createMockHeadState(slot: number) {
    const state = ssz.fulu.BeaconState.defaultViewDU();
    state.slot = slot;
    const cachedState = createCachedBeaconState(state, {
      config: createBeaconConfig(defaultChainConfig, state.genesisValidatorsRoot),
      pubkeyCache,
    });
    expect(cachedState.epochCtx.proposersPrevEpoch).toBeNull();
    return new BeaconStateView(cachedState);
  }

  it.each([
    {epoch: 0, attestation: "no_aggregate_inclusion", proposal: "orphaned"},
    {epoch: 1, attestation: "late_submit_no_aggregate_inclusion", proposal: "orphaned_missed_late"},
    {epoch: 2, attestation: "no_aggregate_inclusion", proposal: "orphaned_missed"},
  ])("uses epoch $epoch's duration for lateness summaries", ({epoch, attestation, proposal}) => {
    const timingConfig = createChainForkConfig({ALTAIR_FORK_EPOCH: 1, BELLATRIX_FORK_EPOCH: 2});
    timingConfig.getSlotDurationMs = (fork) =>
      fork === ForkName.phase0 ? 12000 : fork === ForkName.altair ? 6000 : 24000;
    const logger = getMockedLogger();
    const monitor = createValidatorMonitor(null, timingConfig, genesisTime, logger, {});
    const slot = epoch * SLOTS_PER_EPOCH;
    const headState = createMockHeadState(slot + SLOTS_PER_EPOCH);
    vi.spyOn(headState, "forkName", "get").mockReturnValue(ForkName.fulu);
    vi.spyOn(headState, "previousProposers", "get").mockReturnValue([1]);
    vi.spyOn(headState, "getPreviousEpochParticipation").mockReturnValue(0);
    monitor.registerLocalValidator(1);

    const block = timingConfig.getForkTypes(slot).BeaconBlock.defaultValue();
    block.slot = slot;
    block.proposerIndex = 1;
    monitor.registerBeaconBlock(OpSource.api, 2, block);
    const indexedAttestation = ssz.phase0.IndexedAttestation.defaultValue();
    indexedAttestation.attestingIndices = [1];
    indexedAttestation.data.slot = slot;
    indexedAttestation.data.target.epoch = epoch;
    const seenTimestamp =
      genesisTime + slot * 12 + timingConfig.getAttestationDueMs(timingConfig.getForkName(slot)) / 1000 + 4;
    monitor.onPoolSubmitUnaggregatedAttestation(seenTimestamp, indexedAttestation, 0, 1);

    monitor.onceEveryEndOfEpoch(headState);
    expect(logger.debug).toHaveBeenCalledWith("Previous epoch attestation", {
      validator: 1,
      epoch,
      summary: attestation,
    });
    expect(logger.debug).toHaveBeenCalledWith("Previous epoch block proposal", {
      validator: 1,
      slot,
      epoch,
      summary: proposal,
    });
  });

  describe("registerLocalValidator", () => {
    it("should register new validators and track them", () => {
      const nativeValidatorMonitor = {
        registerLocalValidator: vi.fn(),
        unregisterLocalValidator: vi.fn(),
      };
      const monitor = createValidatorMonitor(null, config, genesisTime, logger, {}, nativeValidatorMonitor);

      monitor.registerLocalValidator(1);
      monitor.registerLocalValidator(2);
      monitor.registerLocalValidator(3);

      const indices = monitor.getMonitoredValidatorIndices();
      expect(indices).toHaveLength(3);
      expect(indices).toContain(1);
      expect(indices).toContain(2);
      expect(indices).toContain(3);
      expect(nativeValidatorMonitor.registerLocalValidator.mock.calls).toEqual([[1], [2], [3]]);
    });

    it("should not duplicate validators on re-registration", () => {
      const nativeValidatorMonitor = {
        registerLocalValidator: vi.fn(),
        unregisterLocalValidator: vi.fn(),
      };
      const monitor = createValidatorMonitor(null, config, genesisTime, logger, {}, nativeValidatorMonitor);

      monitor.registerLocalValidator(1);
      monitor.registerLocalValidator(1); // Register again

      const indices = monitor.getMonitoredValidatorIndices();
      expect(indices).toHaveLength(1);
      expect(indices).toContain(1);
      expect(nativeValidatorMonitor.registerLocalValidator).toHaveBeenCalledOnce();
    });
  });

  describe("metric ownership", () => {
    const stateDerivedMetricNames = [
      "validator_monitor_prev_epoch_on_chain_balance",
      "validator_monitor_prev_epoch_on_chain_source_attester_hit_total",
      "validator_monitor_prev_epoch_on_chain_source_attester_miss_total",
      "validator_monitor_prev_epoch_on_chain_head_attester_hit_total",
      "validator_monitor_prev_epoch_on_chain_head_attester_miss_total",
      "validator_monitor_prev_epoch_on_chain_target_attester_hit_total",
      "validator_monitor_prev_epoch_on_chain_target_attester_miss_total",
    ];
    const blockObservedMetricNames = [
      "validator_monitor_prev_epoch_on_chain_attester_hit_total",
      "validator_monitor_prev_epoch_on_chain_attester_miss_total",
      "validator_monitor_prev_epoch_on_chain_attester_correct_head_total",
      "validator_monitor_prev_epoch_on_chain_attester_incorrect_head_total",
      "validator_monitor_prev_epoch_on_chain_inclusion_distance",
    ];

    it("registers state-derived metrics in TypeScript mode", () => {
      const register = new RegistryMetricCreator();
      createValidatorMonitor(register, config, genesisTime, logger, {});
      const metricNames = new Set(register.getMetricsAsArray().map((metric) => metric.name));

      for (const name of [...stateDerivedMetricNames, ...blockObservedMetricNames]) {
        expect(metricNames.has(name), `${name} should be registered`).toBe(true);
      }
    });

    it("leaves state-derived metrics to the native monitor", () => {
      const register = new RegistryMetricCreator();
      createValidatorMonitor(
        register,
        config,
        genesisTime,
        logger,
        {},
        {
          registerLocalValidator: vi.fn(),
          unregisterLocalValidator: vi.fn(),
        }
      );
      const metricNames = new Set(register.getMetricsAsArray().map((metric) => metric.name));

      for (const name of stateDerivedMetricNames) {
        expect(metricNames.has(name), `${name} should not be registered`).toBe(false);
      }
      for (const name of blockObservedMetricNames) {
        expect(metricNames.has(name), `${name} should be registered`).toBe(true);
      }
    });
  });

  describe("RootHexCache", () => {
    const stateSlot = SLOTS_PER_HISTORICAL_ROOT + 64;
    function createRootCache() {
      const getBlockRootAtSlot = vi.fn((slot: Slot) => Uint8Array.from({length: 32}, () => slot % 256));
      const state = {slot: stateSlot, getBlockRootAtSlot} as unknown as BeaconStateView;
      return {rootCache: new RootHexCache(state), getBlockRootAtSlot};
    }

    it("returns the root for slots covered by the state and caches it", () => {
      const {rootCache, getBlockRootAtSlot} = createRootCache();
      const root = rootCache.getBlockRootAtSlot(stateSlot - 1);
      expect(root).toMatch(/^0x[0-9a-f]{64}$/);
      expect(rootCache.getBlockRootAtSlot(stateSlot - 1)).toBe(root);
      expect(getBlockRootAtSlot).toHaveBeenCalledTimes(1);
    });

    it("returns null for the state's own slot and later instead of throwing", () => {
      const {rootCache, getBlockRootAtSlot} = createRootCache();
      // attestation included in a block the head state does not know yet, or the slot after the last attestation
      expect(rootCache.getBlockRootAtSlot(stateSlot)).toBeNull();
      expect(rootCache.getBlockRootAtSlot(stateSlot + 1)).toBeNull();
      expect(getBlockRootAtSlot).not.toHaveBeenCalled();
    });

    it("returns null for slots older than SLOTS_PER_HISTORICAL_ROOT", () => {
      const {rootCache, getBlockRootAtSlot} = createRootCache();
      expect(rootCache.getBlockRootAtSlot(stateSlot - SLOTS_PER_HISTORICAL_ROOT)).not.toBeNull();
      expect(rootCache.getBlockRootAtSlot(stateSlot - SLOTS_PER_HISTORICAL_ROOT - 1)).toBeNull();
      expect(getBlockRootAtSlot).toHaveBeenCalledTimes(1);
    });
  });

  describe("onceEveryEndOfEpoch pruning", () => {
    it("should prune validators not seen within retain period", () => {
      vi.useFakeTimers();
      const nativeValidatorMonitor = {
        registerLocalValidator: vi.fn(),
        unregisterLocalValidator: vi.fn(),
      };
      const monitor = createValidatorMonitor(null, config, genesisTime, logger, {}, nativeValidatorMonitor);

      // Register a validator
      monitor.registerLocalValidator(1);
      expect(monitor.getMonitoredValidatorIndices()).toContain(1);

      // Create a mock head state
      const slot = SLOTS_PER_EPOCH * 2; // End of epoch 1
      const headState = createMockHeadState(slot);

      // Move the clock beyond the retain period
      const retainMs = SLOTS_PER_EPOCH * config.SLOT_DURATION_MS * 2;
      vi.setSystemTime(Date.now() + retainMs + 1000);

      // Call onceEveryEndOfEpoch - this should prune the validator
      monitor.onceEveryEndOfEpoch(headState);

      // Validator should be pruned
      expect(monitor.getMonitoredValidatorIndices()).not.toContain(1);
      expect(nativeValidatorMonitor.unregisterLocalValidator).toHaveBeenCalledWith(1);
    });

    it("should not prune validators within retain period", () => {
      const monitor = createValidatorMonitor(null, config, genesisTime, logger, {});

      // Register a validator
      monitor.registerLocalValidator(1);
      expect(monitor.getMonitoredValidatorIndices()).toContain(1);

      // Create a mock head state
      const slot = SLOTS_PER_EPOCH * 2;
      const headState = createMockHeadState(slot);

      // Call onceEveryEndOfEpoch without mocking time (validator was just registered)
      monitor.onceEveryEndOfEpoch(headState);

      // Validator should still be there
      expect(monitor.getMonitoredValidatorIndices()).toContain(1);
    });

    it("should not prune re-registered validators even after initial retain period", () => {
      const monitor = createValidatorMonitor(null, config, genesisTime, logger, {});
      const retainMs = SLOTS_PER_EPOCH * config.SLOT_DURATION_MS * 2;
      vi.useFakeTimers();
      const baseTime = Date.now();

      // Register a validator at initial time
      monitor.registerLocalValidator(1);
      expect(monitor.getMonitoredValidatorIndices()).toContain(1);

      // Advance time past the retain period, but re-register the validator before pruning
      vi.setSystemTime(baseTime + retainMs + 1000);
      monitor.registerLocalValidator(1); // Re-register updates lastRegisteredTimeMs

      // Create a mock head state
      const slot = SLOTS_PER_EPOCH * 2;
      const headState = createMockHeadState(slot);

      // Call onceEveryEndOfEpoch - validator should NOT be pruned due to re-registration
      monitor.onceEveryEndOfEpoch(headState);

      // Validator should still be there because re-registration updated the timestamp
      expect(monitor.getMonitoredValidatorIndices()).toContain(1);
    });
  });
  describe("onceEveryEndOfEpoch on-chain attestation metrics", () => {
    // Hook runs on the last slot of epoch 2, so it summarizes epoch 1
    const headSlot = SLOTS_PER_EPOCH * 2;
    const prevEpochSlot = SLOTS_PER_EPOCH + 8;
    const izarConfig = createChainForkConfig({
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
    });

    function createMonitorWithMetrics(): {register: RegistryMetricCreator; monitor: ValidatorMonitor} {
      const register = new RegistryMetricCreator();
      const monitor = createValidatorMonitor(register, config, genesisTime, logger, {});
      return {register, monitor};
    }

    async function metricValue(
      register: RegistryMetricCreator,
      name: string,
      suffix?: "count" | "sum"
    ): Promise<number> {
      const metric = register.getSingleMetric(name);
      if (!metric) throw Error(`metric ${name} not registered`);
      const {values} = await metric.get();
      const value = suffix
        ? (values as MetricValueWithName<string>[]).find((v) => v.metricName === `${name}_${suffix}`)
        : values[0];
      return value?.value ?? 0;
    }

    function includeAttestation(monitor: ValidatorMonitor, validatorIndex: number, correctHead: boolean): void {
      const attestation = ssz.phase0.IndexedAttestation.defaultValue();
      attestation.attestingIndices = [validatorIndex];
      attestation.data.slot = prevEpochSlot;
      attestation.data.target.epoch = 1;
      // parentSlot === data.slot gives inclusion distance 1
      monitor.registerAttestationInBlock(attestation, prevEpochSlot, correctHead, false, "0x00", prevEpochSlot + 1);
    }

    it("records hit, correct head and inclusion distance for an included attestation", async () => {
      const {register, monitor} = createMonitorWithMetrics();
      monitor.registerLocalValidator(1);
      includeAttestation(monitor, 1, true);

      monitor.onceEveryEndOfEpoch(createMockHeadState(headSlot));

      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_hit_total")).toBe(1);
      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_miss_total")).toBe(0);
      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_correct_head_total")).toBe(1);
      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_incorrect_head_total")).toBe(
        0
      );
      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_inclusion_distance", "count")).toBe(1);
      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_inclusion_distance", "sum")).toBe(1);
    });

    it("records incorrect head for an included attestation with wrong head vote", async () => {
      const {register, monitor} = createMonitorWithMetrics();
      monitor.registerLocalValidator(1);
      includeAttestation(monitor, 1, false);

      monitor.onceEveryEndOfEpoch(createMockHeadState(headSlot));

      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_correct_head_total")).toBe(0);
      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_incorrect_head_total")).toBe(
        1
      );
    });

    it("records a miss and no head vote for a validator with no included attestation", async () => {
      const {register, monitor} = createMonitorWithMetrics();
      monitor.registerLocalValidator(2);

      monitor.onceEveryEndOfEpoch(createMockHeadState(headSlot));

      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_hit_total")).toBe(0);
      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_miss_total")).toBe(1);
      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_correct_head_total")).toBe(0);
      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_incorrect_head_total")).toBe(
        0
      );
      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_inclusion_distance", "count")).toBe(0);
    });

    it("counts only the previous epoch's attesting set from Izar", async () => {
      const register = new RegistryMetricCreator();
      const logger = getMockedLogger();
      const monitor = createValidatorMonitor(register, izarConfig, genesisTime, logger, {});
      const attestedCore = 1;
      const missedOrbit = 2;
      const outsideSet = 3;
      monitor.registerLocalValidator(attestedCore);
      monitor.registerLocalValidator(missedOrbit);
      monitor.registerLocalValidator(outsideSet);
      includeAttestation(monitor, attestedCore, true);

      const headState = createMockHeadState(headSlot);
      vi.spyOn(headState, "forkName", "get").mockReturnValue(ForkName.izar);
      vi.spyOn(headState, "getAttestingSet").mockReturnValue({
        core: Uint32Array.of(attestedCore),
        orbit: Uint32Array.of(missedOrbit),
      });
      vi.spyOn(headState, "getPreviousEpochParticipation").mockReturnValue(0);
      monitor.onceEveryEndOfEpoch(headState);

      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_hit_total")).toBe(1);
      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_miss_total")).toBe(1);
      expect(logger.debug).toHaveBeenCalledWith(
        "Failed attestation in previous epoch",
        expect.objectContaining({validator: missedOrbit})
      );
      expect(logger.debug).not.toHaveBeenCalledWith(
        "Failed attestation in previous epoch",
        expect.objectContaining({validator: outsideSet})
      );
    });

    it.each([
      {hasBlock: true, summary: "canonical"},
      {hasBlock: false, summary: "not_submitted"},
    ])(
      "only summarizes the proposal of an Izar proposer without an attestation duty: $summary",
      async ({hasBlock, summary}) => {
        const register = new RegistryMetricCreator();
        const logger = getMockedLogger();
        const monitor = createValidatorMonitor(register, izarConfig, genesisTime, logger, {});
        const attester = 1;
        const proposer = 2;
        const setSlot = (slot: Slot): void => {
          vi.setSystemTime(genesisTime * 1000 + slot * izarConfig.SLOT_DURATION_MS);
        };

        // Proposer preferences are submitted in the epoch before the proposal
        vi.useFakeTimers();
        setSlot(0);
        monitor.registerLocalValidator(proposer, 1);
        setSlot(SLOTS_PER_EPOCH);
        monitor.registerLocalValidator(attester);
        includeAttestation(monitor, attester, true);

        const block = ssz.izar.BeaconBlock.defaultValue();
        block.slot = prevEpochSlot;
        block.proposerIndex = proposer;
        if (hasBlock) {
          monitor.registerBeaconBlock(OpSource.api, 0, block);
          monitor.registerImportedBlock(block, {proposerBalanceDelta: 0});
        }

        const lastSlot = SLOTS_PER_EPOCH * 3 - 1;
        const headState = createMockHeadState(lastSlot);
        vi.spyOn(headState, "forkName", "get").mockReturnValue(ForkName.izar);
        vi.spyOn(headState, "getAttestingSet").mockReturnValue({
          core: Uint32Array.of(attester),
          orbit: new Uint32Array(),
        });
        vi.spyOn(headState, "getPreviousEpochParticipation").mockReturnValue(0);
        vi.spyOn(headState, "previousProposers", "get").mockReturnValue(
          Array.from({length: SLOTS_PER_EPOCH}, (_, i) => (SLOTS_PER_EPOCH + i === prevEpochSlot ? proposer : 0))
        );
        vi.spyOn(headState, "getBlockRootAtSlot").mockReturnValue(ssz.izar.BeaconBlock.hashTreeRoot(block));
        setSlot(lastSlot + 0.5);
        monitor.onceEveryEndOfEpoch(headState);
        monitor.scrapeMetrics(lastSlot);

        expect(logger.debug).toHaveBeenCalledWith("Previous epoch block proposal", {
          validator: proposer,
          slot: prevEpochSlot,
          epoch: 1,
          summary,
        });
        expect(logger.debug).not.toHaveBeenCalledWith(
          "Failed attestation in previous epoch",
          expect.objectContaining({validator: proposer})
        );
        expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_miss_total")).toBe(0);
        // Only the attester is observed
        for (const name of [
          "validator_monitor_prev_epoch_attestations",
          "validator_monitor_prev_epoch_attestation_aggregate_inclusions",
          "validator_monitor_prev_epoch_attestation_block_inclusions",
          "validator_monitor_prev_epoch_aggregates",
        ]) {
          expect(await metricValue(register, name, "count"), name).toBe(1);
        }

        // Both are pruned an epoch later
        setSlot(lastSlot + SLOTS_PER_EPOCH + 0.5);
        monitor.onceEveryEndOfEpoch(headState);
        expect(monitor.getMonitoredValidatorIndices()).toEqual([]);
      }
    );

    it("does not count the same epoch twice", async () => {
      const {register, monitor} = createMonitorWithMetrics();
      monitor.registerLocalValidator(1);
      includeAttestation(monitor, 1, true);

      monitor.onceEveryEndOfEpoch(createMockHeadState(headSlot));
      monitor.onceEveryEndOfEpoch(createMockHeadState(headSlot));

      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_hit_total")).toBe(1);
      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_correct_head_total")).toBe(1);
      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_inclusion_distance", "count")).toBe(1);
    });

    it("registerValidatorStatuses does not record on-chain attestation metrics", async () => {
      const {register, monitor} = createMonitorWithMetrics();
      monitor.registerLocalValidator(1);
      includeAttestation(monitor, 1, true);

      // Epoch transition 2 -> 3 summarizes epoch 1, the same epoch onceEveryEndOfEpoch handles
      monitor.registerValidatorStatuses(2, [], [], [], []);

      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_hit_total")).toBe(0);
      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_miss_total")).toBe(0);
      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_attester_correct_head_total")).toBe(0);
      expect(await metricValue(register, "validator_monitor_prev_epoch_on_chain_inclusion_distance", "count")).toBe(0);
    });
  });
});
