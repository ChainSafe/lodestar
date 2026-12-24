import {describe, expect, it} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {getJustifiedBalances} from "@lodestar/fork-choice";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {
  ATTESTING_SET_EPOCHS,
  FAR_FUTURE_EPOCH,
  ForkName,
  MAX_EFFECTIVE_BALANCE,
  PTC_SIZE,
  PTC_SIZE_IZAR,
  SLOTS_PER_EPOCH,
} from "@lodestar/params";
import {createBeaconStateView} from "@lodestar/state-transition";
import {Slot, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {ChainEventEmitter, initializeForkChoice} from "../../../../src/chain/index.js";

describe.each([
  {name: "proto-array", nativeForkChoice: false, isFinalizedState: true},
  {name: "proto-array", nativeForkChoice: false, isFinalizedState: false},
  {name: "native", nativeForkChoice: true, isFinalizedState: true},
])(
  "$name fork choice anchor PTC size around the Izar fork, finalized state $isFinalizedState",
  ({nativeForkChoice, isFinalizedState}) => {
    const config = getConfig(ForkName.izar, 1);
    const forkSlot = SLOTS_PER_EPOCH;
    const validatorCount = 16;

    /** The fork epoch's checkpoint state, with its latest block at `blockSlot` */
    function getAnchorPtcVotes(blockSlot: Slot): (boolean | null)[] | null {
      const state = ssz.izar.BeaconState.defaultValue();
      state.slot = forkSlot;
      state.latestBlockHeader.slot = blockSlot;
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
      state.attestingSets = Array.from({length: ATTESTING_SET_EPOCHS}, (_, epoch) => ({
        epoch,
        core: Array.from({length: validatorCount}, (_, i) => i),
        orbit: [],
        orbitCandidateCount: 0,
      }));
      pubkeyCache.ensureCapacity(validatorCount);
      const anchorState = createBeaconStateView({
        nativeStateTransition: true,
        config: createBeaconConfig(config, state.genesisValidatorsRoot),
        stateBytes: ssz.izar.BeaconState.serialize(state),
      });
      const forkChoice = initializeForkChoice(
        config,
        new ChainEventEmitter(),
        forkSlot,
        anchorState,
        isFinalizedState,
        {nativeForkChoice},
        (_checkpoint, state) => getJustifiedBalances(state),
        () => null,
        null
      );
      return forkChoice.getPayloadTimelinessVotes(toRootHex(anchorState.computeAnchorCheckpoint().checkpoint.root));
    }

    it("gives an Izar anchor block PTC_SIZE_IZAR votes", () => {
      expect(getAnchorPtcVotes(forkSlot)).toHaveLength(PTC_SIZE_IZAR);
    });

    it("gives the last pre-Izar anchor block PTC_SIZE votes", () => {
      expect(getAnchorPtcVotes(forkSlot - 1)).toHaveLength(PTC_SIZE);
    });
  }
);
