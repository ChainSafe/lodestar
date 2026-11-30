import {describe, it} from "vitest";
import {expectLibraryRefusal, isSkippedStricterCase, knownDefects, sszFixtures} from "./ssz_fixtures.js";
import {sszTypeFromDescriptor} from "./ssz_types.js";

// The layout is taken as booleans, so neither a missing layout nor a layout bit of 2 can be declared.
const unrepresentable = knownDefects(
  "ssz_type_rejection",
  ["illegal/progressive_container/no_layout", "illegal/progressive_container/layout_not_bits"],
  (testCase) => testCase.typeDescriptor.kind === "ProgressiveContainer"
);

describe("ssz_type_rejection", () => {
  for (const {entry, testCase} of sszFixtures("ssz_type_rejection")) {
    if (unrepresentable.has(entry.id) || isSkippedStricterCase(entry, testCase)) {
      it.skip(entry.id, () => {});
      continue;
    }
    it(entry.id, () => {
      expectLibraryRefusal(() => sszTypeFromDescriptor(testCase.typeDescriptor), entry.id);
    });
  }
});
