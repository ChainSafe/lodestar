import fs from "node:fs";
import path from "node:path";
import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {sszSpecTests} from "../specTestVersioning.js";
import {runValidSszTest} from "../utils/runValidSszTest.js";
import {SszTypeDescriptor, getSszSpecTestType} from "./ssz_types.js";

type SszFixture = {
  typeDescriptor: SszTypeDescriptor;
  valid: boolean;
  serialized: string;
  root: string;
  value: unknown;
  stricterThanSpec?: string;
};

const fixturesDir = path.join(sszSpecTests.outputDir, "fixtures");
const index = readJson<{cases: {path: string}[]}>("index.json");

describe("ssz", () => {
  for (const {path: file} of index.cases) {
    if (!file.startsWith("ssz/")) {
      continue;
    }

    const testCase = readJson<SszFixture>(file);
    const skipReason = getSkipReason(testCase);
    if (skipReason !== null) {
      it.skip(`${file} (${skipReason})`, () => {});
      continue;
    }

    it(file, () => {
      const type = getSszSpecTestType(testCase.typeDescriptor);
      const serialized = fromHexString(testCase.serialized);

      if (!testCase.valid) {
        expect(() => type.deserialize(serialized), `${file}: expected deserialization to reject`).toThrow();
        return;
      }

      runValidSszTest(type, {root: testCase.root, serialized, jsonValue: testCase.value});
    });
  }
});

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(path.join(fixturesDir, file), "utf8")) as T;
}

function getSkipReason({typeDescriptor, stricterThanSpec}: SszFixture): string | null {
  if (stricterThanSpec !== undefined) return "the fixture is stricter than the spec";
  if (typeDescriptor.kind === "Byte") return "@chainsafe/ssz has no Byte type";
  if (typeDescriptor.limit === 0) return "@chainsafe/ssz rejects a zero limit";
  return null;
}
