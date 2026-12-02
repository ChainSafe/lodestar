import {BeaconConfig} from "@lodestar/config";
import {
  ForkName,
  WHISTLEBLOWER_REWARD_QUOTIENT,
  WHISTLEBLOWER_REWARD_QUOTIENT_ELECTRA,
  isForkPostElectra,
  isForkPostGloas,
} from "@lodestar/params";
import {BeaconBlock, Slot, altair, gloas, phase0, rewards} from "@lodestar/types";
import {processAttestationsAltair} from "../block/processAttestationsAltair.js";
import {processParentExecutionPayload} from "../block/processParentExecutionPayload.js";
import {RewardCache} from "../cache/rewardCache.js";
import {
  CachedBeaconStateAllForks,
  CachedBeaconStateAltair,
  CachedBeaconStateGloas,
  CachedBeaconStatePhase0,
} from "../cache/stateCache.js";
import {getAttesterSlashableIndices} from "../util/attestation.js";
import {isSlashableValidator} from "../util/validator.js";

type SubRewardValue = number; // All reward values should be integer

/**
 * Calculate total proposer block rewards given block and the beacon state of the same slot before the block is applied (preState)
 * postState can be passed in to read reward cache if available
 * Standard (Non MEV) rewards for proposing a block consists of:
 *  1) Including attestations from (beacon) committee
 *  2) Including attestations from sync committee
 *  3) Reporting slashable behaviours from proposer and attester
 */
export async function computeBlockRewards(
  config: BeaconConfig,
  block: BeaconBlock,
  preStateIn: CachedBeaconStateAllForks,
  proposerRewards?: RewardCache
): Promise<rewards.BlockRewards> {
  const preState = preStateIn.clone();

  const fork = config.getForkName(block.slot);
  const {attestations: cachedAttestationsReward = 0, syncAggregate: cachedSyncAggregateReward = 0} =
    proposerRewards ?? {};
  let blockAttestationReward = cachedAttestationsReward;
  let syncAggregateReward = cachedSyncAggregateReward;

  if (blockAttestationReward === 0) {
    let parentSlot: Slot | null = null;
    if (isForkPostGloas(fork)) {
      const gloasState = preState as CachedBeaconStateGloas;
      parentSlot = gloasState.latestBlockHeader.slot;
      processParentExecutionPayload(gloasState, block as gloas.BeaconBlock);
    }
    blockAttestationReward =
      fork === ForkName.phase0
        ? computeBlockAttestationRewardPhase0(block as phase0.BeaconBlock, preState as CachedBeaconStatePhase0)
        : computeBlockAttestationRewardAltair(
            config,
            block as altair.BeaconBlock,
            preState as CachedBeaconStateAltair,
            parentSlot
          );
  }

  if (syncAggregateReward === 0) {
    syncAggregateReward = computeSyncAggregateReward(block as altair.BeaconBlock, preState as CachedBeaconStateAltair);
  }

  // Validators that an earlier slashing of this block slashes are not slashable again
  const slashedIndices = new Set<number>();
  const blockProposerSlashingReward = computeBlockProposerSlashingReward(fork, block, preState, slashedIndices);
  const blockAttesterSlashingReward = computeBlockAttesterSlashingReward(fork, block, preState, slashedIndices);

  const total =
    blockAttestationReward + syncAggregateReward + blockProposerSlashingReward + blockAttesterSlashingReward;

  return {
    proposerIndex: block.proposerIndex,
    total,
    attestations: blockAttestationReward,
    syncAggregate: syncAggregateReward,
    proposerSlashings: blockProposerSlashingReward,
    attesterSlashings: blockAttesterSlashingReward,
  };
}

/**
 * TODO: Calculate rewards received by block proposer for including attestations.
 */
function computeBlockAttestationRewardPhase0(
  _block: phase0.BeaconBlock,
  _preState: CachedBeaconStatePhase0
): SubRewardValue {
  throw new Error("Unsupported fork! Block attestation reward calculation is not available in phase0");
}

/**
 * Calculate rewards received by block proposer for including attestations since Altair.
 * Reuses `processAttestationsAltair()`. Has dependency on RewardCache
 */
function computeBlockAttestationRewardAltair(
  config: BeaconConfig,
  block: altair.BeaconBlock,
  preState: CachedBeaconStateAltair,
  parentSlot: Slot | null
): SubRewardValue {
  const fork = config.getForkSeq(block.slot);
  const {attestations} = block.body;

  processAttestationsAltair(fork, preState, attestations, parentSlot, false);

  return preState.proposerRewards.attestations;
}

function computeSyncAggregateReward(block: altair.BeaconBlock, preState: CachedBeaconStateAltair): SubRewardValue {
  if (block.body.syncAggregate !== undefined) {
    const {syncCommitteeBits} = block.body.syncAggregate;
    const {syncProposerReward} = preState.epochCtx;

    return syncCommitteeBits.getTrueBitIndexes().length * Math.floor(syncProposerReward); // syncProposerReward should already be integer
  }

  return 0; // phase0 block does not have syncAggregate
}

/**
 * Calculate rewards received by block proposer for including proposer slashings.
 * All proposer slashing rewards go to block proposer and none to whistleblower as of Deneb
 */
function computeBlockProposerSlashingReward(
  fork: ForkName,
  block: BeaconBlock,
  state: CachedBeaconStateAllForks,
  slashedIndices: Set<number>
): SubRewardValue {
  let proposerSlashingReward = 0;

  for (const proposerSlashing of block.body.proposerSlashings) {
    const offendingProposerIndex = proposerSlashing.signedHeader1.message.proposerIndex;
    const offendingProposerBalance = state.validators.getReadonly(offendingProposerIndex).effectiveBalance;
    const whistleblowerRewardQuotient = isForkPostElectra(fork)
      ? WHISTLEBLOWER_REWARD_QUOTIENT_ELECTRA
      : WHISTLEBLOWER_REWARD_QUOTIENT;

    proposerSlashingReward += Math.floor(offendingProposerBalance / whistleblowerRewardQuotient);
    slashedIndices.add(offendingProposerIndex);
  }

  return proposerSlashingReward;
}

/**
 * Calculate rewards received by block proposer for including attester slashings.
 * All attester slashing rewards go to block proposer and none to whistleblower as of Deneb
 */
function computeBlockAttesterSlashingReward(
  fork: ForkName,
  block: BeaconBlock,
  preState: CachedBeaconStateAllForks,
  slashedIndices: Set<number>
): SubRewardValue {
  let attesterSlashingReward = 0;
  const epoch = preState.epochCtx.epoch;

  for (const attesterSlashing of block.body.attesterSlashings) {
    for (const offendingAttesterIndex of getAttesterSlashableIndices(attesterSlashing)) {
      // Only validators that `process_attester_slashing` slashes earn the proposer a reward
      const offendingAttester = preState.validators.getReadonly(offendingAttesterIndex);
      if (slashedIndices.has(offendingAttesterIndex) || !isSlashableValidator(offendingAttester, epoch)) {
        continue;
      }
      slashedIndices.add(offendingAttesterIndex);
      const offendingAttesterBalance = offendingAttester.effectiveBalance;
      const whistleblowerRewardQuotient = isForkPostElectra(fork)
        ? WHISTLEBLOWER_REWARD_QUOTIENT_ELECTRA
        : WHISTLEBLOWER_REWARD_QUOTIENT;

      attesterSlashingReward += Math.floor(offendingAttesterBalance / whistleblowerRewardQuotient);
    }
  }

  return attesterSlashingReward;
}
