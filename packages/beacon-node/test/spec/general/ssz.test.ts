import fs from "node:fs";
import path from "node:path";
import {describe, expect, it} from "vitest";
import {Proof, ProofType, createNodeFromProof, createProof} from "@chainsafe/persistent-merkle-tree";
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
  paths?: PathStep[][];
  indices: string[];
  leaves: string[];
  proof: string[];
};

const fixturesDir = path.join(sszSpecTests.outputDir, "fixtures");
const index = readJson<{cases: {id: string; path: string}[]}>("index.json");

const runners: Record<string, (testCase: SszFixture) => void> = {
  ssz: runSsz,
  ssz_json: runJson,
  ssz_gindex: runGindex,
  proof: runProof,
  multiproof: runMultiproof,
  ssz_type_rejection: runTypeRejection,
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
        it(id, () => run(testCase));
      }
    }
  });
}

function runSsz({typeDescriptor, valid, serialized, root, value}: SszFixture): void {
  const type = getSszSpecTestType(typeDescriptor);
  if (valid) {
    runValidSszTest(type, {root, serialized, jsonValue: value});
  } else {
    expect(() => type.deserialize(fromHexString(serialized))).toThrow();
  }
}

function runJson({typeDescriptor, valid, document, serialized}: SszFixture): void {
  const type = getSszSpecTestType(typeDescriptor);
  if (valid) {
    const value = type.fromJson(document);
    expect(type.toJson(value)).toEqual(document);
    expect(toHexString(type.serialize(value))).toBe(serialized);
  } else {
    expect(() => type.fromJson(document)).toThrow();
  }
}

function runGindex({typeDescriptor, valid, path: steps = [], gindex}: SszFixture): void {
  const type = getSszSpecTestType(typeDescriptor);
  if (valid) {
    expect(getGindex(type, steps).toString()).toBe(gindex);
  } else {
    expect(() => getGindex(type, steps)).toThrow();
  }
}

function runProof({typeDescriptor, valid, serialized, root, path: steps = [], index, leaf, branch}: SszFixture): void {
  const type = getSszSpecTestType(typeDescriptor) as CompositeTypeAny;
  const gindex = getGindex(type, steps);
  expect(gindex.toString()).toBe(index);

  const tree = type.value_toTree(type.deserialize(fromHexString(serialized)));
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
  if (valid) {
    expect(create()).toEqual(proof);
  }
  expectProof(proof, root, valid);
}

function runMultiproof({typeDescriptor, valid, root, paths = [], indices, leaves, proof}: SszFixture): void {
  const type = getSszSpecTestType(typeDescriptor);
  const gindices = paths.map((steps) => getGindex(type, steps));
  expect(gindices.map(String)).toEqual(indices);

  const multiproof = {
    type: ProofType.multi as const,
    gindices,
    leaves: leaves.map((node) => fromHexString(node)),
    witnesses: proof.map((node) => fromHexString(node)),
  };
  expectProof(multiproof, root, valid);
}

function runTypeRejection({typeDescriptor}: SszFixture): void {
  expect(() => getSszSpecTestType(typeDescriptor)).toThrow();
}

/** A valid proof rebuilds the root; an invalid one throws or rebuilds another root. */
function expectProof(proof: Proof, root: string, valid: boolean): void {
  const expectRoot = (): void => expect(toHexString(createNodeFromProof(proof).root)).toBe(root);
  if (valid) {
    expectRoot();
  } else {
    expect(expectRoot).toThrow();
  }
}

function getGindex(type: Type<unknown>, steps: PathStep[]): bigint {
  // `proof` fixtures wrap each step: {"field": "root"} or {"position": 3}.
  const jsonPath = steps.map((step) => (typeof step === "object" ? Object.values(step)[0] : step));
  return (type as CompositeTypeAny).getPathInfo(jsonPath).gindex;
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(path.join(fixturesDir, file), "utf8")) as T;
}

function getSkipReason(
  id: string,
  {typeDescriptor, stricterThanSpec, path: singlePath, paths}: SszFixture
): string | null {
  const {kind, limit, activeFields} = typeDescriptor;
  const steps = singlePath ?? paths?.flat();
  if (stricterThanSpec !== undefined) return "the fixture is stricter than the spec";
  if (kind === "Byte") return "@chainsafe/ssz has no Byte type";
  if (kind.startsWith("Progressive") && limit !== undefined) return "progressive types have no limit in the spec";
  if (limit === 0) return "@chainsafe/ssz rejects a zero limit";
  if (kind === "ProgressiveContainer" && !activeFields?.every((bit) => bit <= 1)) {
    return "@chainsafe/ssz requires active fields as booleans";
  }
  if (acceptedInvalidCases.includes(id)) return "the library accepts this invalid case";
  if (steps !== undefined) {
    if (kind === "CompatibleUnion") return "getPathInfo does not select a union option by selector";
    if (/^(Progressive)?(Bit|Byte)/.test(kind)) return "getPathInfo does not index bits or bytes";
    if (steps.some((step) => typeof step === "object" && "mixin" in step)) return "getPathInfo has no mixins";
  }
  return null;
}
