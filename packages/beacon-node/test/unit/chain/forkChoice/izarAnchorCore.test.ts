import {describe, expect, it} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {IForkChoiceStore, getJustifiedBalances} from "@lodestar/fork-choice";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {
  ATTESTING_SET_EPOCHS,
  FAR_FUTURE_EPOCH,
  ForkName,
  MAX_EFFECTIVE_BALANCE,
  SLOTS_PER_EPOCH,
} from "@lodestar/params";
import {createBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {ChainEventEmitter, initializeForkChoice} from "../../../../src/chain/index.js";

describe.each([
  {name: "proto-array", nativeForkChoice: false},
  {name: "native", nativeForkChoice: true},
])("$name fork choice core of an Izar anchor state", ({nativeForkChoice}) => {
  const config = getConfig(ForkName.izar, 0);
  const validatorCount = 16;
  const stateEpoch = 3;

  /** The core of each epoch the state holds is the validator with the index of that epoch */
  function getJustifiedCore(stateSlot: number, isFinalizedState: boolean): number[] | undefined {
    const state = ssz.izar.BeaconState.defaultValue();
    state.slot = stateSlot;
    state.latestBlockHeader.slot = stateSlot;
    state.blockRoots.fill(new Uint8Array(32).fill(0x0a));
    state.finalizedCheckpoint = {epoch: stateEpoch - 2, root: new Uint8Array(32).fill(0x0a)};
    state.currentJustifiedCheckpoint = {epoch: stateEpoch - 1, root: new Uint8Array(32).fill(0x0a)};
    state.validators = Array.from({length: validatorCount}, () => ({
      ...ssz.izar.Validator.defaultValue(),
      effectiveBalance: MAX_EFFECTIVE_BALANCE,
      exitEpoch: FAR_FUTURE_EPOCH,
      withdrawableEpoch: FAR_FUTURE_EPOCH,
    }));
    state.balances = Array.from({length: validatorCount}, () => MAX_EFFECTIVE_BALANCE);
    state.previousEpochParticipation = Array.from({length: validatorCount}, () => 0);
    state.currentEpochParticipation = Array.from({length: validatorCount}, () => 0);
    state.inactivityScores = Array.from({length: validatorCount}, () => 0);
    for (let epoch = stateEpoch - 1; epoch <= stateEpoch + 1; epoch++) {
      state.attestingSets[epoch % ATTESTING_SET_EPOCHS] = {epoch, core: [epoch], orbit: [], orbitCandidateCount: 0};
    }
    pubkeyCache.ensureCapacity(validatorCount);
    const forkChoice = initializeForkChoice(
      config,
      new ChainEventEmitter(),
      stateSlot,
      createBeaconStateView({
        nativeStateTransition: true,
        config: createBeaconConfig(config, state.genesisValidatorsRoot),
        stateBytes: ssz.izar.BeaconState.serialize(state),
      }),
      isFinalizedState,
      {nativeForkChoice},
      (_checkpoint, state) => getJustifiedBalances(state),
      () => null,
      null
    );
    const {core} = (forkChoice as unknown as {fcStore: IForkChoiceStore}).fcStore.justified;
    return core && Array.from(core);
  }

  it("reads the core of the justified checkpoint's epoch from an unfinalized state of the next epoch", () => {
    expect(getJustifiedCore(stateEpoch * SLOTS_PER_EPOCH + 2, false)).toEqual([stateEpoch - 1]);
  });

  it("reads the core of the next epoch from a finalized state between epoch starts", () => {
    expect(getJustifiedCore(stateEpoch * SLOTS_PER_EPOCH + 2, true)).toEqual([stateEpoch + 1]);
  });
});
