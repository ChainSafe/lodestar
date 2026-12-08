# Lodestar threat model

Lodestar is an Ethereum consensus client: a beacon node, a validator client, and
reusable consensus libraries. It is written in TypeScript (`packages/`) with a
native Zig core (`src/`) loaded into Node.js through NAPI bindings (`bindings/`).
It processes adversarial network traffic and helps protect Ethereum consensus and
validator funds. Scan the `unstable` branch.

## Where untrusted input enters

- Gossip carries SSZ in raw Snappy blocks. Req/resp uses Snappy framing.
  Peer discovery uses discv5.
- Externally supplied API payloads, builder responses, and unauthenticated
  checkpoint bytes.
- Native code: SSZ bytes, blocks, attestations, signatures, and proofs that
  originate from peers are parsed and processed in Zig. Memory safety and
  bounds in `src/` on that input matter as much as the TypeScript validation
  in front of it.
- The NAPI boundary: lengths, indexes, encodings, and buffer ownership passed
  from JavaScript into `bindings/napi`. Check what the binding validates against
  what the TypeScript call path can actually pass, especially where a value is
  peer-derived.

Operator-selected configuration, local credentials, and trusted execution
engines or signers have different authority from arbitrary peers. Identify the
actual trust boundary crossed. Do not assume a public key-manager API or a
malicious operator without demonstrating a supported deployment path.

## Security objectives

- Preserve consensus safety and liveness: reject invalid blocks, attestations,
  signatures, proofs, and unavailable data, and implement the pinned consensus
  specification correctly across fork transitions. The TypeScript and Zig
  implementations must agree with the specification.
- Preserve validator signing safety and key confidentiality. Slashing protection,
  duty selection, signing roots and domains, and optimistic execution status must
  prevent unsafe signing.
- Bound resources consumed by untrusted peers and API callers. Investigate
  malformed SSZ and Snappy input, request framing, gossip validation, queues,
  caches, peer scoring, and cancellation or timeout handling.
- Keep native code memory-safe on untrusted input: no out-of-bounds access,
  use-after-free, double free, leak under error paths, or reachable panic that
  takes down the node.
- Rejected candidates must not corrupt shared caches, admitted chain state, or
  fork-choice state. Execution invalidation must propagate correctly.
- Dependency, build, and release paths must not compromise distributed artifacts
  or expose publishing credentials.

## Components that matter most and least

Most: `packages/beacon-node`, `packages/state-transition`, `packages/fork-choice`,
`packages/validator`, `packages/reqresp`, `packages/api`, `packages/types`, and
natively `src/ssz`, `src/state_transition`, `src/fork_choice`, `src/bls`,
`src/persistent_merkle_tree`, `src/era`, and `bindings/napi`.

Less: `dashboards/`, `docs/`, `scripts/`, benchmarks, and test utilities. They
are in scope but rank below the node and validator paths.

Generated `packages/*/lib` files are build outputs. Generated Zig spec tests
under `test/spec` are not sources either.

## How to exercise it

The checkout and all development dependencies are in `/src`. The image has
Node.js, the repository-selected pnpm, Zig 0.17.1, built TypeScript packages,
the native addon for the mainnet, minimal, and gnosis presets, fetched Zig
packages, the consensus spec test fixtures, and the era and execution-proof
fixtures used by the binding tests. The separate fork-choice compliance vectors
are outside the offline image.

Run targeted tests from `/src`, for example:

```sh
pnpm vitest run --project unit packages/reqresp/test/unit/encodingStrategies/sszSnappy/decode.test.ts
pnpm vitest run --project unit packages/validator/test/unit/slashingProtection/block.test.ts
pnpm vitest run --project spec-minimal packages/beacon-node/test/spec/presets/transition.test.ts -t transition_with_voluntary_exit_right_after_fork
pnpm --filter @lodestar/native test
zig build test:ssz
zig build test:fork_choice
zig build test:spec_tests -Dpreset=minimal
```

The transition test uses TypeScript by default. Prefix the command with
`LODESTAR_NATIVE_STATE_TRANSITION=true` to run the same case through the Zig addon.

After changing Zig or binding sources, rebuild the addon with
`pnpm --filter @lodestar/native prepare-mainnet` (or `prepare-minimal`) before
running TypeScript tests against it. `LODESTAR_PRESET` selects which addon loads.
`test/fuzz` holds fuzz targets and corpora for the native parsers.

Browser binaries, Docker-backed end-to-end environments, live networks, and large
historical-chain datasets are not provisioned. Check both presets when an issue
depends on mainnet versus minimal limits.

## How we rate severity

- Critical: remotely reachable consensus divergence or finality failure, unsafe
  validator signing (slashable messages), key disclosure, or code execution.
- High: memory corruption in native code reachable from peer input without a
  demonstrated exploit, or a remote crash or stall that a single peer can repeat
  cheaply against a default configuration.
- Medium: denial of service that needs many peers, significant stake, sustained
  traffic, or a non-default configuration, and resource exhaustion that recovers
  on its own.
- Low: issues that need a trusted party (operator, configured execution engine,
  signer, or builder) to misbehave, and local-only faults.

Judge availability issues by realistic cost, reach, and persistence. Do not claim
theft, slashing, or network-wide impact from a local crash alone. Separate
currently reachable vulnerabilities from future-fork readiness issues and
ordinary correctness bugs.

## Anything to leave alone

- Forks not yet scheduled on mainnet are development targets. Report issues
  there as readiness bugs, not vulnerabilities.
- Test-only code, mocks, and `packages/*/test` fixtures.
