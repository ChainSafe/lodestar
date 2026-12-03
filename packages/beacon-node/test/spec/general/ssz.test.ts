import fs from "node:fs";
import path from "node:path";
import {describe, expect, it} from "vitest";
import {ProofType, createNodeFromProof, createProof} from "@chainsafe/persistent-merkle-tree";
import {CompositeTypeAny, Type, fromHexString, toHexString} from "@chainsafe/ssz";
import {sszSpecTests} from "../specTestVersioning.js";
import {runValidSszTest} from "../utils/runValidSszTest.js";
import {SszTypeDescriptor, getSszSpecTestType} from "./ssz_types.js";

type PathStep = string | number | {field: string} | {position: number} | {mixin: string};

/** Which fields are set depends on the fixture format. */
type SszFixture = {
  typeDescriptor: SszTypeDescriptor;
  valid: boolean;
  stricterThanSpec?: string;
  serialized: string;
  root: string;
  value: unknown;
  document: unknown;
  path?: PathStep[];
  gindex: string;
  index: string;
  leaf?: string;
  branch: string[];
};

const fixturesDir = path.join(sszSpecTests.outputDir, "fixtures");
const index = readJson<{cases: {id: string; path: string}[]}>("index.json");

const runners: Record<string, (type: Type<unknown>, testCase: SszFixture) => void> = {
  ssz: runSsz,
  ssz_json: runJson,
  ssz_gindex: runGindex,
  proof: runProof,
};

/** Invalid cases that `@chainsafe/ssz` or `@chainsafe/persistent-merkle-tree` accepts. */
const acceptedInvalidCases = [
  "json_refusal/bit_list/invalid/no_hex_prefix",
  "json_refusal/byte_vector/invalid/not_hex_digits",
  "json_refusal/uint8/invalid/above_the_width",
  "gindex/refused/before_the_first_position",
  "gindex/refused/past_the_declared_capacity",
  "proof/container/invalid/long_branch",
];

for (const [format, run] of Object.entries(runners)) {
  describe(format, () => {
    for (const {id, path: file} of index.cases) {
      if (!file.startsWith(`${format}/`)) {
        continue;
      }

      const testCase = readJson<SszFixture>(file);
      const skipReason = getSkipReason(id, testCase);
      if (skipReason !== null) {
        it.skip(`${id} (${skipReason})`, () => {});
      } else {
        it(id, () => run(getSszSpecTestType(testCase.typeDescriptor), testCase));
      }
    }
  });
}

function runSsz(type: Type<unknown>, {valid, serialized, root, value}: SszFixture): void {
  if (valid) {
    runValidSszTest(type, {root, serialized, jsonValue: value});
  } else {
    expect(() => type.deserialize(fromHexString(serialized))).toThrow();
  }
}

function runJson(type: Type<unknown>, {valid, document, serialized}: SszFixture): void {
  if (valid) {
    const value = type.fromJson(document);
    expect(type.toJson(value)).toEqual(document);
    expect(toHexString(type.serialize(value))).toBe(serialized);
  } else {
    expect(() => type.fromJson(document)).toThrow();
  }
}

function runGindex(type: Type<unknown>, testCase: SszFixture): void {
  if (testCase.valid) {
    expect(getGindex(type, testCase).toString()).toBe(testCase.gindex);
  } else {
    expect(() => getGindex(type, testCase)).toThrow();
  }
}

function runProof(type: Type<unknown>, testCase: SszFixture): void {
  const {valid, serialized, root, leaf, branch} = testCase;
  const gindex = getGindex(type, testCase);
  expect(gindex.toString()).toBe(testCase.index);

  const compositeType = type as CompositeTypeAny;
  const tree = compositeType.value_toTree(compositeType.deserialize(fromHexString(serialized)));
  const create = (): unknown => createProof(tree, {type: ProofType.single, gindex});
  if (leaf === undefined) {
    // The value's tree has no node at the index.
    expect(create).toThrow();
    return;
  }

  const proof = {
    type: ProofType.single as const,
    gindex,
    leaf: fromHexString(leaf),
    witnesses: branch.map((node) => fromHexString(node)),
  };
  const rebuildRoot = (): string => toHexString(createNodeFromProof(proof).root);
  if (valid) {
    expect(create()).toEqual(proof);
    expect(rebuildRoot()).toBe(root);
  } else {
    // An invalid proof either throws or rebuilds another root.
    expect(() => expect(rebuildRoot()).toBe(root)).toThrow();
  }
}

function getGindex(type: Type<unknown>, {path: steps = []}: SszFixture): bigint {
  // `proof` fixtures wrap each step: {"field": "root"} or {"position": 3}.
  const jsonPath = steps.map((step) => (typeof step === "object" ? Object.values(step)[0] : step));
  return (type as CompositeTypeAny).getPathInfo(jsonPath).gindex;
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(path.join(fixturesDir, file), "utf8")) as T;
}

function getSkipReason(id: string, {typeDescriptor, stricterThanSpec, path: steps}: SszFixture): string | null {
  const {kind, limit} = typeDescriptor;
  if (stricterThanSpec !== undefined) return "the fixture is stricter than the spec";
  if (kind === "Byte") return "@chainsafe/ssz has no Byte type";
  if (kind.startsWith("Progressive") && limit !== undefined) return "progressive types have no limit in the spec";
  if (limit === 0) return "@chainsafe/ssz rejects a zero limit";
  if (acceptedInvalidCases.includes(id)) return "the library accepts this invalid case";
  if (steps !== undefined) {
    if (kind === "CompatibleUnion") return "getPathInfo does not select a union option by selector";
    if (/^(Progressive)?(Bit|Byte)/.test(kind)) return "getPathInfo does not index bits or bytes";
    if (steps.some((step) => typeof step === "object" && "mixin" in step)) return "getPathInfo has no mixins";
  }
  return null;
}
