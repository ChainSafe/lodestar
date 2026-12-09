import {ChainForkConfig, validateCommitteeCountsAtGenesis} from "@lodestar/config";
import {IBeaconStateView, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {toHex} from "@lodestar/utils";
import {StateInitializationError, StateInitializationErrorCode} from "./errors.js";

export function assertAnchorStateForkMatchesConfig(config: ChainForkConfig, anchorState: IBeaconStateView): void {
  const expectedFork = config.getForkInfo(computeStartSlotAtEpoch(anchorState.fork.epoch));
  const expectedForkVersion = toHex(expectedFork.version);
  const stateFork = toHex(anchorState.fork.currentVersion);
  if (stateFork !== expectedForkVersion) {
    throw new StateInitializationError(
      {code: StateInitializationErrorCode.ANCHOR_STATE_FORK_MISMATCH},
      `State current fork version ${stateFork} not equal to current config ${expectedForkVersion}. Maybe caused by importing a state from a different network`
    );
  }
}

export function assertCommitteeCountsFitGenesis(config: ChainForkConfig, genesisState: IBeaconStateView): void {
  try {
    validateCommitteeCountsAtGenesis(config, genesisState.activeValidatorCount);
  } catch (e) {
    throw new StateInitializationError(
      {code: StateInitializationErrorCode.GENESIS_COMMITTEE_COUNTS_MISMATCH},
      (e as Error).message
    );
  }
}
