import {describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {CheckpointWithHex} from "@lodestar/fork-choice";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {FAR_FUTURE_EPOCH} from "@lodestar/params";
import {BeaconStateView, computeStartSlotAtEpoch, createCachedBeaconState} from "@lodestar/state-transition";
import {fromHex} from "@lodestar/utils";
import {BeaconChain} from "../../../src/chain/chain.js";
import {ChainEvent} from "../../../src/chain/emitter.js";
import {getMockedLogger} from "../../mocks/loggerMock.js";
import {generateState} from "../../utils/state.js";

describe("BeaconChain validators custody requirement", () => {
  const rootHex = `0x${"aa".repeat(32)}`;
  const cp: CheckpointWithHex = {epoch: 2, root: fromHex(rootHex), rootHex};
  const config = createChainForkConfig({
    ...chainConfig,
    FULU_FORK_EPOCH: 0,
    MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS: 2,
  });

  const state = generateState({slot: computeStartSlotAtEpoch(cp.epoch)}, config, true);
  state.validators.get(0).slashed = true;
  state.validators.get(1).activationEpoch = FAR_FUTURE_EPOCH;
  state.validators.get(2).exitEpoch = cp.epoch;
  state.commit();
  const finalizedState = new BeaconStateView(
    createCachedBeaconState(state, {config: createBeaconConfig(config, state.genesisValidatorsRoot), pubkeyCache})
  );

  function getChain(validatorIndices: number[], currentSlotWithGossipDisparity = 101) {
    return {
      config,
      custodyConfig: {
        targetCustodyGroupCount: chainConfig.CUSTODY_REQUIREMENT,
        sampledColumns: [],
        updateTargetCustodyGroupCount: vi.fn(),
      },
      executionEngine: {setCustodyColumns: vi.fn()},
      beaconProposerCache: {getValidatorIndices: () => validatorIndices},
      checkpointBalancesCache: {get: () => finalizedState.getEffectiveBalanceIncrementsZeroInactive()},
      getStateOrBytesByCheckpoint: async () => ({state: finalizedState}),
      metrics: null,
      logger: getMockedLogger(),
      emitter: {emit: vi.fn()},
      clock: {currentSlot: currentSlotWithGossipDisparity - 1, currentSlotWithGossipDisparity},
      db: {custodyUpdate: {set: vi.fn()}},
      custodyUpdateSlot: 0,
    };
  }

  it.each([
    // Within gossip clock disparity of the next slot, its block may already be cached with the previous columns
    ["after the slots that may already have block inputs", 101, 102],
    ["from genesis if validators attach before genesis", -5, 0],
  ])("advertises columns of the new custody groups %s", async (_, currentSlotWithGossipDisparity, expectedSlot) => {
    const chain = getChain([0], currentSlotWithGossipDisparity);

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

  it("counts the effective balance of attached validators that are slashed or not active", async () => {
    const validatorIndices = Array.from({length: chainConfig.VALIDATOR_CUSTODY_REQUIREMENT + 1}, (_, i) => i);
    const chain = getChain(validatorIndices);

    await BeaconChain.prototype["updateValidatorsCustodyRequirement"].call(chain as unknown as BeaconChain, cp);

    expect(chain.custodyConfig.updateTargetCustodyGroupCount).toHaveBeenCalledWith(validatorIndices.length);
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
