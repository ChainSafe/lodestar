// biome-ignore-all lint/correctness/useImportExtensions: imports root .mjs scripts directly
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {describe, expect, it} from "vitest";
import {withPresetBuildLock} from "../../../../bindings/scripts/build-preset.mjs";
import {
  checkBindingsExports,
  extractDtsValueExports,
  extractJsExports,
} from "../../../../scripts/assert_bindings_exports.mjs";
import {checkMetricNaming, lintMetricSource} from "../../../../scripts/assert_metrics_naming.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");

describe("repo enforcement checks", () => {
  describe("assert_metrics_naming", () => {
    it("accepts valid Prometheus names and unitless property identifiers", () => {
      const src = `
        export function getMetrics(register: unknown) {
          return {
            blockProcessDuration: register.histogram({
              name: "lodestar_block_process_duration_seconds",
              help: "Block processing time in seconds",
              buckets: [0.1, 1],
            }),
            blocksProcessed: register.counter({
              name: "lodestar_blocks_processed_total",
              help: "Total blocks processed",
            }),
          };
        }
      `;
      const {violations} = lintMetricSource("sample.ts", src);
      expect(violations).toEqual([]);
    });

    it("rejects non-seconds time units, uppercase names, counters without _total, and Sec property suffixes", () => {
      const src = `
        export function getMetrics(register: unknown) {
          return {
            latencySec: register.histogram({
              name: "lodestar_latency_ms",
              help: "Latency",
              buckets: [1, 10],
            }),
            badCase: register.gauge({
              name: "lodestar_badCase_bytes",
              help: "Bad case",
            }),
            badCounter: register.counter({
              name: "lodestar_events_count",
              help: "Missing _total",
            }),
          };
        }
      `;
      const {violations} = lintMetricSource("bad.ts", src);
      expect(violations).toHaveLength(4);
      expect(violations.some((v) => v.includes('must not use a "Sec" unit suffix'))).toBe(true);
      expect(violations.some((v) => v.includes('must use "_seconds"'))).toBe(true);
      expect(violations.some((v) => v.includes("must be lowercase snake_case"))).toBe(true);
      expect(violations.some((v) => v.includes('must end with "_total"'))).toBe(true);
    });

    it("passes across the current repository", () => {
      expect(checkMetricNaming(REPO_ROOT)).toEqual([]);
    });
  });

  describe("assert_bindings_exports", () => {
    it("extracts JS value exports and ignores type-only .d.ts exports", () => {
      const js = `
        export const A = 1;
        export async function fn() {}
        export class Foo {}
        const b = 2;
        export {b as B};
      `;
      const dts = `
        export interface OnlyType { x: number; }
        export type Alias = string;
        export declare const A: number;
        export declare function fn(): Promise<void>;
        export declare class Foo {}
        export declare const B: number;
      `;
      expect([...extractJsExports("m.js", js)].sort()).toEqual(["A", "B", "Foo", "fn"]);
      expect([...extractDtsValueExports("m.d.ts", dts)].sort()).toEqual(["A", "B", "Foo", "fn"]);
    });

    it("detects wrapper/declaration drift and unwired files", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bindings-sync-test-"));
      try {
        fs.mkdirSync(path.join(tmpDir, "src"));
        fs.writeFileSync(
          path.join(tmpDir, "package.json"),
          JSON.stringify({
            exports: {
              "./mod": {import: "./src/mod.js", types: "./src/mod.d.ts"},
            },
          })
        );
        fs.writeFileSync(path.join(tmpDir, "src/mod.js"), "export const a = 1;\nexport const extraJs = 2;\n");
        fs.writeFileSync(
          path.join(tmpDir, "src/mod.d.ts"),
          "export declare const a: number;\nexport declare const extraDts: number;\n"
        );
        fs.writeFileSync(path.join(tmpDir, "src/orphan.js"), "export const x = 1;\n");

        const violations = checkBindingsExports(tmpDir);
        expect(violations).toHaveLength(3);
        expect(violations.some((v) => v.includes('missing declaration for JS export "extraJs"'))).toBe(true);
        expect(violations.some((v) => v.includes('missing runtime export "extraDts"'))).toBe(true);
        expect(violations.some((v) => v.includes("orphan.js"))).toBe(true);
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it("passes across the current bindings package", () => {
      expect(checkBindingsExports(path.join(REPO_ROOT, "bindings"))).toEqual([]);
    });
  });

  describe("build-preset lock guard", () => {
    it("rejects concurrent preset builds and cleans up after completion", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "preset-lock-test-"));
      const lockPath = path.join(tmpDir, ".preset-build.lock");
      try {
        const result = withPresetBuildLock(lockPath, "mainnet", () => {
          expect(() => withPresetBuildLock(lockPath, "minimal", () => "nope")).toThrow(
            /Native preset build already running \(preset=mainnet/
          );
          return "ok";
        });
        expect(result).toBe("ok");
        expect(fs.existsSync(lockPath)).toBe(false);
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });

    it("recovers a stale lock left by a dead process", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "preset-lock-stale-"));
      const lockPath = path.join(tmpDir, ".preset-build.lock");
      try {
        fs.writeFileSync(lockPath, JSON.stringify({pid: 999999, preset: "gnosis", startedAt: "2020-01-01T00:00:00Z"}));
        const result = withPresetBuildLock(lockPath, "mainnet", () => "recovered");
        expect(result).toBe("recovered");
        expect(fs.existsSync(lockPath)).toBe(false);
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    });
  });

  describe("agent instructions hygiene", () => {
    it("keeps root AGENTS.md concise, em-dash free, and linked from CLAUDE.md", () => {
      const agentsMd = fs.readFileSync(path.join(REPO_ROOT, "AGENTS.md"), "utf8");
      const claudeMd = fs.readFileSync(path.join(REPO_ROOT, "CLAUDE.md"), "utf8").trim();

      expect(claudeMd).toBe("@AGENTS.md");
      expect(Buffer.byteLength(agentsMd, "utf8")).toBeLessThanOrEqual(2048);
      expect(agentsMd.includes("\u2014")).toBe(false);
    });
  });
});
