import {describe, expect, it} from "vitest";
import {Node, ProofType, createNodeFromProof, createProof} from "@chainsafe/persistent-merkle-tree";
import {CompositeTypeAny, Type, fromHexString, isCompositeType, toHexString} from "@chainsafe/ssz";
import {
  SszFixtureCase,
  SszFormat,
  expectLibraryRefusal,
  isSkippedStricterCase,
  knownDefects,
  sszFixtures,
} from "./ssz_fixtures.js";
import {DescriptorError, sszTypeFromDescriptor} from "./ssz_types.js";

type PathStep = string | number | {field?: string; position?: number; mixin?: string};

/** @chainsafe/ssz paths name fields and positions only; a mixed-in word has no spelling. */
function toJsonPath(steps: PathStep[]): (string | number)[] {
  return steps.map((step) => {
    if (typeof step !== "object") return step;
    if (step.field !== undefined) return step.field;
    if (step.position !== undefined) return step.position;
    throw new DescriptorError(`No @chainsafe/ssz path step for ${JSON.stringify(step)}`);
  });
}

function compositeType(testCase: SszFixtureCase): CompositeTypeAny {
  const type: Type<unknown> = sszTypeFromDescriptor(testCase.typeDescriptor);
  if (!isCompositeType(type)) throw new DescriptorError(`Not a composite type: ${type.typeName}`);
  return type;
}

function gindexOf(type: CompositeTypeAny, steps: PathStep[]): bigint {
  return type.getPathInfo(toJsonPath(steps)).gindex;
}

/** Decodes the case's subject into a tree rooted at the fixture's `root`. */
function loadTree(type: CompositeTypeAny, testCase: SszFixtureCase): Node {
  const node = type.value_toTree(type.deserialize(fromHexString(testCase.serialized as string)));
  expect(toHexString(node.root), "tree root").toBe(testCase.root);
  return node;
}

function hexNodes(nodes: Uint8Array[]): string[] {
  return nodes.map((node) => toHexString(node));
}

// Cases @chainsafe/ssz cannot pass:
// - getPathInfo gives gindex 1 for a position inside a byte or bit array,
// - it does not descend into a compatible union,
// - it has no spelling for a mixed-in word (`__len__`, `__active_fields__`, `__selector__`),
// - it does not bound a position or require it to be a number,
// - createNodeFromSingleProof ignores witnesses beyond the ones the gindex needs.
const libraryDefects: Record<"ssz_gindex" | "proof" | "multiproof", string[]> = {
  ssz_gindex: [
    "gindex/bit_list/capacity_rounds_up_to_whole_chunks",
    "gindex/bit_list/first_bit_of_the_second_chunk",
    "gindex/bit_list/last_bit_of_the_first_chunk",
    "byte_array_index/bit_vector/bit_in_the_second_chunk",
    "byte_array_index/bit_vector/first_bit_of_the_second_chunk",
    "byte_array_index/bit_vector/last_bit_of_the_first_chunk",
    "gindex/bit_vector/capacity_rounds_up_to_whole_chunks",
    "byte_array_index/byte_list/byte_in_the_fourth_chunk",
    "gindex/byte_list/capacity_rounds_up_to_whole_chunks",
    "byte_array_index/byte_vector/byte_in_the_second_chunk",
    "byte_array_index/byte_vector/last_byte",
    "gindex/byte_vector/capacity_rounds_up_to_whole_chunks",
    "gindex/compatible_union/option_root",
    "gindex/compatible_union/private_field_of_an_option",
    "gindex/compatible_union/shared_field_under_the_first_option",
    "gindex/compatible_union/shared_field_under_the_second_option",
    "stability/compatible_union/tag_under_the_first_option",
    "stability/compatible_union/tag_under_the_second_option",
    "byte_array_index/byte_list/byte_count",
    "gindex/list/element_count",
    "gindex/progressive_container/field_layout",
    "gindex/refused/into_the_type_selector",
    "gindex/refused/into_the_element_count",
    "gindex/refused/into_the_field_layout",
    "gindex/refused/a_mixin_the_shape_lacks",
    "gindex/refused/before_the_first_position",
    "gindex/refused/past_the_declared_capacity",
    "byte_array_index/refused/string_position_in_a_bit_vector",
    "gindex/refused/no_such_option",
    "byte_array_index/refused/string_selector_in_a_union",
  ],
  proof: [
    "proof/bit_list/packed_bit",
    "byte_array_index/proof/byte_of_a_byte_list",
    "byte_array_index/proof/byte_of_a_byte_vector",
    "progressive_path/progressive_bit_list/first_bit",
    "progressive_path/progressive_bit_list/first_bit_of_the_second_level",
    "absence/compatible_union/invalid/vacant_position_has_no_interior",
    "absence/compatible_union/declared_composite_has_an_interior",
    "absence/compatible_union/shared_position_holds_the_value",
    "absence/compatible_union/vacant_position_reads_zero",
    "proof/compatible_union/option_field",
    "byte_array_index/proof/byte_count_of_a_byte_list",
    "absence/compatible_union/selector_mixin",
    "proof/list/length_mixin",
    "progressive_path/progressive_bit_list/element_count",
    "progressive_path/progressive_container/field_layout",
    "proof/container/invalid/long_branch",
  ],
  multiproof: ["multiproof/list/element_and_length"],
};

/** The cases of `format` this runner can pass; the rest are registered as skipped. */
function runnable(format: SszFormat & keyof typeof libraryDefects): ReturnType<typeof sszFixtures> {
  const defects = knownDefects(format, libraryDefects[format]);
  const cases: ReturnType<typeof sszFixtures> = [];
  for (const fixture of sszFixtures(format)) {
    if (defects.has(fixture.entry.id) || isSkippedStricterCase(fixture.entry, fixture.testCase)) {
      it.skip(fixture.entry.id, () => {});
    } else {
      cases.push(fixture);
    }
  }
  return cases;
}

describe("ssz_gindex", () => {
  for (const {entry, testCase} of runnable("ssz_gindex")) {
    it(entry.id, () => {
      const type = compositeType(testCase);
      const path = testCase.path as PathStep[];
      if (!testCase.valid) {
        expectLibraryRefusal(() => gindexOf(type, path), entry.id);
        return;
      }
      expect(gindexOf(type, path).toString()).toBe(testCase.gindex);
    });
  }
});

describe("proof", () => {
  for (const {entry, testCase} of runnable("proof")) {
    it(entry.id, () => {
      const type = compositeType(testCase);
      const node = loadTree(type, testCase);
      const gindex = gindexOf(type, testCase.path as PathStep[]);
      expect(gindex.toString(), "index").toBe(testCase.index);

      if (testCase.leaf === undefined) {
        // No leaf: the value's tree holds no node at the index, so reading one must fail.
        expect(testCase.valid).toBe(false);
        expect(() => createProof(node, {type: ProofType.single, gindex}), `${entry.id}: read a node`).toThrow();
        return;
      }
      const leaf = fromHexString(testCase.leaf as string);
      const witnesses = (testCase.branch as string[]).map((hex) => fromHexString(hex));
      const rebuild = (): string =>
        toHexString(createNodeFromProof({type: ProofType.single, gindex, leaf, witnesses}).root);
      if (!testCase.valid) {
        expectRebuildRefused(rebuild, testCase.root as string, entry.id);
        return;
      }
      const proof = createProof(node, {type: ProofType.single, gindex});
      if (proof.type !== ProofType.single) throw Error("Expected a single proof");
      expect(toHexString(proof.leaf), "leaf").toBe(testCase.leaf);
      expect(hexNodes(proof.witnesses), "branch").toEqual(testCase.branch);
      expect(rebuild(), "rebuilt root").toBe(testCase.root);
    });
  }
});

describe("multiproof", () => {
  for (const {entry, testCase} of runnable("multiproof")) {
    it(entry.id, () => {
      const type = compositeType(testCase);
      const node = loadTree(type, testCase);
      const gindices = (testCase.paths as PathStep[][]).map((steps) => gindexOf(type, steps));
      expect(gindices.map(String), "indices").toEqual(testCase.indices);

      const leaves = (testCase.leaves as string[]).map((hex) => fromHexString(hex));
      const witnesses = (testCase.proof as string[]).map((hex) => fromHexString(hex));
      const rebuild = (): string =>
        toHexString(createNodeFromProof({type: ProofType.multi, leaves, witnesses, gindices}).root);
      if (!testCase.valid) {
        expectRebuildRefused(rebuild, testCase.root as string, entry.id);
        return;
      }
      const proof = createProof(node, {type: ProofType.multi, gindices});
      if (proof.type !== ProofType.multi) throw Error("Expected a multiproof");
      // Leaves come back ordered by descending gindex rather than in request order.
      const leafByGindex = new Map(proof.gindices.map((gindex, i) => [gindex, toHexString(proof.leaves[i])]));
      expect(
        gindices.map((gindex) => leafByGindex.get(gindex)),
        "leaves"
      ).toEqual(testCase.leaves);
      expect(hexNodes(proof.witnesses), "proof").toEqual(testCase.proof);
      expect(rebuild(), "rebuilt root").toBe(testCase.root);
    });
  }
});

/** A rebuilt root that disagrees with the fixture root is a refusal, as is an error. */
function expectRebuildRefused(rebuild: () => string, root: string, id: string): void {
  let rebuilt: string;
  try {
    rebuilt = rebuild();
  } catch {
    return;
  }
  expect(rebuilt, `${id}: rebuilt the fixture root`).not.toBe(root);
}
