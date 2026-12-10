import fs from "node:fs";
import path from "node:path";
import {expect, it, vi} from "vitest";
import snappyWasm from "@chainsafe/snappy-wasm";
import {CompositeTypeAny, Type} from "@chainsafe/ssz";
import {ACTIVE_PRESET, ForkName} from "@lodestar/params";
import {ssz, sszTypesFor} from "@lodestar/types";
import {byteArrayEquals, loadYaml, toRootHex} from "@lodestar/utils";
import {ethereumConsensusSpecsTests} from "../specTestVersioning.js";
import {replaceUintTypeWithUintBigintType} from "../utils/replaceUintTypeWithUintBigintType.js";
import {runValidSszTest} from "../utils/runValidSszTest.js";
import {specTestIterator} from "../utils/specTestIterator.js";
import {parseSszStaticTestcase} from "../utils/sszTestCaseParser.js";
import {RunnerType} from "../utils/types.js";

// ssz_static
// | Attestation
//   | ssz_nil
//     | case_0
//       | roots.yaml
//       | serialized.ssz_snappy
//       | value.yaml
//
// Docs: https://github.com/ethereum/consensus-specs/blob/v1.6.1/tests/formats/ssz_static/core.md

type Types = Record<string, Type<any>>;

// Mapping of sszGeneric() fn arguments to the path in spec tests
//
//       / config  / fork   / test runner      / test handler / test suite   / test case
//
// tests / mainnet / altair / ssz_static       / Validator    / ssz_random   / case_0/roots.yaml
//

const sszStatic =
  (skippedFork?: string, skippedTypes?: string[]) =>
  (fork: ForkName, typeName: string, _testSuite: string, testSuiteDirpath: string): void => {
    if (fork === skippedFork) {
      return;
    }

    // Do not manually skip tests here, do it in packages/beacon-node/test/spec/utils/specTestIterator.ts
    if (skippedTypes?.includes(typeName)) {
      return;
    }

    const sszType =
      (sszTypesFor(fork) as Types)[typeName] ||
      (ssz.gloas as Types)[typeName] ||
      (ssz.fulu as Types)[typeName] ||
      (ssz.electra as Types)[typeName] ||
      (ssz.deneb as Types)[typeName] ||
      (ssz.capella as Types)[typeName] ||
      (ssz.bellatrix as Types)[typeName] ||
      (ssz.altair as Types)[typeName] ||
      (ssz.phase0 as Types)[typeName];

    it(`${fork} - ${typeName} type exists`, () => {
      expect(sszType).toEqualWithMessage(expect.any(Type), `SSZ type ${typeName} for fork ${fork} is not defined`);
    });

    if (!sszType) {
      // Return instead of throwing an error to only skip ssz_static tests associated to missing type
      return;
    }

    const sszTypeNoUint = replaceUintTypeWithUintBigintType(sszType);

    for (const testCase of fs.readdirSync(testSuiteDirpath)) {
      // Do not manually skip tests here, do it in packages/beacon-node/test/spec/utils/specTestIterator.ts
      it(testCase, () => {
        // Mainnet must deal with big full states and hash each one multiple times
        if (ACTIVE_PRESET === "mainnet") {
          vi.setConfig({testTimeout: 30 * 1000});
        }

        const testCaseDir = path.join(testSuiteDirpath, testCase);
        const metaPath = path.join(testCaseDir, "meta.yaml");
        const meta = fs.existsSync(metaPath) ? (loadYaml(fs.readFileSync(metaPath, "utf8")) as {valid?: boolean}) : {};

        if (meta.valid === false) {
          const serialized = snappyWasm.decompress(fs.readFileSync(path.join(testCaseDir, "serialized.ssz_snappy")));
          expect(() => sszType.deserialize(serialized)).toThrow();
          expect(() => (sszType as CompositeTypeAny).deserializeToViewDU(serialized)).toThrow();
          return;
        }

        // Lists at their limit ship no value.yaml, the root and the re-encoding pin the decoded value
        if (!fs.existsSync(path.join(testCaseDir, "value.yaml"))) {
          const serialized = snappyWasm.decompress(fs.readFileSync(path.join(testCaseDir, "serialized.ssz_snappy")));
          const {root} = loadYaml(fs.readFileSync(path.join(testCaseDir, "roots.yaml"), "utf8")) as {root: string};
          const value = sszType.deserialize(serialized);
          expect(toRootHex(sszType.hashTreeRoot(value))).toEqualWithMessage(root, "Wrong root - type.hashTreeRoot()");
          expect(byteArrayEquals(sszType.serialize(value), serialized)).toEqualWithMessage(
            true,
            "Wrong serialized - type.serialize()"
          );
          const compositeType = sszType as CompositeTypeAny;
          const node = compositeType.commitViewDU(compositeType.deserializeToViewDU(serialized));
          expect(toRootHex(node.root)).toEqualWithMessage(root, "Wrong root - deserializeToViewDU");
          return;
        }

        runValidSszTest(sszTypeNoUint, parseSszStaticTestcase(testCaseDir));
      });
    }
  };

specTestIterator(ethereumConsensusSpecsTests.testsDir(ACTIVE_PRESET), {
  ssz_static: {
    type: RunnerType.custom,
    fn: sszStatic(),
  },
});
