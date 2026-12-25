# AGENTS.md

## Critical rules

- **Target branch:** `unstable` (never `stable`)
- **Pre-push:** run only checks relevant to the change; prefer targeted tests and do not run the full
  `pnpm test:unit` suite by default
- **Relative imports:** use `.js` extension in TypeScript ESM imports
- **No `any`:** avoid `any` / `as any`; use proper types or justified `biome-ignore`
- **No `lib/` edits:** never edit `packages/*/lib/` — these are build outputs
- **Follow existing patterns** before introducing new abstractions
- **Structured logging** with specific error codes (not generic `Error`)
- **Incremental commits** after review starts — do not force push unless maintainer requests it
- **Communication style:** don't use em dashes (`—`). Keep communication succinct and human-friendly, without AI-slop verbosity.

## Zig and native bindings

Zig sources live in `src/`, the TypeScript monorepo in `packages/`, and the Node.js
addon in `bindings/`. Run Zig commands from the repository root.
`@lodestar/native` uses the root lockfile and shared Lerna version. Run its package commands with `pnpm --filter @lodestar/native`.

- Use Zig 0.17.1.
- Bound loops and allocations, avoid recursion, assert invariants, and fail fast.
- Pair allocations with cleanup immediately and cover partial initialization errors.
- Validate JavaScript-controlled lengths, indexes, encodings, and ownership at NAPI boundaries.
- Keep JavaScript wrappers and declarations synchronized with native exports.
- A module has at most one `test` block. Move additional tests to a sibling
  `<module>_test.zig`, imported from the owning module. Keep private-internal tests inline;
  never make declarations public solely to move tests. Run `zig build test:tidy`.
- Do not edit generated spec tests. Regenerate with the corresponding `zig build run:write_*` step.
- Run `zig fmt --check .`, `zig build test:tidy`, binding lint, and relevant module,
  binding, or spec tests before pushing Zig or binding changes.
- Use `pnpm --filter @lodestar/native prepare-mainnet` to rebuild the addon before binding tests.
  `prepare-minimal` and `prepare-gnosis` rebuild the other presets, and `LODESTAR_PRESET`
  selects which addon is loaded. Do not run builds for different presets concurrently.
- Verify trust assumptions against the actual or planned call path.
  If code and documentation conflict, report both the behavior and the documentation gap.
- Document enduring preconditions beside their owning API.

## Test data

Spec tests and era files are several GB and are downloaded only by the Zig build:
`zig build run:download_spec_tests`, `run:download_comptests` and `run:download_era_files`.
Nightly spec tests come from `scripts/download_nightly_spec_tests.sh`. The TypeScript and Zig
tests read the same copy.

- Do not download them again per worktree. Set `LODESTAR_TEST_DATA_DIR` to a directory outside
  the checkout, shared by every checkout (for example `~/.cache/lodestar-test-data`). Spec tests
  go to `<dir>/spec_tests`, era files to `<dir>/era`. Unset, they go to `test/spec/spec_tests`
  and `fixtures/era` inside the checkout.
- Before downloading in a new worktree, check whether the variable is set or another checkout
  already has the data, and reuse it.
- Set the variable for every command that touches the data: downloads, `zig build run:write_*`,
  `zig build test:*`, `pnpm test:spec` and the binding tests.
- Directories are keyed by fixture version and downloads take a lock, so checkouts pinned to
  different versions and concurrent downloads can share one directory.

## Project overview

Lodestar is a TypeScript implementation of the Ethereum consensus client
(beacon node and validator client). It is maintained by ChainSafe Systems
and serves as:

- **Production beacon node** for Ethereum's proof-of-stake consensus layer
- **Validator client** for stakers running validators
- **Light client** implementation with browser support
- **Reference implementation** for TypeScript/JavaScript ecosystem

## Directory structure

```
/packages/
  api/              # REST API client and server
  beacon-node/      # Beacon chain node implementation
  builder/          # Builder client
  cli/              # Command-line interface
  config/           # Network configuration (mainnet, sepolia, etc.)
  db/               # Database abstraction (LevelDB)
  era/              # Era file handling for historical data
  fork-choice/      # Fork choice implementation (proto-array)
  logger/           # Logging utilities
  params/           # Consensus parameters and presets
  reqresp/          # libp2p request/response protocol
  spec-test-util/   # Test harness for consensus spec tests
  state-transition/ # State transition functions
  test-utils/       # Shared utilities for testing
  types/            # SSZ type definitions
  utils/            # Shared utilities
  validator/        # Validator client

/bindings/         # Zig NAPI bindings, wrappers, and binding tests
/configs/          # Network configuration files
/docs/             # Documentation source
/scripts/          # Build and release scripts
/dashboards/       # Grafana dashboard JSON files
```

## Build commands

All commands use `pnpm` as the package manager.

```bash
# Install dependencies
npm install -g corepack # Node.js 26 no longer bundles it
corepack enable
pnpm install

# Build all packages
pnpm build

# Build a specific package (faster iteration)
pnpm --filter @lodestar/beacon-node build

# Run linter (biome)
pnpm lint

# Fix lint issues automatically
pnpm lint:fix

# Type check all packages
pnpm check-types

# Type check a specific package
pnpm --filter @lodestar/beacon-node check-types

# Run unit tests (fast, minimal preset)
pnpm test:unit

# Run specific test file with project filter
pnpm vitest run --project unit test/unit/path/to/test.test.ts

# Run tests matching a pattern
pnpm vitest run --project unit -t "pattern"

# Run spec tests (requires downloading first, see "Test data"). Fixture tags are pinned
# under spec_test_options in build.zig.zon
zig build run:download_spec_tests
pnpm test:spec

# Run a single spec test file (located in packages/beacon-node) from the repository root — use spec-mainnet
# for the mainnet preset
pnpm vitest run --project spec-minimal test/spec/presets/transition.test.ts

# Filter spec tests within a file by pyspec test name pattern
pnpm vitest run --project spec-minimal test/spec/presets/transition.test.ts \
  -t "transition_with_voluntary_exit_right_after_fork"

# Download nightly artifacts from ethereum/consensus-specs CI instead of a
# stable release. Useful when testing against unreleased spec changes.
# Requires the `gh` CLI (logged in, or with GH_TOKEN set) and the pinned download
# above for the other fixtures. The spec tests keep using the nightly run until
# `zig build run:download_spec_tests` restores the pinned release.
scripts/download_nightly_spec_tests.sh                                        # latest scheduled master run
scripts/download_nightly_spec_tests.sh 2026-04-14                             # latest successful run on that date
scripts/download_nightly_spec_tests.sh latest <owner>/consensus-specs         # fork
scripts/download_nightly_spec_tests.sh latest <owner>/consensus-specs <ref>   # fork + branch

# Fork-choice compliance tests (model-generated vectors, standalone flow;
# runs nightly in CI, not per-PR). Same version pin as the spec tests.
zig build run:download_comptests
pnpm test:comptest
SPEC_FILTER_FORK=deneb pnpm test:comptest   # single fork (from packages/beacon-node)

# Run e2e tests (requires docker environment)
./scripts/run_e2e_env.sh start
pnpm test:e2e
```

**Tip:** For faster iteration, run tests from the specific package directory:

```bash
cd packages/beacon-node
pnpm vitest run test/unit/chain/validation/block.test.ts
```

## Code style

Lodestar uses [Biome](https://biomejs.dev/) for linting and formatting TypeScript, Markdown and YAML.

### General conventions

- **ES modules**: All code uses ES module syntax (`import`/`export`)
- **Naming**: `camelCase` for functions/variables, `PascalCase` for classes,
  `UPPER_SNAKE_CASE` for constants
- **Quotes**: Use double quotes (`"`) not single quotes
- **Types**: Prefer explicit types on public APIs and complex functions
- **No `any` or `as any`**: Do not use `any` type or `as any` assertions to bypass
  the type system. In production code, find the proper type or interface. In test code,
  use public APIs rather than accessing private fields via `as any`. If genuinely
  unavoidable, add a suppression with the full rule ID and justification:
  `// biome-ignore lint/suspicious/noExplicitAny: <reason>`
- **Private fields**: No underscore prefix (use `private dirty`, not `private _dirty`)
- **Named exports only**: No default exports

### Import organization

Imports are auto-sorted by Biome in this order:

1. Node.js built-ins
2. External packages
3. `@chainsafe/*` and `@lodestar/*` packages
4. Relative paths

In TypeScript source and test files, use `.js` extension for relative ESM imports
(even though source files are `.ts`). This is required for Node.js ESM resolution.
This rule does **not** apply to non-TS files (e.g., `package.json`, `.mjs` config).

```typescript
// ✅ Correct
import {something} from "./utils.js";
import {IBeaconStateView} from "../stateView/interface.js";

// ❌ Wrong — will break at runtime
import {something} from "./utils.ts";
```

### Comments

**The default number of comments in new code is zero.**

Add a comment only when the code cannot carry important information, such as:

- A precondition not visible in the signature
- A non-obvious consensus or protocol rule
- Design, invariants, or non-obvious algorithms of a public or self-contained module
- An ordering or workaround that looks unnecessary but is correctness-critical
- Rationale needed to prevent a future regression

Do not comment to restate what the code does. If the reason is clear from the surrounding names and
structure, omit the comment. Do not narrate a change or record what the code used to do. That belongs
in the commit message. Keep enduring correctness constraints and non-obvious rationale next to the
code they govern.

Prefer a clearer name, a smaller function, or a named constant over a comment explaining unclear
code. Use `//` for implementation comments and `/** */` JSDoc for public API documentation.

### Metrics

Metrics are critical for production monitoring:

- Follow [Prometheus naming conventions](https://prometheus.io/docs/practices/naming/)
- Always suffix metric names with units: `_seconds`, `_bytes`, `_total`
- Do NOT suffix code variables with units (no `Sec` suffix)
- Time-based metrics must use seconds

## Architecture patterns

### Fork-aware code

Code that varies by fork uses fork guards and type narrowing:

```typescript
import {isForkPostElectra, isForkPostFulu} from "@lodestar/params";

// Check fork before accessing fork-specific fields
if (isForkPostElectra(fork)) {
  // electra and later forks
}
```

The fork progression is: `phase0` → `altair` → `bellatrix` → `capella` →
`deneb` → `electra` → `fulu` → `gloas` → `heze` → `izar`.

### Configuration

`ChainForkConfig` combines base chain config with computed fork information:

```typescript
// Access config values
config.SLOT_DURATION_MS; // runtime chain config value
config.getForkName(slot); // computed fork for a slot
config.getForkTypes(slot); // SSZ types for the fork at this slot
```

`@lodestar/params` holds constants (`SLOTS_PER_EPOCH`, etc.).
`@lodestar/config` holds runtime chain configuration.

### State access

- Get current state via `chain.getHeadState()` — returns a tree-backed state
- **Never hold references to old states** — they consume memory and can go stale
- `IBeaconStateView` has no `clone()`; `stateTransition()` and `processSlots()` return a new view.
  Inside `@lodestar/state-transition`, call `state.clone()` on the cached state before mutating it
- Beacon state is tree-backed (persistent data structure), making cloning cheap

### SSZ types

Types use `@chainsafe/ssz` and come in two forms:

- **Value types**: Plain JS objects. Easy to work with, higher memory usage.
- **View/ViewDU types**: Tree-backed. Memory-efficient, used for beacon state.

```typescript
// Type definition
const MyContainer = new ContainerType(
  {
    field1: UintNum64,
    field2: Root,
  },
  {typeName: "MyContainer"}
);

// Value usage
const value = MyContainer.defaultValue();
value.field1 = 42;

// View usage (tree-backed)
const view = MyContainer.toViewDU(value);
view.field1 = 42;
view.commit();
```

### Fork choice

The fork choice store uses proto-array for efficient head computation:

- `getHead()` returns a **cached** `ProtoBlock` — may be stale after mutations
- After modifying proto-array node state (e.g., execution status), call
  `recomputeForkChoiceHead()` to refresh the cache
- This applies to any code that modifies proto-array outside normal block import

### Logging

Use structured logging with metadata objects:

```typescript
this.logger.debug("Processing block", {slot, root: toRootHex(root)});
this.logger.warn("Peer disconnected", {peerId: peer.toString(), reason});
```

- Prefer structured fields over string concatenation
- Use appropriate levels: `error` > `warn` > `info` > `verbose` > `debug` > `trace`
- Include relevant context (slot, root, peer) as structured fields

## Testing guidelines

### Test organization

Tests live alongside source code in `test/` directories:

```
packages/beacon-node/
  src/
  test/
    unit/           # Unit tests
    e2e/            # End-to-end tests
    perf/           # Performance benchmarks
    spec/           # Consensus spec tests
```

### Test requirements

- Tests must be deterministic (no external live resources)
- Do not pull from external APIs (run local nodes instead)
- Use pinned Docker tags and git commits (not branches)
- Add assertion messages for loops or repeated assertions:

```typescript
for (const block of blocks) {
  expect(block.status).equals("processed", `wrong status for block ${block.slot}`);
}
```

### Running specific tests

See **Build commands** above for all test invocations. Use `--project unit`
for targeted runs and `LODESTAR_PRESET=minimal` for faster spec tests.

## Pull request guidelines

### Branch naming

If contributing from the main repository:

```
username/short-description
```

### Commit messages

Follow [Conventional Commits](https://www.conventionalcommits.org/):

- `feat:` new features
- `fix:` bug fixes
- `refactor:` code changes that don't add features or fix bugs
- `perf:` performance improvements
- `test:` adding or updating tests
- `chore:` maintenance tasks
- `docs:` documentation changes

Examples:

```
feat: add lodestar prover for execution api
fix: ignore known block in publish blinded block flow
refactor(reqresp)!: support byte based handlers
```

### AI assistance disclosure

**Required**: Disclose any AI assistance in your PR description:

```
> This PR was written primarily by Claude Code.
> I consulted Claude Code to understand the codebase, but the solution
> was fully authored manually by myself.
```

### PR etiquette

- Keep PRs as drafts until ready for review
- Avoid force push after review starts unless a maintainer requests it (use incremental commits)
- Flag stale PRs to maintainers rather than letting them sit indefinitely
- Respond to review feedback promptly — reply to every comment, including bot reviewers
- When updating based on feedback, respond in-thread to acknowledge

## Pre-push checklist

Before pushing any commit, run only the checks relevant to the changed files and behavior:

1. `pnpm lint` — when changing files covered by Biome
2. `pnpm check-types` — when changing TypeScript, public APIs, or types
3. Targeted tests for the changed behavior, when applicable. Do not run the full `pnpm test:unit` suite
   by default; reserve it for broad changes that cannot be covered adequately by targeted tests or when
   explicitly requested
4. No edits in `packages/*/lib/` — these are build outputs; edit `src/` instead

## Common tasks

### Adding a new feature

1. Create a feature branch from `unstable`
2. Implement the feature with tests
3. Run `pnpm lint` and `pnpm check-types` when applicable
4. Run the targeted tests for the feature
5. Open PR with clear description and any AI disclosure

### Fixing a bug

1. Write a failing test that reproduces the bug
2. Fix the bug
3. Verify the test passes
4. Run targeted tests for the affected area, plus `pnpm lint` and `pnpm check-types` when applicable

### Adding a new SSZ type

1. Add the type definition in the relevant fork file (e.g., `packages/types/src/phase0/sszTypes.ts`)
2. Export the new type from that file's `ssz` object
3. The type will be automatically aggregated (no central `sszTypes` to modify)
4. Run `pnpm check-types` to verify

### Adding a new API endpoint

1. Define the route in `packages/api/src/beacon/routes/<resource>.ts`
2. Add request/response SSZ codecs alongside the route definition
3. Implement the server handler in the matching route group under `packages/beacon-node/src/api/impl/`
   (e.g., `beacon/blocks/`, `beacon/pool/`, `validator/`)
4. Add tests for the new endpoint
5. Reference the [Beacon APIs spec](https://github.com/ethereum/beacon-APIs) for the endpoint contract

## Style learnings from reviews

- **Prefer inline logic** over single-use helper functions for simple checks
- **Match existing patterns** in the file you're modifying (comments, structure)
- **Use specific error codes** (`BlockErrorCode.PARENT_BLOCK_UNKNOWN`) over generic `Error`
- **Handle undefined** explicitly: `config.directPeers ?? []`, `value?.trim() ?? ""`

## Implementing consensus specs

The primary reference for implementing consensus specs is the
[Ethereum consensus-specs repository](https://github.com/ethereum/consensus-specs).
Additionally, [eth2book.info](https://eth2book.info) is a valuable resource for
understanding phase0, altair, bellatrix, and capella specs and how the spec
evolved over time (though no longer actively maintained).

When implementing changes from the consensus specs, the mapping is typically:

| Spec Document                | Lodestar Package                             |
| ---------------------------- | -------------------------------------------- |
| beacon-chain.md (containers) | `@lodestar/types`                            |
| beacon-chain.md (functions)  | `@lodestar/state-transition`                 |
| p2p-interface.md             | `@lodestar/beacon-node` (networking, gossip) |
| validator.md                 | `@lodestar/validator`                        |
| fork-choice.md               | `@lodestar/fork-choice`                      |

### Fork organization

Forks follow the progression defined in **Architecture patterns > Fork-aware code** above.

- **@lodestar/types/src/** - Each fork has its own directory with SSZ type definitions
- **@lodestar/state-transition/src/block/** - Block processing functions
  (e.g., `processAttestations`, `processDeposit`, `processWithdrawals`)
- **@lodestar/state-transition/src/epoch/** - Epoch processing functions
- **@lodestar/state-transition/src/slot/** - Slot processing functions

The `specrefs/` directory contains pinned consensus spec versions.
When implementing spec changes, reference the exact spec version.
