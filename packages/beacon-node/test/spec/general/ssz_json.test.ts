import {describe, expect, it} from "vitest";
import {fromHexString, toHexString} from "@chainsafe/ssz";
import {expectLibraryRefusal, isSkippedStricterCase, knownDefects, sszFixtures} from "./ssz_fixtures.js";
import {sszTypeFromDescriptor} from "./ssz_types.js";

// @chainsafe/ssz fromJson accepts a bitlist without 0x, a non-hex digit, and a uint8 above 255.
const lenientParser = knownDefects(
  "ssz_json",
  [
    "json_refusal/bit_list/invalid/no_hex_prefix",
    "json_refusal/byte_vector/invalid/not_hex_digits",
    "json_refusal/uint8/invalid/above_the_width",
  ],
  (testCase) => !testCase.valid
);

// @chainsafe/ssz has no byte type apart from uint8, whose JSON is decimal.
const standaloneByte = knownDefects(
  "ssz_json",
  ["json/byte", "json/byte/invalid/no_hex_prefix"],
  (testCase) => testCase.typeDescriptor.kind === "Byte"
);

describe("ssz_json", () => {
  for (const {entry, testCase} of sszFixtures("ssz_json")) {
    if (lenientParser.has(entry.id) || standaloneByte.has(entry.id) || isSkippedStricterCase(entry, testCase)) {
      it.skip(entry.id, () => {});
      continue;
    }
    it(entry.id, () => {
      const type = sszTypeFromDescriptor(testCase.typeDescriptor);
      if (!testCase.valid) {
        expectLibraryRefusal(() => type.fromJson(testCase.document), entry.id);
        return;
      }
      const value = type.fromJson(testCase.document);
      expect(type.toJson(value), `${entry.id}: written JSON`).toEqual(testCase.document);
      expect(toHexString(type.serialize(value)), `${entry.id}: serialized`).toBe(testCase.serialized);
      expect(type.equals(type.deserialize(fromHexString(testCase.serialized as string)), value)).toBe(true);
    });
  }
});
