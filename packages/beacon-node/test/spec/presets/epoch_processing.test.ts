import path from "node:path";
import {expect} from "vitest";
import {ChainConfig, createChainForkConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {ACTIVE_PRESET} from "@lodestar/params";
import {
  BeaconStateAllForks,
  CachedBeaconStateAllForks,
  CachedBeaconStateAltair,
  CachedBeaconStateFulu,
  CachedBeaconStateGloas,
  CachedBeaconStatePreHeze,
  EpochTransitionCache,
  beforeProcessEpoch,
} from "@lodestar/state-transition";
import * as epochFns from "@lodestar/state-transition/epoch";
import {phase0, ssz} from "@lodestar/types";
import {createCachedBeaconStateTest} from "../../utils/cachedBeaconState.js";
import {ethereumConsensusSpecsTests} from "../specTestVersioning.js";
import {expectEqualBeaconState, inputTypeSszTreeViewDU} from "../utils/expectEqualBeaconState.js";
import {loadSpecTestConfig} from "../utils/loadSpecTestConfig.js";
import {createSpecTestMetrics, expectNoProgressiveBalancesMismatches} from "../utils/progressiveBalances.js";
import {specTestIterator} from "../utils/specTestIterator.js";
import {RunnerType, TestRunnerFn} from "../utils/types.js";

const specTestDir = ethereumConsensusSpecsTests.testsDir(ACTIVE_PRESET);

export type EpochTransitionFn = (state: CachedBeaconStateAllForks, epochTransitionCache: EpochTransitionCache) => void;

const epochTransitionFns: Record<string, EpochTransitionFn> = {
  effective_balance_updates: (state, epochTransitionCache) => {
    const fork = state.config.getForkSeq(state.slot);
    epochFns.processEffectiveBalanceUpdates(fork, state, epochTransitionCache);
  },
  eth1_data_reset: (state, cache) => epochFns.processEth1DataReset(state as CachedBeaconStatePreHeze, cache),
  historical_roots_update: epochFns.processHistoricalRootsUpdate,
  inactivity_updates: epochFns.processInactivityUpdates as EpochTransitionFn,
  justification_and_finalization: epochFns.processJustificationAndFinalization,
  participation_flag_updates: epochFns.processParticipationFlagUpdates as EpochTransitionFn,
  participation_record_updates: epochFns.processParticipationRecordUpdates as EpochTransitionFn,
  randao_mixes_reset: epochFns.processRandaoMixesReset,
  registry_updates: (state, epochTransitionCache) => {
    const fork = state.config.getForkSeq(state.slot);
    epochFns.processRegistryUpdates(fork, state, epochTransitionCache);
  },
  rewards_and_penalties: epochFns.processRewardsAndPenalties,
  slashings: epochFns.processSlashings,
  slashings_reset: epochFns.processSlashingsReset,
  sync_committee_updates: (state, _) => {
    const fork = state.config.getForkSeq(state.slot);
    epochFns.processSyncCommitteeUpdates(fork, state as CachedBeaconStateAltair);
  },
  historical_summaries_update: epochFns.processHistoricalSummariesUpdate as EpochTransitionFn,
  pending_deposits: epochFns.processPendingDeposits as EpochTransitionFn,
  pending_deposits_churn: epochFns.processPendingDeposits as EpochTransitionFn,
  pending_consolidations: epochFns.processPendingConsolidations as EpochTransitionFn,
  proposer_lookahead: (state, epochTransitionCache) => {
    const fork = state.config.getForkSeq(state.slot);
    epochFns.processProposerLookahead(fork, state as CachedBeaconStateFulu, epochTransitionCache);
  },
  ptc_window: (state, epochTransitionCache) => {
    epochFns.processPtcWindow(state as CachedBeaconStateGloas, epochTransitionCache);
  },
  builder_pending_payments: epochFns.processBuilderPendingPayments as EpochTransitionFn,
};

/**
 * https://github.com/ethereum/consensus-specs/blob/v1.6.1/tests/formats/epoch_processing/README.md
 */
type EpochTransitionCacheingTestCase = {
  meta?: {bls_setting?: bigint};
  pre: BeaconStateAllForks;
  post: BeaconStateAllForks;
};

/**
 * @param fork
 * @param epochTransitionFns Describe with which function to run each directory of tests
 */
// TODO FULU: Add verification for pre_epoch and post_epoch states too
const epochProcessing =
  (skipTestNames?: string[]): TestRunnerFn<EpochTransitionCacheingTestCase, BeaconStateAllForks> =>
  (fork, testName) => {
    const epochTransitionFn = epochTransitionFns[testName];
    if (epochTransitionFn === undefined) {
      throw Error(`No epochTransitionFn for ${testName}`);
    }

    return {
      testFunction: async (testcase, directoryName, testCaseName) => {
        const stateTB = testcase.pre.clone();
        const testCaseConfig = loadSpecTestConfig(path.join(specTestDir, directoryName, testCaseName));
        const forkEpochKey = `${fork.toUpperCase()}_FORK_EPOCH` as keyof ChainConfig;
        // A vector may schedule the fork after its genesis state, see https://github.com/ethereum/consensus-specs/pull/6107
        const config = createChainForkConfig({
          ...getConfig(fork),
          ...testCaseConfig,
          [forkEpochKey]: Math.max(
            (stateTB.fork as phase0.Fork).epoch,
            (testCaseConfig[forkEpochKey] as number | undefined) ?? 0
          ),
        });
        const state = createCachedBeaconStateTest(stateTB, config);
        const {metrics, register} = createSpecTestMetrics();

        const epochTransitionCache = beforeProcessEpoch(state, metrics);

        if (testcase.post === undefined) {
          // If post.ssz_snappy is not value, the sub-transition processing is aborted
          // https://github.com/ethereum/consensus-specs/blob/v1.6.1/tests/formats/epoch_processing/README.md#postssz_snappy
          expect(() => epochTransitionFn(state, epochTransitionCache)).toThrow();
        } else {
          epochTransitionFn(state, epochTransitionCache);
        }

        await expectNoProgressiveBalancesMismatches(register, testCaseName);

        state.commit();

        return state;
      },
      options: {
        inputTypes: inputTypeSszTreeViewDU,
        sszTypes: {
          pre: ssz[fork].BeaconState,
          post: ssz[fork].BeaconState,
          pre_epoch: ssz[fork].BeaconState,
          post_epoch: ssz[fork].BeaconState,
        },
        // Lodestar rejects a pre-state uint64 above Number.MAX_SAFE_INTEGER on decode, e.g. invalid_large_withdrawable_epoch
        shouldErrorOnInput: (error: Error, inputNames: Set<string>) =>
          !inputNames.has("post") && /Invalid serialized number > MAX_SAFE_INTEGER/.test(error.message),
        getExpected: (testCase) => testCase.post,
        expectFunc: (_testCase, expected, actual) => {
          expectEqualBeaconState(fork, expected, actual);
        },
        // Do not manually skip tests here, do it in packages/beacon-node/test/spec/presets/index.test.ts
        shouldSkip: (_testcase, name, _index) =>
          skipTestNames?.some((skipTestName) => name.includes(skipTestName)) ?? false,
      },
    };
  };

specTestIterator(specTestDir, {
  epoch_processing: {
    type: RunnerType.default,
    fn: epochProcessing(),
  },
});
