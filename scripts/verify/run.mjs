import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {parseArgs} from "node:util";
import {decode, replay} from "./witness.mjs";

const [, , step, zig, wasm, native, ...args] = process.argv;
const defaultInstructions = step === "verify:extended" ? 4_000_000 : 2_000_000;
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + "\n");

function catalog() {
  const listing = spawnSync(native, [], {encoding: "utf8", timeout: 5000});
  assert.equal(listing.status, 0, listing.error?.message ?? listing.stderr);
  const [header, ...lines] = listing.stderr.trim().split("\n");
  const {preset, ...overrides} = JSON.parse(header);
  assert.match(preset, /^\w+$/, "Missing consensus preset");
  const properties = lines.map((line) => JSON.parse(line));
  const entries = [];
  for (const {name, claim, domain, cases} of properties) {
    assert.match(name, /^\w[\w.-]*$/);
    assert.match(claim, /\S/, `Missing claim for ${name}`);
    assert.match(domain, /\S/, `Missing scope for ${name}`);
    for (const c of cases) assert.match(c, /^\w[\w.-]*$/);
    assert.ok(cases.length > 0, `No reachability check for ${name}`);
    entries.push(`check:${name}`, ...cases.map((c) => `reach:${name}:${c}`));
  }
  const module = new WebAssembly.Module(readFileSync(wasm));
  const actual = WebAssembly.Module.exports(module)
    .filter((e) => e.kind === "function")
    .map((e) => e.name);
  assert.deepEqual(actual.sort(), entries.sort(), "Wasm exports disagree with the native property list");
  const allowed = ["assert", "assume", "close_scope", "i32_symbol", "i64_symbol", "open_scope_null_terminated"];
  for (const entry of WebAssembly.Module.imports(module)) {
    assert.ok(
      entry.module === "owi" && entry.kind === "function" && allowed.includes(entry.name),
      `Unexpected Wasm import ${entry.module}.${entry.name}`
    );
  }
  return {properties, preset, overrides};
}

function verifier() {
  const path = execFileSync("bash", [join(import.meta.dirname, "owi.sh")], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 600000,
  }).trim();
  const bin = resolve(path);
  const versions = execFileSync(bin, ["version"], {encoding: "utf8", timeout: 5000});
  const version = versions.match(/^owi version (.+)$/m)?.[1];
  assert.ok(version && /^z3 version /m.test(versions), "Missing Owi or Z3 version");
  // Both pinned binaries print a placeholder for the linked Z3 version.
  const solver = process.env.OWI ? "Z3 (local)" : "Z3 5.5.0.0 1dd79b74";
  return {bin, version, solver};
}

function classify({status, stdout, stderr, error}, hasModel) {
  if (error?.code === "ETIMEDOUT" || (status === 33 && stderr.includes("timeout"))) return "timeout";
  if (error) return "tool error";
  if (status === 0 && stdout.trim() === "All OK!" && !stderr && !hasModel) return "no violation";
  if (status === 13 && !stdout && hasModel) {
    const [problem, end, ...rest] = stderr.trim().split("\n");
    if (end === "owi: [ERROR] Reached problem!" && rest.length === 0) {
      if (problem === "owi: [ERROR] Assert failure") return "counterexample";
      if (problem.startsWith("owi: [ERROR] Trap: ")) return "trap";
    }
  }
  if (status === 0 || /incomplete|unknown|unsupported|unimplemented|not implemented/i.test(stderr))
    return "inconclusive";
  return "tool error";
}

function execute(ctx, property, branch) {
  const entry = branch ? `reach:${property}:${branch}` : `check:${property}`;
  const cwd = join(ctx.dir, property, branch ? `reach-${branch}` : "check");
  mkdirSync(cwd, {recursive: true});
  const flags = [
    "wasm",
    "sym",
    resolve(wasm),
    `--entry-point=${entry}`,
    "--solver=Z3",
    "-w1",
    "--seed=0",
    "--exploration=fifo",
    "--model-format=json",
    "--model-out-file=model.json",
    "--workspace=.",
    "--no-assert-failure-expression-printing",
    "--color=never",
    "--verbosity=warning",
    `--timeout-instr=${ctx.instructions}`,
  ];
  // Owi prefixes diagnostics with argv[0], even when the cache names the binary by revision.
  const result = spawnSync(ctx.bin, flags, {
    cwd,
    argv0: "owi",
    // A larger OCaml minor heap reduces variation in which satisfying input Owi returns.
    env: {...process.env, OCAMLRUNPARAM: "s=4M"},
    encoding: "utf8",
    timeout: ctx.timeout,
    killSignal: "SIGKILL",
  });
  const model = join(cwd, "model.json");
  const status = classify(result, existsSync(model));
  const log =
    [result.stdout, result.stderr, result.error?.message, result.signal].filter(Boolean).join("\n").trim() ||
    `Owi exited ${result.status} without a diagnostic`;
  writeFileSync(join(cwd, "owi.log"), `owi ${flags.join(" ")}\nexit=${result.status}\n${log}\n`);
  if (status === "no violation") {
    return branch ? {status: "unreachable", detail: `No witness for ${branch}`} : {status};
  }
  if (status !== "counterexample" && status !== "trap") return {status, detail: log};

  const witness = {
    ...decode(property, readJson(model), status === "trap"),
    preset: ctx.preset,
    overrides: ctx.overrides,
  };
  const file = join(cwd, "witness.json");
  writeJson(file, witness);
  const {matched, detail} = replay(native, witness);
  writeFileSync(join(cwd, "native.log"), detail + "\n");
  if (matched && branch && witness.outcome === `reached:${branch}`) return {status: "reached"};
  const unexpected = witness.outcome.startsWith("reached:") || witness.outcome === "failed:no assertion executed";
  const outcome = !matched ? "divergent replay" : unexpected ? "inconclusive" : status;
  return {status: outcome, detail: `${log}\n${detail}\n${ctx.command} -- --replay=${file}`};
}

function describe({claim, domain}) {
  return `  ${claim}\n  Scope  ${domain}`;
}

function verify(ctx, property) {
  const {name, cases} = property;
  const start = performance.now();
  const checks = [];
  for (const branch of [null, ...cases]) {
    try {
      const result = execute(ctx, name, branch);
      checks.push({branch, ...result});
      if (result.status !== (branch ? "reached" : "no violation")) break;
    } catch (error) {
      checks.push({branch, status: "tool error", detail: error.message});
      break;
    }
  }
  const last = checks.at(-1);
  const status = checks.length === cases.length + 1 && last.status === "reached" ? "verified" : last.status;
  const seconds = ((performance.now() - start) / 1000).toFixed(2);
  const limit = ctx.instructions === defaultInstructions ? "" : ` --timeout-instr=${ctx.instructions}`;
  const rerun = `${ctx.command} -- --filter=${name}${limit}`;
  console.log(`${status}  ${name}  ${seconds}s\n${describe(property)}\n  ${rerun}`);
  if (status !== "verified") console.error(last.detail);
  return {...property, status, seconds, rerun, checks};
}

async function main() {
  const {values} = parseArgs({
    args,
    options: {
      list: {type: "boolean"},
      filter: {type: "string"},
      replay: {type: "string"},
      "timeout-instr": {type: "string"},
    },
  });
  const {properties: all, preset, overrides} = catalog();
  if (values.replay !== undefined) {
    assert.equal(Object.keys(values).length, 1, "Replay takes only a witness file");
    const witness = readJson(values.replay);
    assert.equal(witness.preset, preset, "Replay requires the same consensus preset as verification");
    assert.deepEqual(witness.overrides ?? {}, overrides, "Replay requires the same build options as verification");
    const property = all.find(({name}) => name === witness.property);
    assert.ok(property, `Unknown property ${witness.property}`);
    const {matched, detail} = replay(native, witness);
    const outcome = witness.outcome === "trap" ? "reproduced trap category" : "reproduced";
    console.log(`${property.name}  ${matched ? outcome : "divergent replay"}\n${describe(property)}\n${detail}`);
    return matched;
  }
  const exact = all.find(({name}) => name === values.filter);
  const properties = exact ? [exact] : all.filter(({name}) => name.includes(values.filter ?? ""));
  assert.ok(properties.length && values.filter !== "", "Empty property selection");
  if (values.list) {
    for (const property of properties) {
      console.log(`${property.name}\n${describe(property)}\n  Cases  ${property.cases.join(", ")}`);
    }
    return true;
  }
  const instructions = Number(values["timeout-instr"] ?? defaultInstructions);
  assert.ok(Number.isSafeInteger(instructions) && instructions > 0, "Expected a positive instruction limit");
  const {bin, version, solver} = verifier();
  mkdirSync("zig-out/verify", {recursive: true});
  const dir = mkdtempSync("zig-out/verify/run-");
  copyFileSync(wasm, join(dir, "properties.wasm"));
  const timeout = step === "verify:extended" ? 240000 : 30000;
  const flags = Object.entries(overrides)
    .map(([key, value]) => ` -Dbuild_options.${key}=${value}`)
    .join("");
  const command = `zig build ${step}${preset === "mainnet" ? "" : ` -Dpreset=${preset}`}${flags}`;
  const ctx = {bin, dir, instructions, timeout, command, preset, overrides};
  if (step === "verify:test" && !args.length) {
    const {selfTest} = await import("./test/self-test.mjs");
    return selfTest(bin, classify, (name, branch) => execute(ctx, name, branch));
  }
  const build = `Zig ${zig} ${preset}${flags} wasm32-freestanding -O safe, replay ${process.platform}-${process.arch} -O debug, Owi ${version}, ${solver}`;
  console.log(`${build}\nEvidence in ${dir}`);
  const results = properties.map((property) => verify(ctx, property));
  writeJson(join(dir, "report.json"), {build, preset, overrides, instructions, timeoutMs: timeout, results});
  const count = results.filter((r) => r.status === "verified").length;
  console.log(`${count}/${properties.length} verified`);
  return count === properties.length;
}

try {
  if (!(await main())) process.exitCode = 1;
} catch (error) {
  console.error(`Verification error: ${error.message}`);
  process.exitCode = 1;
}
