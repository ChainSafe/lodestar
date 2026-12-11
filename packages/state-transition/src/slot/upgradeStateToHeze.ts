import {MAX_EFFECTIVE_BALANCE_ELECTRA} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {getCachedBeaconState} from "../cache/stateCache.js";
import {CachedBeaconStateGloas, CachedBeaconStateHeze} from "../types.js";
import {hasCompoundingWithdrawalCredential, withSweepThreshold} from "../util/electra.js";

/**
 * Upgrade a state from Gloas to Heze.
 * Spec: heze/fork.md `upgrade_to_heze`.
 */
export function upgradeStateToHeze(stateGloas: CachedBeaconStateGloas): CachedBeaconStateHeze {
  const {config} = stateGloas;

  ssz.gloas.BeaconState.commitViewDU(stateGloas);
  const stateHezeCloned = stateGloas;

  const stateHezeView = ssz.heze.BeaconState.defaultViewDU();

  stateHezeView.genesisTime = stateHezeCloned.genesisTime;
  stateHezeView.genesisValidatorsRoot = stateHezeCloned.genesisValidatorsRoot;
  stateHezeView.slot = stateHezeCloned.slot;
  stateHezeView.fork = ssz.phase0.Fork.toViewDU({
    previousVersion: stateGloas.fork.currentVersion,
    currentVersion: config.HEZE_FORK_VERSION,
    epoch: stateGloas.epochCtx.epoch,
  });
  stateHezeView.latestBlockHeader = stateHezeCloned.latestBlockHeader;
  stateHezeView.blockRoots = stateHezeCloned.blockRoots;
  stateHezeView.stateRoots = stateHezeCloned.stateRoots;
  stateHezeView.historicalRoots = stateHezeCloned.historicalRoots;
  stateHezeView.validators = stateHezeCloned.validators;
  stateHezeView.balances = stateHezeCloned.balances;
  stateHezeView.randaoMixes = stateHezeCloned.randaoMixes;
  stateHezeView.slashings = stateHezeCloned.slashings;
  stateHezeView.previousEpochParticipation = stateHezeCloned.previousEpochParticipation;
  stateHezeView.currentEpochParticipation = stateHezeCloned.currentEpochParticipation;
  stateHezeView.justificationBits = stateHezeCloned.justificationBits;
  stateHezeView.previousJustifiedCheckpoint = stateHezeCloned.previousJustifiedCheckpoint;
  stateHezeView.currentJustifiedCheckpoint = stateHezeCloned.currentJustifiedCheckpoint;
  stateHezeView.finalizedCheckpoint = stateHezeCloned.finalizedCheckpoint;
  stateHezeView.inactivityScores = stateHezeCloned.inactivityScores;
  stateHezeView.currentSyncCommittee = stateHezeCloned.currentSyncCommittee;
  stateHezeView.nextSyncCommittee = stateHezeCloned.nextSyncCommittee;
  stateHezeView.latestBlockHash = stateHezeCloned.latestBlockHash;
  stateHezeView.nextWithdrawalIndex = stateHezeCloned.nextWithdrawalIndex;
  stateHezeView.nextWithdrawalValidatorIndex = stateHezeCloned.nextWithdrawalValidatorIndex;
  stateHezeView.historicalSummaries = stateHezeCloned.historicalSummaries;
  stateHezeView.depositBalanceToConsume = stateHezeCloned.depositBalanceToConsume;
  stateHezeView.exitBalanceToConsume = stateHezeCloned.exitBalanceToConsume;
  stateHezeView.earliestExitEpoch = stateHezeCloned.earliestExitEpoch;
  stateHezeView.consolidationBalanceToConsume = stateHezeCloned.consolidationBalanceToConsume;
  stateHezeView.earliestConsolidationEpoch = stateHezeCloned.earliestConsolidationEpoch;
  stateHezeView.pendingDeposits = stateHezeCloned.pendingDeposits;
  stateHezeView.pendingPartialWithdrawals = stateHezeCloned.pendingPartialWithdrawals;
  stateHezeView.pendingConsolidations = stateHezeCloned.pendingConsolidations;
  stateHezeView.proposerLookahead = stateHezeCloned.proposerLookahead;
  stateHezeView.builders = stateHezeCloned.builders;
  stateHezeView.nextWithdrawalBuilderIndex = stateHezeCloned.nextWithdrawalBuilderIndex;
  stateHezeView.executionPayloadAvailability = stateHezeCloned.executionPayloadAvailability;
  stateHezeView.builderPendingPayments = stateHezeCloned.builderPendingPayments;
  stateHezeView.builderPendingWithdrawals = stateHezeCloned.builderPendingWithdrawals;

  stateHezeView.latestExecutionPayloadBid = stateHezeCloned.latestExecutionPayloadBid;

  stateHezeView.payloadExpectedWithdrawals = stateHezeCloned.payloadExpectedWithdrawals;
  stateHezeView.ptcWindow = stateHezeCloned.ptcWindow;

  // [New in Heze:EIP8148] existing compounding validators start at the default sweep threshold
  const validatorsArr = stateHezeView.validators.getAllReadonlyValues();
  for (let i = 0; i < validatorsArr.length; i++) {
    const {withdrawalCredentials} = validatorsArr[i];
    if (hasCompoundingWithdrawalCredential(withdrawalCredentials)) {
      stateHezeView.validators.get(i).withdrawalCredentials = withSweepThreshold(
        withdrawalCredentials,
        MAX_EFFECTIVE_BALANCE_ELECTRA
      );
    }
  }

  const stateHeze = getCachedBeaconState(stateHezeView, stateGloas);
  stateHeze.commit();
  // biome-ignore lint/complexity/useLiteralKeys: It is a protected attribute
  stateHeze["clearCache"]();

  return stateHeze;
}
