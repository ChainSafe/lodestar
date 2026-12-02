import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

// Set to keep the downloads outside the checkout and share them between checkouts.
// build.zig reads the same variable for the Zig downloaders and tests.
const testDataDir = process.env.LODESTAR_TEST_DATA_DIR;

/** Where `zig build run:download_spec_tests` extracts every fixture archive. */
export const specFixturesDir = testDataDir
  ? path.resolve(repoRoot, testDataDir, "spec_tests")
  : path.join(repoRoot, "test/spec/spec_tests");

/** Where `zig build run:download_era_files` puts the era files. */
export const eraFilesDir = testDataDir
  ? path.resolve(repoRoot, testDataDir, "era")
  : path.join(repoRoot, "fixtures/era");

// Written by the nightly downloader to point the consensus spec tests at an unreleased
// consensus-specs run. `zig build run:download_spec_tests` removes it.
const nightlyMarkerFile = path.join(repoRoot, "test/spec/nightly.txt");

export type SpecFixtureVersions = {consensus: string; ssz: string; bls: string; interchange: string};

/** Fixture tags pinned under `spec_test_options` in build.zig.zon, shared with the Zig spec tests. */
export function pinnedSpecFixtureVersions(): SpecFixtureVersions {
  const zon = readBuildZon();
  return {
    consensus: zonOptionDefault(zon, "spec_test_version"),
    ssz: zonOptionDefault(zon, "ssz_spec_test_version"),
    bls: zonOptionDefault(zon, "bls_spec_test_version"),
    interchange: zonOptionDefault(zon, "interchange_spec_test_version"),
  };
}

/** Paths of the era files listed under `download_era_options` in build.zig.zon. */
export function eraFilePaths(): string[] {
  const match = readBuildZon().match(/\.era_files = \.\{[^{}]*\.default = \.\{([^}]+)\}/);
  if (!match) throw new Error("Option era_files not found in build.zig.zon");
  return [...match[1].matchAll(/"([^"]+)"/g)].map(([, name]) => path.join(eraFilesDir, name));
}

function readBuildZon(): string {
  return fs.readFileSync(path.join(repoRoot, "build.zig.zon"), "utf8");
}

function zonOptionDefault(zon: string, option: string): string {
  const match = zon.match(new RegExp(`\\.${option} = \\.\\{[^}]*\\.default = "([^"]+)"`));
  if (!match) throw new Error(`Option ${option} not found in build.zig.zon`);
  return match[1];
}

/** Consensus fixture version on disk: the last nightly download, else the pinned release. */
export function consensusSpecFixtureVersion(): string {
  if (fs.existsSync(nightlyMarkerFile)) return fs.readFileSync(nightlyMarkerFile, "utf8").trim();
  return pinnedSpecFixtureVersions().consensus;
}

/** Root of the `general`, `minimal` or `mainnet` test tree of a consensus-specs release. */
export function consensusSpecTestsDir(name: string, version = consensusSpecFixtureVersion()): string {
  return path.join(specFixturesDir, version, name, "tests", name);
}
