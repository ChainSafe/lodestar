import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {readFileSync, writeFileSync} from "node:fs";
import {dirname, join} from "node:path";
import {decode} from "../witness.mjs";

export function selfTest(bin, classify, probe) {
  function run(args, exitCode, expected, override = bin) {
    const child = spawnSync(process.execPath, [...process.argv.slice(1), ...args], {
      env: {...process.env, OWI: override},
      encoding: "utf8",
      timeout: 30000,
      killSignal: "SIGKILL",
    });
    const output = child.stdout + child.stderr;
    assert.equal(child.status, exitCode, output);
    assert.ok(output.includes(expected), output);
    console.log(`ok  ${expected}`);
    return output;
  }

  function checkResult(output, name, claim, domain) {
    assert.ok(output.includes(`\n  ${claim}\n  Scope  ${domain}\n`), output);
    const dir = output.match(/Evidence in (\S+)/)[1];
    const {results, overrides} = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
    assert.equal(results.length, 1);
    assert.equal(results[0].name, name);
    assert.equal(results[0].claim, claim);
    assert.equal(results[0].domain, domain);
    for (const [key, value] of Object.entries(overrides)) {
      assert.ok(results[0].rerun.includes(` -Dbuild_options.${key}=${value} `));
    }
    return overrides;
  }

  const claim = "Wrapping increment followed by decrement restores the original value.";
  const list = run(["--list", "--filter=good"], 0, "Cases  done", "/missing/owi");
  assert.equal(list.trim(), `good\n  ${claim}\n  Scope  all u32\n  Cases  done`);
  checkResult(run(["--filter=good"], 0, "1/1 verified"), "good", claim, "all u32");
  assert.equal(probe("bad", "done").status, "unreachable");
  console.log("ok  a failing assertion cannot witness reachability");
  const bad = run(["--filter=bad"], 1, "counterexample  bad");
  const falseClaim = "Removing the first element leaves it in place.";
  const domain = "u32 array [0, 0xfffffffe], fixed signed and unsigned boundary values";
  const overrides = checkResult(bad, "bad", falseClaim, domain);
  const file = bad.match(/--replay=(\S+)/)[1];
  const witness = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(witness.overrides, overrides);
  assert.equal(witness.outcome, "failed:intentionally unshifted");
  assert.deepEqual(
    witness.inputs.map((i) => i.value),
    ["0", "4294967294", "18446744073709551615", "-9223372036854775808", "-2"]
  );
  const replay = run([`--replay=${file}`], 0, "expected 0, got 4294967294", "/missing/owi");
  assert.ok(replay.includes(`\n  ${falseClaim}\n  Scope  ${domain}\n`), replay);
  console.log("ok  claim and scope in listing, results, reports and replay");
  const changed = join(dirname(file), "divergent.json");
  writeFileSync(changed, JSON.stringify({...witness, outcome: "failed:another assertion"}));
  run([`--replay=${changed}`], 1, "divergent replay");
  writeFileSync(changed, JSON.stringify({...witness, preset: "another"}));
  run([`--replay=${changed}`], 1, "same consensus preset");
  const different = {...overrides, expensive_safety_checks: !overrides.expensive_safety_checks};
  writeFileSync(changed, JSON.stringify({...witness, overrides: different}));
  run([`--replay=${changed}`], 1, "same build options");
  witness.inputs[0].value = "1";
  writeFileSync(changed, JSON.stringify(witness));
  run([`--replay=${changed}`], 1, "assumption violated");

  run(["--filter=contradiction"], 1, "No witness for done");
  run(["--filter=unreachable"], 1, "No witness for impossible");
  run(["--filter=trap"], 1, "trap:integer overflow");
  run(["--filter=precondition"], 1, "trap  precondition");
  run(["--filter=unchecked"], 1, "inconclusive  unchecked");
  checkResult(run(["--filter=good", "--timeout-instr=1"], 1, "timeout  good"), "good", claim, "all u32");
  run(["--filter="], 1, "Empty property selection");
  run(["--filter=absent"], 1, "Empty property selection");
  run(["--filter=good"], 1, "Cannot find OWI", "/missing/owi");
  run(["--filter=good"], 1, "Expected Owi", process.execPath);

  const success = {status: 0, stdout: "All OK!\n", stderr: ""};
  assert.equal(classify({...success, stderr: "worker ended with exception"}, false), "inconclusive");
  assert.equal(classify({...success, stdout: ""}, false), "inconclusive");
  assert.equal(classify(success, true), "inconclusive");
  assert.equal(classify({...success, status: 13}, false), "tool error");
  const malformed = {symbol: "symbol_0", type: "i64", scope: "x:u64", value: "-9223372036854775809"};
  assert.throws(() => decode("bad", {model: [malformed]}, true));
  assert.throws(() => decode("bad", {model: [{...malformed, value: 0}]}, true));
  assert.throws(() => decode("bad", {model: [{...malformed, value: "0", type: "i32"}]}, true));
  console.log("ok  reject incomplete results and malformed models");
  return true;
}
