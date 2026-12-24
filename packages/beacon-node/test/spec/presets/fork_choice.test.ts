import {ACTIVE_PRESET} from "@lodestar/params";
import {ethereumConsensusSpecsTests} from "../specTestVersioning.js";
import {forkChoiceTestRunner} from "../utils/forkChoiceTestRunner.js";
import {specTestIterator} from "../utils/specTestIterator.js";
import {RunnerType} from "../utils/types.js";

const testsDir = ethereumConsensusSpecsTests.testsDir(ACTIVE_PRESET);

specTestIterator(testsDir, {
  fork_choice: {type: RunnerType.default, fn: forkChoiceTestRunner({testsDir, onlyPredefinedResponses: false})},
  sync: {type: RunnerType.default, fn: forkChoiceTestRunner({testsDir, onlyPredefinedResponses: true})},
});
