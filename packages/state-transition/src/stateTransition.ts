import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {Epoch, SignedBeaconBlock, SignedBlindedBeaconBlock, Slot, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {BlockExternalData, DataAvailabilityStatus, ExecutionPayloadStatus} from "./block/externalData.js";
import {processBlock} from "./block/index.js";
import {ProcessBlockOpts} from "./block/types.js";
import {EpochTransitionCache, beforeProcessEpoch} from "./cache/epochTransitionCache.js";
import {EpochTransitionStep, processEpoch} from "./epoch/index.js";
import {BeaconStateTransitionMetrics, onPostStateMetrics, onStateCloneMetrics} from "./metrics.js";
import {verifyProposerSignature} from "./signatureSets/index.js";
import {
  processSlot,
  upgradeStateToAltair,
  upgradeStateToBellatrix,
  upgradeStateToCapella,
  upgradeStateToDeneb,
  upgradeStateToElectra,
  upgradeStateToGloas,
  upgradeStateToHeze,
} from "./slot/index.js";
import {upgradeStateToFulu} from "./slot/upgradeStateToFulu.js";
import {
  CachedBeaconStateAllForks,
  CachedBeaconStateAltair,
  CachedBeaconStateBellatrix,
  CachedBeaconStateCapella,
  CachedBeaconStateDeneb,
  CachedBeaconStateElectra,
  CachedBeaconStateFulu,
  CachedBeaconStateGloas,
  CachedBeaconStatePhase0,
} from "./types.js";
import {computeEpochAtSlot} from "./util/index.js";

// Multifork capable state transition

/** A reading of the wall clock and of the clock of `process.hrtime.bigint()`, in nanoseconds */
export type ClockPoint = {wallNs: bigint; monotonicNs: bigint};

/**
 * The XMSS verification of the signatures of an Izar block's attestations, excluding attester slashings. The native
 * state transition fills it when it verifies the signatures of an Izar block, also when the block is invalid. The
 * interval from `started` to `finished` also spans the processing of each attestation between their verifications.
 */
export type AttestationSignatureStats = {
  /** The signatures of the block's attestations */
  inputSignatures: number;
  /** The XMSS verifications begun, including one that failed */
  freshVerifications: number;
  /** Before the signature work of the first attestation, if any began */
  started: ClockPoint | null;
  /** After the last XMSS verification returned, if any did */
  finished: ClockPoint | null;
};

// NOTE DENEB: Mandatory BlockExternalData to decide if block is available or not
export type StateTransitionOpts = BlockExternalData &
  ProcessBlockOpts & {
    verifyStateRoot?: boolean;
    verifyProposer?: boolean;
    verifySignatures?: boolean;
    dontTransferCache?: boolean;
    /** Overwritten by the native state transition, see `AttestationSignatureStats` */
    attestationSignatureStats?: AttestationSignatureStats;
  };

export type StateTransitionModules = {
  metrics?: BeaconStateTransitionMetrics | null;
  validatorMonitor?: ValidatorMonitor | null;
};

interface ValidatorMonitor {
  registerValidatorStatuses(
    currentEpoch: Epoch,
    inclusionDelays: number[],
    flags: number[],
    isActiveCurrEpoch: boolean[],
    isActivePrevEpoch: boolean[],
    balances?: number[]
  ): void;
}

/**
 * `state.clone()` invocation source tracked in metrics
 */
export enum StateCloneSource {
  stateTransition = "stateTransition",
  processSlots = "processSlots",
}

/**
 * `state.hashTreeRoot()` invocation source tracked in metrics
 */
export enum StateHashTreeRootSource {
  stateTransition = "state_transition",
  blockTransition = "block_transition",
  prepareNextSlot = "prepare_next_slot",
  prepareNextEpoch = "prepare_next_epoch",
  regenState = "regen_state",
  computeNewStateRoot = "compute_new_state_root",
}

/**
 * Implementation Note: follows the optimizations in protolambda's eth2fastspec (https://github.com/protolambda/eth2fastspec)
 */
export function stateTransition(
  state: CachedBeaconStateAllForks,
  signedBlock: SignedBeaconBlock | SignedBlindedBeaconBlock,
  options: StateTransitionOpts = {
    // Assume default to be valid and available
    executionPayloadStatus: ExecutionPayloadStatus.valid,
    dataAvailabilityStatus: DataAvailabilityStatus.Available,
  },
  {metrics, validatorMonitor}: StateTransitionModules = {}
): CachedBeaconStateAllForks {
  const {verifyStateRoot = true, verifyProposer = true} = options;

  const block = signedBlock.message;
  const blockSlot = block.slot;

  // .clone() before mutating state in state transition
  let postState = state.clone(options.dontTransferCache);

  if (metrics) {
    onStateCloneMetrics(postState, state.clonedCount, metrics, StateCloneSource.stateTransition);
  }

  // State is already a ViewDU, which won't commit changes. Equivalent to .setStateCachesAsTransient()
  // postState.setStateCachesAsTransient();

  // Process slots (including those with no blocks) since block.
  // Includes state upgrades
  postState = processSlotsWithTransientCache(postState, blockSlot, {metrics, validatorMonitor});

  // Verify proposer signature only
  if (verifyProposer && !verifyProposerSignature(postState.config, signedBlock)) {
    throw new Error("Invalid block signature");
  }

  // Process block
  const fork = state.config.getForkSeq(block.slot);

  // Note: time only on success
  const processBlockTimer = metrics?.processBlockTime.startTimer();

  processBlock(fork, postState, block, options, options, metrics);

  const processBlockCommitTimer = metrics?.processBlockCommitTime.startTimer();
  postState.commit();
  processBlockCommitTimer?.();

  // Note: time only on success. Include processBlock and commit
  processBlockTimer?.();

  if (metrics) {
    onPostStateMetrics(postState, metrics);
  }

  // Verify state root
  // Only spec tests enable verifyStateRoot. beacon-node always passes false and computes the root at the
  // call site, where it is timed per source, so there is nothing to record here.
  if (verifyStateRoot) {
    const stateRoot = postState.hashTreeRoot();

    if (!ssz.Root.equals(block.stateRoot, stateRoot)) {
      throw new Error(
        `Invalid state root at slot ${block.slot}, expected=${toRootHex(block.stateRoot)}, actual=${toRootHex(
          stateRoot
        )}`
      );
    }
  }

  return postState;
}

/**
 * Like `processSlots` from the spec but additionally handles fork upgrades
 *
 * Implementation Note: follows the optimizations in protolambda's eth2fastspec (https://github.com/protolambda/eth2fastspec)
 */
export function processSlots(
  state: CachedBeaconStateAllForks,
  slot: Slot,
  opts?: {dontTransferCache?: boolean},
  {metrics, validatorMonitor}: StateTransitionModules = {}
): CachedBeaconStateAllForks {
  // .clone() before mutating state in state transition
  let postState = state.clone(opts?.dontTransferCache);

  if (metrics) {
    onStateCloneMetrics(postState, state.clonedCount, metrics, StateCloneSource.processSlots);
  }

  // State is already a ViewDU, which won't commit changes. Equivalent to .setStateCachesAsTransient()
  // postState.setStateCachesAsTransient();

  postState = processSlotsWithTransientCache(postState, slot, {metrics, validatorMonitor});

  // Apply changes to state, must do before hashing
  postState.commit();

  return postState;
}

/**
 * All processSlot() logic but separate so stateTransition() can recycle the caches
 *
 * Epoch transition will be processed at the last slot of an epoch. Note that compute_shuffling() is going
 * to be executed in parallel (either by napi-rs or worker thread) with processEpoch() like below:
 *
 *   state-transition
 *   ╔══════════════════════════════════════════════════════════════════════════════════╗
 *   ║   beforeProcessEpoch          processEpoch                 afterPRocessEpoch     ║
 *   ║  |-------------------------|--------------------|-------------------------------|║
 *   ║                       |                         |     |                          ║
 *   ╚═══════════════════════|═══════════════════════════════|══════════════════════════╝
 *                           |                               |
 *                         build()                          get()
 *                           |                               |
 *   ╔═══════════════════════V═══════════════════════════════V═══════════════════════════╗
 *   ║                       |                               |                           ║
 *   ║                       |-------------------------------|                           ║
 *   ║                          compute_shuffling()                                      ║
 *   ╚═══════════════════════════════════════════════════════════════════════════════════╝
 *   beacon-node ShufflingCache
 */
function processSlotsWithTransientCache(
  postState: CachedBeaconStateAllForks,
  slot: Slot,
  {metrics, validatorMonitor}: StateTransitionModules = {}
): CachedBeaconStateAllForks {
  const {config} = postState;
  if (postState.slot > slot) {
    throw Error(`Too old slot ${slot}, current=${postState.slot}`);
  }

  while (postState.slot < slot) {
    const fork = postState.config.getForkSeq(postState.slot);
    processSlot(fork, postState);

    // Process epoch on the first slot of the next epoch
    // We use `fork` because at fork boundary we don't want to process
    // "next fork" epoch before upgrading state
    if ((postState.slot + 1) % SLOTS_PER_EPOCH === 0) {
      const epochTransitionTimer = metrics?.epochTransitionTime.startTimer();

      let epochTransitionCache: EpochTransitionCache;
      {
        const timer = metrics?.epochTransitionStepTime.startTimer({step: EpochTransitionStep.beforeProcessEpoch});
        epochTransitionCache = beforeProcessEpoch(postState, metrics);
        timer?.();
      }

      processEpoch(fork, postState, epochTransitionCache, metrics);

      const {currentEpoch, inclusionDelays, flags, isActiveCurrEpoch, isActivePrevEpoch, balances} =
        epochTransitionCache;
      validatorMonitor?.registerValidatorStatuses(
        currentEpoch,
        inclusionDelays,
        flags,
        isActiveCurrEpoch,
        isActivePrevEpoch,
        balances
      );

      postState.slot++;

      {
        const timer = metrics?.epochTransitionStepTime.startTimer({step: EpochTransitionStep.afterProcessEpoch});
        // this should be called before `upgradeState*()` below to prepare data for it
        postState.epochCtx.afterProcessEpoch(postState, epochTransitionCache);
        timer?.();
      }

      // Upgrade state if exactly at epoch boundary
      const stateEpoch = computeEpochAtSlot(postState.slot);
      if (stateEpoch === config.ALTAIR_FORK_EPOCH) {
        postState = upgradeStateToAltair(postState as CachedBeaconStatePhase0) as CachedBeaconStateAllForks;
      }
      if (stateEpoch === config.BELLATRIX_FORK_EPOCH) {
        postState = upgradeStateToBellatrix(postState as CachedBeaconStateAltair) as CachedBeaconStateAllForks;
      }
      if (stateEpoch === config.CAPELLA_FORK_EPOCH) {
        postState = upgradeStateToCapella(postState as CachedBeaconStateBellatrix) as CachedBeaconStateAllForks;
      }
      if (stateEpoch === config.DENEB_FORK_EPOCH) {
        postState = upgradeStateToDeneb(postState as CachedBeaconStateCapella) as CachedBeaconStateAllForks;
      }
      if (stateEpoch === config.ELECTRA_FORK_EPOCH) {
        postState = upgradeStateToElectra(postState as CachedBeaconStateDeneb) as CachedBeaconStateAllForks;
      }
      if (stateEpoch === config.FULU_FORK_EPOCH) {
        postState = upgradeStateToFulu(postState as CachedBeaconStateElectra) as CachedBeaconStateAllForks;
      }
      if (stateEpoch === config.GLOAS_FORK_EPOCH) {
        // Timed, unlike the other fork upgrades: this one does unbounded work.
        // onboardBuildersFromPendingDeposits walks the entire pending deposit queue, so its
        // cost is set by whatever is sitting in that queue when the fork lands.
        const timer = metrics?.forkUpgradeTime.startTimer({fork: ForkName.gloas});
        postState = upgradeStateToGloas(postState as CachedBeaconStateFulu, metrics) as CachedBeaconStateAllForks;
        timer?.();
      }
      if (stateEpoch === config.HEZE_FORK_EPOCH) {
        postState = upgradeStateToHeze(postState as CachedBeaconStateGloas) as CachedBeaconStateAllForks;
      }
      if (stateEpoch === config.IZAR_FORK_EPOCH) {
        throw Error("Izar is not supported by the JS state transition");
      }

      {
        const timer = metrics?.epochTransitionStepTime.startTimer({step: EpochTransitionStep.finalProcessEpoch});
        // last step to prepare epoch data that depends on the upgraded state, for example proposerLookahead of BeaconStateFulu
        postState.epochCtx.finalProcessEpoch(postState, epochTransitionCache);
        timer?.();
      }

      // Running commit here is not strictly necessary. The cost of running commit twice (here + after process block)
      // Should be negligible but gives better metrics to differentiate the cost of it for block and epoch proc.
      {
        const timer = metrics?.epochTransitionCommitTime.startTimer();
        postState.commit();
        timer?.();
      }

      // Note: time only on success. Include beforeProcessEpoch, processEpoch, afterProcessEpoch, upgradeState*, finalProcessEpoch, commit
      epochTransitionTimer?.();
    } else {
      postState.slot++;
    }
  }

  return postState;
}
