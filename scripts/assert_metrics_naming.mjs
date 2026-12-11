import fs from "node:fs";
import path from "node:path";
import {pathToFileURL} from "node:url";
import ts from "@typescript/typescript6";

const PROMETHEUS_NAME_RE = /^[a-z][a-z0-9_]*$/;
const FORBIDDEN_TIME_SUFFIX_RE = /_(?:ms|msec|millis|milliseconds|sec|secs|minutes|hours)$/;
const METRIC_CREATOR_METHODS = new Set(["gauge", "histogram", "counter", "avgMinMax", "static"]);

// Frozen legacy allowlists. Entries are checked for staleness so fixed legacy
// metrics must be removed rather than lingering as blanket exemptions.
const LEGACY_UPPERCASE_METRICS = new Set([
  "beacon_engine_getBlobsV2_buffer_preallocation_duration_seconds",
  "beacon_engine_getBlobsV2_requests_total",
  "beacon_engine_getBlobsV2_responses_total",
  "beacon_engine_getBlobsV2_request_duration_seconds",
]);

const LEGACY_COUNTERS_WITHOUT_TOTAL = new Set([
  "lodestar_bls_thread_pool_time_seconds_sum",
  "lodestar_bls_thread_pool_success_jobs_signature_sets_count",
  "lodestar_bls_thread_pool_error_jobs_signature_sets_count",
  "lodestar_gossip_sync_committee_equivocation_count",
  "lodestar_gossip_sync_committee_equivocation_to_head_count",
  "lodestar_data_column_sidecars_reconstruction_result",
  "lodestar_data_column_sidecar_already_added",
  "lodestar_data_columns_missing_custody_columns_count",
  "lodestar_cp_state_cache_state_reload_validators_serialize_alloc_count",
  "lodestar_cp_state_cache_state_reload_shuffling_cache_miss_count",
  "lodestar_discv5_decode_enr_attempt_count",
  "lodestar_discv5_decode_enr_error_count",
]);

function getMetricCreatorMethod(node) {
  if (!ts.isCallExpression(node)) return null;
  const expr = node.expression;
  if (!ts.isPropertyAccessExpression(expr)) return null;
  const method = expr.name.text;
  if (!METRIC_CREATOR_METHODS.has(method)) return null;
  return method;
}

function getPropertyNameText(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function getStringProperty(objLiteral, key) {
  for (const prop of objLiteral.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    if (getPropertyNameText(prop.name) !== key) continue;
    if (ts.isStringLiteral(prop.initializer) || ts.isNoSubstitutionTemplateLiteral(prop.initializer)) {
      return {value: prop.initializer.text, node: prop.initializer};
    }
  }
  return null;
}

/**
 * Lint a single TypeScript source file for Prometheus metric naming conventions.
 * Returns violations and sets of observed legacy-allowlisted metric names.
 */
export function lintMetricSource(filePath, sourceText) {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations = [];
  const seenLegacyUppercase = new Set();
  const seenLegacyCounters = new Set();

  function lineOf(node) {
    return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  }

  function visit(node) {
    // Check property names assigned metric creator calls: disallow `Sec` unit suffix on code identifiers
    if (ts.isPropertyAssignment(node) && node.initializer) {
      const method = getMetricCreatorMethod(node.initializer);
      const propName = getPropertyNameText(node.name);
      if (method && propName && /[a-z0-9]Sec$/.test(propName)) {
        violations.push(
          `${filePath}:${lineOf(node.name)}: metric property "${propName}" must not use a "Sec" unit suffix`
        );
      }
    }

    const method = getMetricCreatorMethod(node);
    if (method && node.arguments.length > 0 && ts.isObjectLiteralExpression(node.arguments[0])) {
      const nameProp = getStringProperty(node.arguments[0], "name");
      const helpProp = getStringProperty(node.arguments[0], "help");
      // Require both `name` and `help` string literals so we only lint Prometheus metric registrations
      if (nameProp && helpProp) {
        const metricName = nameProp.value;
        const line = lineOf(nameProp.node);

        if (FORBIDDEN_TIME_SUFFIX_RE.test(metricName)) {
          violations.push(
            `${filePath}:${line}: metric "${metricName}" uses a non-seconds time unit suffix; time metrics must use "_seconds"`
          );
        }

        if (!PROMETHEUS_NAME_RE.test(metricName)) {
          if (LEGACY_UPPERCASE_METRICS.has(metricName)) {
            seenLegacyUppercase.add(metricName);
          } else {
            violations.push(
              `${filePath}:${line}: metric "${metricName}" must be lowercase snake_case matching /^[a-z][a-z0-9_]*$/`
            );
          }
        }

        if (method === "counter" && !metricName.endsWith("_total")) {
          if (LEGACY_COUNTERS_WITHOUT_TOTAL.has(metricName)) {
            seenLegacyCounters.add(metricName);
          } else {
            violations.push(`${filePath}:${line}: counter metric "${metricName}" must end with "_total"`);
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return {violations, seenLegacyUppercase, seenLegacyCounters};
}

function walkTsFiles(dir, results = []) {
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    if (entry.name === "node_modules" || entry.name === "lib" || entry.name === "test") continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(fullPath, results);
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      results.push(fullPath);
    }
  }
  return results;
}

export function checkMetricNaming(rootDir) {
  const packagesDir = path.join(rootDir, "packages");
  const files = walkTsFiles(packagesDir);
  const violations = [];
  const seenLegacyUppercase = new Set();
  const seenLegacyCounters = new Set();

  for (const filePath of files) {
    const sourceText = fs.readFileSync(filePath, "utf8");
    if (!sourceText.includes("name:")) continue;
    const relPath = path.relative(rootDir, filePath);
    const res = lintMetricSource(relPath, sourceText);
    violations.push(...res.violations);
    for (const m of res.seenLegacyUppercase) seenLegacyUppercase.add(m);
    for (const m of res.seenLegacyCounters) seenLegacyCounters.add(m);
  }

  for (const name of LEGACY_UPPERCASE_METRICS) {
    if (!seenLegacyUppercase.has(name)) {
      violations.push(`scripts/assert_metrics_naming.mjs: stale LEGACY_UPPERCASE_METRICS entry "${name}"`);
    }
  }
  for (const name of LEGACY_COUNTERS_WITHOUT_TOTAL) {
    if (!seenLegacyCounters.has(name)) {
      violations.push(`scripts/assert_metrics_naming.mjs: stale LEGACY_COUNTERS_WITHOUT_TOTAL entry "${name}"`);
    }
  }

  return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const violations = checkMetricNaming(process.cwd());
  if (violations.length > 0) {
    for (const v of violations) console.error(v);
    console.error(`\nFound ${violations.length} metric naming violation(s).`);
    process.exit(1);
  }
}
