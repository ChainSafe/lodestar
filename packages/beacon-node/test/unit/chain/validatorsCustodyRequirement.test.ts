import {describe, expect, it, vi} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {CheckpointWithHex} from "@lodestar/fork-choice";
import {computeStartSlotAtEpoch} from "@lodestar/state-transition";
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

  function getChain(currentSlot: number) {
    return {
      config,
      custodyConfig: {
        targetCustodyGroupCount: chainConfig.CUSTODY_REQUIREMENT,
        updateTargetCustodyGroupCount: vi.fn(),
      },
      beaconProposerCache: {getValidatorIndices: () => [0]},
      checkpointBalancesCache: {get: () => [32]},
      metrics: null,
      logger: getMockedLogger(),
      emitter: {emit: vi.fn()},
      clock: {currentSlot},
      db: {custodyUpdate: {set: vi.fn()}},
      custodyUpdateSlot: 0,
    };
  }

  function updateValidatorsCustodyRequirement(chain: ReturnType<typeof getChain>): Promise<void> {
    return BeaconChain.prototype["updateValidatorsCustodyRequirement"].call(chain as unknown as BeaconChain, cp);
  }

  it("advertises columns of the new custody groups from the next slot", async () => {
    const currentSlot = 100;
    const chain = getChain(currentSlot);

    await updateValidatorsCustodyRequirement(chain);

    expect(chain.custodyConfig.updateTargetCustodyGroupCount).toHaveBeenCalledWith(
      chainConfig.VALIDATOR_CUSTODY_REQUIREMENT
    );
    expect(chain.custodyUpdateSlot).toBe(currentSlot + 1);
    expect(chain.db.custodyUpdate.set).toHaveBeenCalledWith({
      custodyGroupCount: chainConfig.VALIDATOR_CUSTODY_REQUIREMENT,
      slot: currentSlot + 1,
    });
    expect(chain.emitter.emit).toHaveBeenCalledWith(ChainEvent.updateStatus);
  });

  it("keeps the custody group count if persisting the update fails", async () => {
    const currentSlot = 100;
    const chain = getChain(currentSlot);
    chain.db.custodyUpdate.set.mockRejectedValueOnce(new Error("write failed"));

    await expect(updateValidatorsCustodyRequirement(chain)).rejects.toThrow("write failed");
    expect(chain.custodyConfig.updateTargetCustodyGroupCount).not.toHaveBeenCalled();
    expect(chain.custodyUpdateSlot).toBe(0);

    await updateValidatorsCustodyRequirement(chain);
    expect(chain.db.custodyUpdate.set).toHaveBeenCalledTimes(2);
    expect(chain.custodyUpdateSlot).toBe(currentSlot + 1);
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
