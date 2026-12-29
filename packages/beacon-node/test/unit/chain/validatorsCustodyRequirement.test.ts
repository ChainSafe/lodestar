import {describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {getConfig} from "@lodestar/config/test-utils";
import {CheckpointWithHex} from "@lodestar/fork-choice";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ATTESTING_SET_EPOCHS, FAR_FUTURE_EPOCH, ForkName, MAX_EFFECTIVE_BALANCE} from "@lodestar/params";
import {computeStartSlotAtEpoch, createBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {fromHex} from "@lodestar/utils";
import {BeaconChain} from "../../../src/chain/chain.js";
import {ChainEvent} from "../../../src/chain/emitter.js";
import {getMockedLogger} from "../../mocks/loggerMock.js";

describe("BeaconChain validators custody requirement", () => {
  const rootHex = `0x${"aa".repeat(32)}`;
  const cp: CheckpointWithHex = {epoch: 2, root: fromHex(rootHex), rootHex};
  const config = createChainForkConfig({
    ...chainConfig,
    FULU_FORK_EPOCH: 0,
    MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS: 2,
  });

  it.each([
    // Within gossip clock disparity of the next slot, its block may already be cached with the previous columns
    ["after the slots that may already have block inputs", 101, 102],
    ["from genesis if validators attach before genesis", -5, 0],
  ])("advertises columns of the new custody groups %s", async (_, currentSlotWithGossipDisparity, expectedSlot) => {
    const chain = {
      config,
      custodyConfig: {
        targetCustodyGroupCount: chainConfig.CUSTODY_REQUIREMENT,
        sampledColumns: [],
        updateTargetCustodyGroupCount: vi.fn(),
      },
      executionEngine: {setCustodyColumns: vi.fn()},
      beaconProposerCache: {getValidatorIndices: () => [0]},
      checkpointBalancesCache: {get: () => ({balances: [32]})},
      metrics: null,
      logger: getMockedLogger(),
      emitter: {emit: vi.fn()},
      clock: {currentSlot: currentSlotWithGossipDisparity - 1, currentSlotWithGossipDisparity},
      db: {custodyUpdate: {set: vi.fn()}},
      custodyUpdateSlot: 0,
    };

    await BeaconChain.prototype["updateValidatorsCustodyRequirement"].call(chain as unknown as BeaconChain, cp);

    expect(chain.custodyConfig.updateTargetCustodyGroupCount).toHaveBeenCalledWith(
      chainConfig.VALIDATOR_CUSTODY_REQUIREMENT
    );
    expect(chain.custodyUpdateSlot).toBe(expectedSlot);
    expect(chain.db.custodyUpdate.set).toHaveBeenCalledWith({
      custodyGroupCount: chainConfig.VALIDATOR_CUSTODY_REQUIREMENT,
      slot: expectedSlot,
    });
    expect(chain.emitter.emit).toHaveBeenCalledWith(ChainEvent.updateStatus);
  });

  it("counts validators outside the core from Izar on", async () => {
    const izarConfig = getConfig(ForkName.izar, 0);
    const validatorCount = 2 * izarConfig.VALIDATOR_CUSTODY_REQUIREMENT;
    const validatorIndices = Array.from({length: validatorCount}, (_, i) => i);
    const state = ssz.izar.BeaconState.defaultValue();
    state.slot = computeStartSlotAtEpoch(cp.epoch);
    state.validators = validatorIndices.map(() => ({
      ...ssz.izar.Validator.defaultValue(),
      effectiveBalance: MAX_EFFECTIVE_BALANCE,
      exitEpoch: FAR_FUTURE_EPOCH,
      withdrawableEpoch: FAR_FUTURE_EPOCH,
    }));
    state.balances = validatorIndices.map(() => MAX_EFFECTIVE_BALANCE);
    state.previousEpochParticipation = validatorIndices.map(() => 0);
    state.currentEpochParticipation = validatorIndices.map(() => 0);
    state.inactivityScores = validatorIndices.map(() => 0);
    for (let epoch = cp.epoch - 1; epoch <= cp.epoch + 1; epoch++) {
      const core = validatorIndices.slice(0, 4);
      state.attestingSets[epoch % ATTESTING_SET_EPOCHS] = {epoch, core, orbit: [], orbitCandidateCount: 0};
    }
    pubkeyCache.ensureCapacity(validatorCount);
    const finalizedState = createBeaconStateView({
      nativeStateTransition: true,
      config: createBeaconConfig(izarConfig, state.genesisValidatorsRoot),
      stateBytes: ssz.izar.BeaconState.serialize(state),
    });
    const updateTargetCustodyGroupCount = vi.fn();
    const chain = {
      config: izarConfig,
      custodyConfig: {
        targetCustodyGroupCount: izarConfig.CUSTODY_REQUIREMENT,
        sampledColumns: [],
        updateTargetCustodyGroupCount,
      },
      executionEngine: {setCustodyColumns: vi.fn()},
      beaconProposerCache: {getValidatorIndices: () => validatorIndices},
      checkpointBalancesCache: {get: () => ({balances: finalizedState.getEffectiveBalanceIncrementsZeroInactive()})},
      getStateOrBytesByCheckpoint: async () => ({state: finalizedState}),
      metrics: null,
      logger: getMockedLogger(),
      emitter: {emit: vi.fn()},
      clock: {currentSlotWithGossipDisparity: state.slot},
      db: {custodyUpdate: {set: vi.fn()}},
    };

    await BeaconChain.prototype["updateValidatorsCustodyRequirement"].call(chain as unknown as BeaconChain, cp);

    expect(updateTargetCustodyGroupCount).toHaveBeenCalledWith(validatorCount);
  });

  it("advertises the earliest available block once the custody update slot leaves the retention period", () => {
    const currentEpoch = 10;
    const retentionStartSlot = computeStartSlotAtEpoch(
      currentEpoch - config.MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS
    );
    const chain = Object.create(BeaconChain.prototype) as BeaconChain;
    Object.assign(chain, {config, clock: {currentEpoch}, emitter: {emit: vi.fn()}});
    chain.earliestAvailableSlot = 0;

    Object.assign(chain, {custodyUpdateSlot: retentionStartSlot + 1});
    expect(chain.earliestCustodiedSlot).toBe(retentionStartSlot + 1);

    Object.assign(chain, {custodyUpdateSlot: retentionStartSlot});
    expect(chain.earliestCustodiedSlot).toBe(0);
  });
});
