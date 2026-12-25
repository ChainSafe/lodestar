import fs from "node:fs";
import path from "node:path";
import {expect, it} from "vitest";
import {config} from "@lodestar/config/default";
import {ACTIVE_PRESET, PresetName} from "@lodestar/params";
import {bigIntToBytes, loadYaml} from "@lodestar/utils";
import {computeColumnsForCustodyGroup, getCustodyGroups} from "../../../src/util/dataColumns.js";
import {ethereumConsensusSpecsTests} from "../specTestVersioning.js";
import {isGossipValidationHandler, runGossipValidationTest} from "../utils/gossipValidation.js";
import {readdirSyncSpec, specTestIterator} from "../utils/specTestIterator.js";
import {RunnerType, TestRunnerCustom} from "../utils/types.js";

type ComputeColumnForCustodyGroupInput = {
  custody_group: number;
};

type GetCustodyGroupInput = {
  node_id: bigint;
  custody_group_count: number;
};

type NetworkFn = (input: any) => number[];

const networkingFns: Record<string, NetworkFn> = {
  compute_columns_for_custody_group(input: ComputeColumnForCustodyGroupInput): number[] {
    return computeColumnsForCustodyGroup(config, Number(input.custody_group));
  },
  get_custody_groups(input: GetCustodyGroupInput): number[] {
    return getCustodyGroups(config, bigIntToBytes(input.node_id, 32, "be"), input.custody_group_count);
  },
};

type NetworkingTestCase = {
  meta: {
    result: number[];
  };
};

function loadNetworkingTestMeta(testCaseDir: string): NetworkingTestCase["meta"] {
  return loadYaml<NetworkingTestCase["meta"]>(fs.readFileSync(path.join(testCaseDir, "meta.yaml"), "utf8"));
}

function runNetworkingFnTests(testHandler: string, testSuite: string, testSuiteDirpath: string): void {
  const networkingFn = networkingFns[testHandler];
  if (networkingFn === undefined) {
    throw Error(`No networkingFn for ${testHandler}`);
  }

  for (const testCaseName of readdirSyncSpec(testSuiteDirpath)) {
    const testCaseDir = path.join(testSuiteDirpath, testCaseName);
    it(testCaseName, () => {
      const meta = loadNetworkingTestMeta(testCaseDir);
      const actual = networkingFn(meta);
      expect(actual).toEqualWithMessage(
        meta.result.map(Number),
        `Unexpected networking result for ${testHandler}/${testSuite}/${testCaseName}`
      );
    });
  }
}

/** Matched against `<fork>/<testCase>` */
const skippedGossipTests: RegExp[] = [
  // Broken vectors, to be fixed in consensus-specs

  // The block that is marked as failed is valid, see https://github.com/ethereum/consensus-specs/pull/6097
  /gossip_beacon_(attestation|aggregate_and_proof)__reject_block_failed_validation$/,
  /gossip_beacon_block__(ignore|reject)_parent_consensus_failed_execution_(known|not_verified)$/,
  /^(phase0|altair|bellatrix|fulu)\/.+__reject_parent_failed_validation$/,
  // The finalized checkpoint is made up: the finalized block does not exist or a chain cannot finalize that early, see
  // https://github.com/ethereum/consensus-specs/pull/6099. Once this is fixed,
  // `reject_non_ancestor_finalized_checkpoint` fails because of a Lodestar bug, the sidecar is ignored instead of
  // rejected, see https://github.com/ChainSafe/lodestar/pull/11439
  /gossip_beacon_(attestation|aggregate_and_proof)__ignore_finalized_not_ancestor$/,
  /gossip_beacon_block__(ignore_slot_not_greater_than_finalized|reject_finalized_checkpoint_not_ancestor)$/,
  /gossip_data_column_sidecar__(ignore_not_later_than_finalized_slot|reject_non_ancestor_finalized_checkpoint)$/,
  /gossip_execution_payload_envelope__ignore_pre_finalized$/,
  // The finalized checkpoint is made up, or the setup already imports the payload that is also sent as a message, most
  // vectors do both, see https://github.com/ethereum/consensus-specs/pull/6098 and
  // https://github.com/ethereum/consensus-specs/pull/6099
  /gossip_execution_payload_bid__/,
  // The state and the blocks are from Gloas but at slots before the fork, see
  // https://github.com/ethereum/consensus-specs/pull/5932
  /gossip_proposer_preferences__(ignore_pre_gloas_epoch|valid_at_gloas_fork_epoch)$/,

  // Lodestar bugs

  // A bid parent block hash that matches neither payload variant of the parent is ignored as an unknown parent
  // payload instead of rejected, see https://github.com/ChainSafe/lodestar/pull/11438
  /gossip_beacon_block__reject_bid_not_on_parent_execution_head$/,
  // Previous epoch attestations are ignored exactly MAXIMUM_GOSSIP_CLOCK_DISPARITY after the epoch window closes, the
  // spec includes that end point, see https://github.com/ChainSafe/lodestar/pull/11440
  /gossip_beacon_(attestation|aggregate_and_proof)__accepts_(first|last)_slot_when_epoch_window_closes$/,
  // `SeenAttesters` only allows the last 2 epochs, but 32 slots are 4 epochs with the minimal preset
  ...(ACTIVE_PRESET === PresetName.minimal ? [/gossip_beacon_attestation__valid_within_clock_disparity_old$/] : []),

  // Deliberate deviations

  // The bid arrives when its slot is already over and nobody can use it anymore. Lodestar ignores it, the proposer
  // preferences of a slot are dropped once the slot is over.
  /gossip_execution_payload_bid__valid_slot_at_upper_disparity$/,
  // The block reuses the slot and proposer of its parent. Lodestar marks the proposer of every imported block as seen,
  // so the block is ignored as a repeat proposal before the parent slot check rejects it. Before Deneb, the vector also
  // hits a Lodestar bug: `handleValidBeaconBlock` throws a TypeError, so blocks from gossip are never imported.
  /gossip_beacon_block__reject_slot_not_higher_than_parent$/,
  // Lodestar ignores sync committee messages for an unknown block ahead of the spec, and these vectors sign the zero
  // root, see https://github.com/ChainSafe/lodestar/pull/10842 and https://github.com/ethereum/consensus-specs/pull/4015
  /gossip_sync_committee_(message|contribution_and_proof)__(?!missed_period_boundary_slot$)/,
  // A slot or epoch above Number.MAX_SAFE_INTEGER fails deserialization, so the message is rejected instead of ignored.
  // The network processor rejects slots >= 2^32 on purpose, see https://github.com/ChainSafe/lodestar/pull/10241 and
  // https://github.com/ChainSafe/lodestar/pull/10861
  /__ignore_far_future_(slot|epoch)$/,
  // Lodestar ignores attestations more than `maxSkipSlots` (32) after their head block, which only the epoch window of
  // the mainnet preset allows, see https://github.com/ChainSafe/lodestar/pull/5390
  ...(ACTIVE_PRESET === PresetName.mainnet
    ? [/gossip_beacon_(attestation|aggregate_and_proof)__accepts_(first|last)_slot_/]
    : []),
];

const networking: TestRunnerCustom = (fork, testHandler, testSuite, testSuiteDirpath) => {
  if (isGossipValidationHandler(testHandler)) {
    for (const testCaseName of readdirSyncSpec(testSuiteDirpath)) {
      const testCaseDir = path.join(testSuiteDirpath, testCaseName);
      const skip = skippedGossipTests.some((skippedMatch) => `${fork}/${testCaseName}`.match(skippedMatch));
      it.skipIf(skip)(
        testCaseName,
        async () => {
          await runGossipValidationTest(fork, testHandler, testCaseDir);
        },
        30_000
      );
    }
  } else if (networkingFns[testHandler] !== undefined) {
    runNetworkingFnTests(testHandler, testSuite, testSuiteDirpath);
  } else {
    throw new Error(`No runner for networking handler ${testHandler}`);
  }
};

specTestIterator(ethereumConsensusSpecsTests.testsDir(ACTIVE_PRESET), {
  networking: {type: RunnerType.custom, fn: networking},
});
