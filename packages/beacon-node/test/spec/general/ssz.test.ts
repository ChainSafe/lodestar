import {describe, expect} from "vitest";
import {Node, ProofType, createNodeFromProof, createProof} from "@chainsafe/persistent-merkle-tree";
import {CompositeTypeAny, fromHexString, isCompositeType, toHexString} from "@chainsafe/ssz";
import {runValidSszTest} from "../utils/runValidSszTest.js";
import {SszFixture, testSszFixtures} from "./ssz_fixtures.js";
import {sszTypeFromDescriptor} from "./ssz_types.js";

type PathStep = string | number | {field: string} | {position: number};
type ProofFixture = {serialized: string; root: string};

describe("ssz", () => {
  testSszFixtures<{serialized: string; value: unknown; root: string}>("ssz", (fixture) => {
    const type = sszTypeFromDescriptor(fixture.typeDescriptor);
    const serialized = fromHexString(fixture.serialized);
    if (!fixture.valid) {
      expect(() => type.deserialize(serialized)).toThrow();
      return;
    }
    expect(type.equals(type.deserialize(serialized), type.fromJson(fixture.value))).toBe(true);
    runValidSszTest(type, {root: fixture.root, serialized, jsonValue: fixture.value});
  });
});

describe("ssz_json", () => {
  testSszFixtures<{document: unknown; serialized: string}>("ssz_json", (fixture) => {
    const type = sszTypeFromDescriptor(fixture.typeDescriptor);
    if (!fixture.valid) {
      expect(() => type.fromJson(fixture.document)).toThrow();
      return;
    }
    const value = type.fromJson(fixture.document);
    expect(type.toJson(value)).toEqual(fixture.document);
    expect(toHexString(type.serialize(value))).toBe(fixture.serialized);
  });
});

describe("ssz_type_rejection", () => {
  testSszFixtures("ssz_type_rejection", (fixture) => {
    expect(() => sszTypeFromDescriptor(fixture.typeDescriptor)).toThrow();
  });
});

describe("ssz_gindex", () => {
  testSszFixtures<{path: PathStep[]; gindex: string}>("ssz_gindex", (fixture) => {
    const type = compositeType(fixture);
    if (!fixture.valid) {
      expect(() => getGindex(type, fixture.path)).toThrow();
      return;
    }
    expect(getGindex(type, fixture.path).toString()).toBe(fixture.gindex);
  });
});

describe("proof", () => {
  testSszFixtures<ProofFixture & {path: PathStep[]; index: string; leaf?: string; branch: string[]}>(
    "proof",
    (fixture) => {
      const type = compositeType(fixture);
      const node = loadTree(type, fixture);
      const gindex = getGindex(type, fixture.path);
      expect(gindex.toString()).toBe(fixture.index);

      if (fixture.leaf === undefined) {
        // The value's tree holds no node at the index.
        expect(() => createProof(node, {type: ProofType.single, gindex})).toThrow();
        return;
      }
      const proof = {
        type: ProofType.single as const,
        gindex,
        leaf: fromHexString(fixture.leaf),
        witnesses: fixture.branch.map(fromHexString),
      };
      if (!fixture.valid) {
        expectWrongRoot(() => createNodeFromProof(proof), fixture.root);
        return;
      }
      expect(createProof(node, {type: ProofType.single, gindex})).toEqual(proof);
      expect(toHexString(createNodeFromProof(proof).root)).toBe(fixture.root);
    }
  );
});

describe("multiproof", () => {
  testSszFixtures<ProofFixture & {paths: PathStep[][]; indices: string[]; leaves: string[]; proof: string[]}>(
    "multiproof",
    (fixture) => {
      const type = compositeType(fixture);
      loadTree(type, fixture);
      const gindices = fixture.paths.map((steps) => getGindex(type, steps));
      expect(gindices.map(String)).toEqual(fixture.indices);

      const leaves = fixture.leaves.map(fromHexString);
      const witnesses = fixture.proof.map(fromHexString);
      const rebuild = (): Node => createNodeFromProof({type: ProofType.multi, leaves, witnesses, gindices});
      if (!fixture.valid) {
        expectWrongRoot(rebuild, fixture.root);
        return;
      }
      expect(toHexString(rebuild().root)).toBe(fixture.root);
    }
  );
});

function compositeType(fixture: SszFixture): CompositeTypeAny {
  const type = sszTypeFromDescriptor(fixture.typeDescriptor);
  if (!isCompositeType(type)) throw Error(`Not a composite type: ${type.typeName}`);
  return type;
}

function getGindex(type: CompositeTypeAny, steps: PathStep[]): bigint {
  const jsonPath = steps.map((step) => {
    if (typeof step !== "object") return step;
    return "field" in step ? step.field : step.position;
  });
  return type.getPathInfo(jsonPath).gindex;
}

function loadTree(type: CompositeTypeAny, fixture: ProofFixture): Node {
  const node = type.value_toTree(type.deserialize(fromHexString(fixture.serialized)));
  expect(toHexString(node.root)).toBe(fixture.root);
  return node;
}

/** An invalid proof either fails to rebuild or rebuilds another root. */
function expectWrongRoot(rebuild: () => Node, root: string): void {
  let node: Node;
  try {
    node = rebuild();
  } catch {
    return;
  }
  expect(toHexString(node.root)).not.toBe(root);
}
