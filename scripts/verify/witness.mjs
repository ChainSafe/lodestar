import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";

export function decode(property, model, trap) {
  assert.ok(Array.isArray(model.model), "Missing Owi model");
  const fields = [...model.model];
  let outcome = "trap";
  if (!trap) {
    const marker = fields.pop();
    assert.ok(marker, "Missing assertion marker");
    assert.deepEqual(marker.content, []);
    assert.match(marker.scope, /^(failed|reached):.+$/);
    outcome = marker.scope;
  }
  const inputs = fields.map(({symbol, scope, type, value}) => {
    // Symbolic indexing can consume internal symbol IDs between named inputs.
    assert.match(symbol, /^symbol_\d+$/);
    assert.match(scope, /^[\w.[\]-]+:[iu](32|64)$/);
    const [name, zig] = scope.split(":");
    const bits = Number(zig.slice(1));
    assert.equal(type, `i${bits}`);
    assert.match(value, /^-?\d+$/);
    const signed = BigInt(value);
    assert.equal(BigInt.asIntN(bits, signed), signed);
    return {name, type: zig, value: String(zig.startsWith("u") ? BigInt.asUintN(bits, signed) : signed)};
  });
  assert.equal(new Set(inputs.map((i) => i.name)).size, inputs.length, "Use a unique name for each input");
  return {property, inputs, outcome};
}

export function replay(native, {property, inputs, outcome}) {
  assert.match(outcome, /^(trap|(failed|reached):.+)$/);
  const args = inputs.map(({name, type, value}) => {
    assert.match(value, /^-?\d+$/);
    return `${name}:${type}=${value}`;
  });
  const result = spawnSync(native, [property, ...args], {encoding: "utf8", timeout: 5000, killSignal: "SIGKILL"});
  if (result.error) throw result.error;
  const output = result.stderr.trim();
  const first = output.split("\n")[0];
  const matched =
    outcome === "trap"
      ? result.status === 3 && first.startsWith("trap:")
      : first === outcome && result.status === (outcome.startsWith("failed:") ? 1 : 0);
  const detail = [args.join(" "), matched ? "" : `expected ${outcome}`, output || result.signal]
    .filter(Boolean)
    .join("\n");
  return {matched, detail};
}
