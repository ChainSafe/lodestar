import fs from "node:fs";
import path from "node:path";
import {sszSpecTests} from "../specTestVersioning.js";
import {DescriptorError, SszTypeDescriptor} from "./ssz_types.js";

export type SszFormat = "ssz" | "ssz_json" | "ssz_gindex" | "proof" | "multiproof" | "ssz_type_rejection";

export type SszIndexEntry = {id: string; path: string; kind: string; valid: boolean};

/** The envelope fields every format shares; each runner reads the rest of its own format. */
export type SszFixtureCase = {
  valid: boolean;
  typeDescriptor: SszTypeDescriptor;
  stricterThanSpec?: string;
  rejectionReason?: string;
  [field: string]: unknown;
};

const formats: SszFormat[] = ["ssz", "ssz_json", "ssz_gindex", "proof", "multiproof", "ssz_type_rejection"];

/**
 * A `stricterThanSpec` case refuses an input the spec admits, so it is skipped: a proof of index 1
 * with an empty branch, or a proof with a 31-byte branch node, both of which merkle-proofs.md
 * verifies; a repeated or nested multiproof index, which merkle-proofs.md admits; a progressive list
 * declaring limit 0, though EIP-7916 gives progressive shapes no capacity; a list position spelled
 * as a string, which `get_generalized_index` reads with `int()`; an undeclared JSON field, which a
 * parser may ignore; and a descriptor carrying a surplus or negative capacity, which is a descriptor
 * hygiene rule rather than an SSZ type rule. Each case's `stricterThanSpec` note says what the spec
 * does instead. The cases below run anyway because @chainsafe/ssz refuses them too: a declared
 * progressive limit, which the library enforces, and an empty multiproof request, which a
 * spec-faithful verifier also fails for want of a root. The count is pinned so a new release's
 * stricter cases get reviewed rather than skipped.
 */
const stricterCasesRun = new Set([
  "progressive_limit/bitlist4/invalid/past_the_bound",
  "progressive_limit/uint64_list3/invalid/past_the_bound",
  "progressive_limit/variable_list2/invalid/past_the_bound",
  "multiproof/container/invalid/empty_request",
]);
const stricterCasesSkipped = 12;

const fixturesDir = path.join(sszSpecTests.outputDir, "fixtures");
const index = JSON.parse(fs.readFileSync(path.join(fixturesDir, "index.json"), "utf8")) as {cases: SszIndexEntry[]};
const manifest = JSON.parse(fs.readFileSync(path.join(fixturesDir, "manifest.json"), "utf8")) as {caseCount: number};
// Every file but index.json and manifest.json is one case.
const fileCount = fs
  .readdirSync(fixturesDir, {recursive: true})
  .filter((file) => String(file).endsWith(".json")).length;
if (index.cases.length !== manifest.caseCount || fileCount !== manifest.caseCount + 2) {
  throw Error(
    `SSZ fixtures incomplete: manifest ${manifest.caseCount}, index ${index.cases.length}, files ${fileCount}`
  );
}

const fixtures = index.cases.map((entry) => {
  const format = entry.path.slice(0, entry.path.indexOf("/")) as SszFormat;
  if (!formats.includes(format)) throw Error(`Unknown SSZ fixture format in ${entry.path}`);
  const testCase = JSON.parse(fs.readFileSync(path.join(fixturesDir, entry.path), "utf8")) as SszFixtureCase;
  if (testCase.valid !== entry.valid) throw Error(`SSZ index disagrees with ${entry.path}`);
  return {format, entry, testCase};
});

const stricter = fixtures.filter(({testCase}) => testCase.stricterThanSpec !== undefined);
const stricterSkipped = stricter.filter(({entry}) => !stricterCasesRun.has(entry.id)).length;
if (stricterSkipped !== stricterCasesSkipped || stricter.length - stricterSkipped !== stricterCasesRun.size) {
  throw Error(`Expected ${stricterCasesSkipped} stricterThanSpec cases to skip, found ${stricterSkipped}`);
}

/** Whether the case refuses an input the spec admits, and is skipped for it. */
export function isSkippedStricterCase(entry: SszIndexEntry, testCase: SszFixtureCase): boolean {
  return testCase.stricterThanSpec !== undefined && !stricterCasesRun.has(entry.id);
}

/** The cases of one format, each listed once in index.json. */
export function sszFixtures(format: SszFormat): {entry: SszIndexEntry; testCase: SszFixtureCase}[] {
  return fixtures.filter((fixture) => fixture.format === format);
}

/**
 * Checks a known-defect list against the cases it names, so it cannot go stale: every id must be a
 * case of `format`, and `stillApplies` must hold for it.
 */
export function knownDefects(
  format: SszFormat,
  ids: string[],
  stillApplies: (testCase: SszFixtureCase) => boolean = () => true
): Set<string> {
  for (const id of ids) {
    const fixture = sszFixtures(format).find(({entry}) => entry.id === id);
    if (fixture === undefined || !stillApplies(fixture.testCase)) {
      throw Error(`Known-defect SSZ case not in fixtures or no longer applies: ${format}/${id}`);
    }
  }
  return new Set(ids);
}

/** Fails unless `run` throws an error raised by the library rather than by this harness. */
export function expectLibraryRefusal(run: () => unknown, message: string): void {
  try {
    run();
  } catch (error) {
    if (error instanceof DescriptorError)
      throw Error(`${message}: the harness refused, not the library: ${error.message}`);
    return;
  }
  throw Error(`${message}: accepted`);
}
