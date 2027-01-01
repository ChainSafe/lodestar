# Add a Zig invariant

Run from the repository root with Zig 0.17.1, Bash and the project's Node.js version.
Linux x86-64 fetches [pinned Owi](../../scripts/verify/owi.sh) on first use.
Elsewhere set `OWI=/path/to/owi` to the same version with Z3.

1. Find the file under `test/verify/` matching the production module. For a new
   file, import [`const p = @import("proof");`](../../scripts/verify/proof.zig),
   export `pub const properties = .{ ... };`
   and append its tuple in [root.zig](root.zig).
2. Write a function that calls the real production code. Add one
   `p.property(name, claim, domain, check)` entry. Give the guarantee in one
   sentence. Put input types, bounds and assumptions in `domain`.
3. Run the filtered check. Confirm it catches a deliberate mistake in
   isolation, restore the code and rerun.

For example, add this function inside `Array` in [bounded_array.zig](bounded_array.zig).

```zig
fn roundTrip() void {
    const item = p.symbol("item", u32);
    var a: A = .{};
    a.push(item);
    p.equal("popped item", item, a.pop());
    p.equal("count", 0, a.count);
}
```

Add this entry to its `properties` tuple.

```zig
p.property(
    prefix ++ "roundTrip",
    "Pushing then popping returns the same item and leaves the array empty.",
    domain ++ "initially empty, one arbitrary item",
    roundTrip,
),
```

- Use unique input names with `p.symbol` or `p.array("items", u64, 3)`. Supported
  scalar types are `u32`, `i32`, `u64` and `i64`.
- Build a valid pre-state. Use `p.assume` only for caller preconditions. Check
  defined errors and rollback. Snapshot values before mutation and use an
  arbitrary valid index to check untouched elements.
- Every allowed path must reach `p.equal(label, expected, actual)` or `p.expect(label, condition)`.
  Return an enum instead of `void` to require a witness for each named outcome.

```sh
zig build verify -- --list
zig build verify -- --filter=roundTrip
zig build verify
zig build verify:extended  # includes slower properties
zig build verify:test      # verifier self-tests
```

Read the claim and scope in the CLI or `zig-out/verify/run-*/report.json`
(`claim` and `domain`). Only `verified` supports the claim for the checked
Wasm32 code. For failures, inspect `owi.log`. If a witness exists, run the
printed `--replay` command with its build flags. Native replay checks one input.
