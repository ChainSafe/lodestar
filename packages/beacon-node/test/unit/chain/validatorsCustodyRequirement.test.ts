import {describe, expect, it, vi} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {CheckpointWithHex} from "@lodestar/fork-choice";
import {fromHex} from "@lodestar/utils";
import {BeaconChain} from "../../../src/chain/chain.js";
import {ChainEvent} from "../../../src/chain/emitter.js";
import {getMockedLogger} from "../../mocks/loggerMock.js";

describe("BeaconChain validators custody requirement", () => {
  const rootHex = `0x${"aa".repeat(32)}`;
  const cp: CheckpointWithHex = {epoch: 2, root: fromHex(rootHex), rootHex};

  it("advertises columns of the new custody groups from the next slot", async () => {
    const currentSlot = 100;
    const chain = {
      config: createChainForkConfig({...chainConfig, FULU_FORK_EPOCH: 0}),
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
      db: {custodyUpdateSlot: {set: vi.fn()}},
      custodyUpdateSlot: 0,
    };

    await BeaconChain.prototype["updateValidatorsCustodyRequirement"].call(chain as unknown as BeaconChain, cp);

    expect(chain.custodyConfig.updateTargetCustodyGroupCount).toHaveBeenCalledWith(
      chainConfig.VALIDATOR_CUSTODY_REQUIREMENT
    );
    expect(chain.custodyUpdateSlot).toBe(currentSlot + 1);
    expect(chain.db.custodyUpdateSlot.set).toHaveBeenCalledWith(currentSlot + 1);
    expect(chain.emitter.emit).toHaveBeenCalledWith(ChainEvent.updateStatus);
  });
});
