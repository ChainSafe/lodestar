import fs from "node:fs";
import path from "node:path";
import {it} from "vitest";
import {sszSpecTests} from "../specTestVersioning.js";
import {SszTypeDescriptor} from "./ssz_types.js";

type SszFormat = "ssz" | "ssz_json" | "ssz_gindex" | "proof" | "multiproof" | "ssz_type_rejection";

export type SszFixture = {valid: boolean; typeDescriptor: SszTypeDescriptor};

/** Fixture cases that do not fit `@chainsafe/ssz` and `@chainsafe/persistent-merkle-tree`, by reason. */
const skips: Record<string, string[]> = {
  "list types reject a zero limit": [
    "zero_capacity/bitlist0/invalid/one_bit",
    "zero_capacity/bitlist0/delimiter_only",
    "zero_capacity/bytelist0/empty",
    "zero_capacity/uint64_list0/empty",
  ],
  "no byte type apart from uint8, whose JSON is decimal": ["byte/max", "json/byte", "json/byte/invalid/no_hex_prefix"],
  "fromJson is lenient": [
    "json_refusal/bit_list/invalid/no_hex_prefix",
    "json_refusal/byte_vector/invalid/not_hex_digits",
    "json_refusal/uint8/invalid/above_the_width",
  ],
  "a layout is declared as booleans": [
    "illegal/progressive_container/no_layout",
    "illegal/progressive_container/layout_not_bits",
  ],
  "getPathInfo gives gindex 1 for a position inside a byte or bit array": [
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
    "proof/bit_list/packed_bit",
    "byte_array_index/proof/byte_of_a_byte_list",
    "byte_array_index/proof/byte_of_a_byte_vector",
    "progressive_path/progressive_bit_list/first_bit",
    "progressive_path/progressive_bit_list/first_bit_of_the_second_level",
  ],
  "getPathInfo does not step into a compatible union": [
    "gindex/compatible_union/option_root",
    "gindex/compatible_union/private_field_of_an_option",
    "gindex/compatible_union/shared_field_under_the_first_option",
    "gindex/compatible_union/shared_field_under_the_second_option",
    "stability/compatible_union/tag_under_the_first_option",
    "stability/compatible_union/tag_under_the_second_option",
    "absence/compatible_union/invalid/vacant_position_has_no_interior",
    "absence/compatible_union/declared_composite_has_an_interior",
    "absence/compatible_union/shared_position_holds_the_value",
    "absence/compatible_union/vacant_position_reads_zero",
    "proof/compatible_union/option_field",
    "gindex/refused/no_such_option",
    "byte_array_index/refused/string_selector_in_a_union",
  ],
  "getPathInfo has no name for a mixin": [
    "byte_array_index/byte_list/byte_count",
    "gindex/list/element_count",
    "gindex/progressive_container/field_layout",
    "gindex/refused/into_the_type_selector",
    "gindex/refused/into_the_element_count",
    "gindex/refused/into_the_field_layout",
    "gindex/refused/a_mixin_the_shape_lacks",
    "byte_array_index/proof/byte_count_of_a_byte_list",
    "absence/compatible_union/selector_mixin",
    "proof/list/length_mixin",
    "progressive_path/progressive_bit_list/element_count",
    "progressive_path/progressive_container/field_layout",
    "multiproof/list/element_and_length",
  ],
  "getPathInfo does not check positions": [
    "gindex/refused/before_the_first_position",
    "gindex/refused/past_the_declared_capacity",
    "byte_array_index/refused/string_position_in_a_bit_vector",
  ],
  "createNodeFromProof ignores extra witnesses": ["proof/container/invalid/long_branch"],
  "the fixture is stricter than the spec": [
    "json/container/invalid/undeclared_field",
    "proof/container/invalid/root_index_empty_branch",
    "proof/container/invalid/truncated_node",
    "multiproof/container/invalid/nested_index",
    "multiproof/container/invalid/repeated_index",
    "illegal/list/declares_a_length",
    "illegal/progressive_bit_list/declares_a_length",
    "illegal/progressive_list/declares_a_length",
    "illegal/vector/declares_a_limit",
  ],
};
const skipReasons = new Map(Object.entries(skips).flatMap(([reason, ids]) => ids.map((id) => [id, reason])));

const fixturesDir = path.join(sszSpecTests.outputDir, "fixtures");

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(path.join(fixturesDir, file), "utf8")) as T;
}

const index = readJson<{cases: {id: string; path: string}[]}>("index.json");

/** Registers one test per fixture case of `format`. */
export function testSszFixtures<T>(format: SszFormat, run: (fixture: SszFixture & T) => void): void {
  for (const {id, path: file} of index.cases) {
    if (!file.startsWith(`${format}/`)) continue;
    const skipReason = skipReasons.get(id);
    if (skipReason !== undefined) {
      it.skip(`${id} (${skipReason})`, () => {});
    } else {
      it(id, () => run(readJson(file)));
    }
  }
}
