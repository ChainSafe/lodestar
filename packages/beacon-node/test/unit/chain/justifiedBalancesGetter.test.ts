import {describe, expect, it, vi} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {CheckpointWithHex} from "@lodestar/fork-choice";
import {ForkName} from "@lodestar/params";
import {IBeaconStateView, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {fromHex} from "@lodestar/utils";
import {BeaconChain} from "../../../src/chain/chain.js";
import {getMockedLogger} from "../../mocks/loggerMock.js";

describe("BeaconChain justified balances of a checkpoint without a state", () => {
  const rootHex = `0x${"aa".repeat(32)}`;
  const checkpoint: CheckpointWithHex = {epoch: 5, root: fromHex(rootHex), rootHex};

  it.each([
    {name: "state of the previous epoch", izarForkEpoch: 0, stateEpoch: 4, coreEpoch: 5},
    {name: "state of the next epoch", izarForkEpoch: 0, stateEpoch: 6, coreEpoch: 5},
    {name: "state of the next epoch, checkpoint from before Izar", izarForkEpoch: 6, stateEpoch: 6, coreEpoch: 6},
    {name: "state of a later epoch", izarForkEpoch: 0, stateEpoch: 7, coreEpoch: 7},
  ])("$name: reads the core of epoch $coreEpoch", ({izarForkEpoch, stateEpoch, coreEpoch}) => {
    const balances = new Uint16Array([32]);
    const state = {
      epoch: stateEpoch,
      slot: computeStartSlotAtEpoch(stateEpoch) + 1,
      forkName: ForkName.izar,
      hashTreeRoot: () => new Uint8Array(32),
      getEffectiveBalanceIncrementsZeroInactive: () => balances,
      getAttestingSet: (epoch: number) => ({core: Uint32Array.of(epoch), orbit: new Uint32Array()}),
    } as unknown as IBeaconStateView;
    const chain = Object.create(BeaconChain.prototype) as BeaconChain;
    Object.assign(chain, {
      config: createChainForkConfig({...chainConfig, IZAR_FORK_EPOCH: izarForkEpoch}),
      metrics: null,
      logger: getMockedLogger(),
      checkpointBalancesCache: {get: vi.fn()},
      regen: {getCheckpointStateSync: () => null},
      forkChoice: {forwardIterateDescendantsDefaultStatus: () => []},
    });

    expect(chain["justifiedBalancesGetter"](checkpoint, state)).toEqual({balances, core: Uint32Array.of(coreEpoch)});
  });
});
