# Lodestar threat model

Lodestar is an Ethereum consensus client: a beacon node, a validator client, and
reusable consensus libraries. It is written in TypeScript (`packages/`) with a
native Zig core (`src/`) loaded into Node.js through NAPI bindings (`bindings/`).
It processes adversarial network traffic and helps protect Ethereum consensus and
validator funds. Scan the `unstable` branch, including upcoming forks.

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

## Experimental leanXMSS signing and verification

`src/lean_xmss` uses `src/keccak` for key generation, signing and verification.
[`@lodestar/native/xmss`](../bindings/src/xmss.d.ts) exposes these operations
and the persistent signer in `src/lean_xmss_signer` to Node.js. Lodestar's
validator client and network handlers do not yet call these bindings.

Treat public keys, messages and signatures supplied for verification as
untrusted, including each entry in a batch. For signing, the caller supplies
a trusted public key, seed and private local directory. When importing leaf
history, the caller must verify the key, chain and completeness of the history.
Check typed array lengths, ownership and lifetime at the NAPI boundary.

Indexed verification uses the process-wide XMSS validator registry in
[`@lodestar/native/pubkeys`](../bindings/src/pubkeys.d.ts). Only trusted callers
may populate it. Ordinary bulk sync trusts the cached prefix. Only the Zig
`syncIzarUpgrade` path can reconcile different keys at an existing index. It
requires matched pre- and post-upgrade records with a common BLS history.
When one key matches the legacy derivation, duty lookups prefer the other
key and both keys resolve to the same candidate index. Check the exact key
and index against the queried state. For slashings, pass the state's explicit key.

The [beacon node verifier](../packages/beacon-node/src/chain/xmss/verifier.ts)
copies signature and key views before queueing work. Workers resolve indices
at verification time. A queue rejection, missing key or worker failure says
nothing about signature validity. Only a completed verification can return
an invalid signature result.

The persistent signer must durably reserve a leaf before signing with it.
A crash can waste leaves. It must never make them available again. The
directory lock coordinates callers using that directory. Restoring an old
history or running two copies of the directory can still cause leaf reuse.
The Node.js signer manages reservations. Callers of the raw Zig signing APIs
must manage their own reservations.

The tree cache is rebuildable and each subtree is checked against the trusted
public key. Leaf history is the only record of reservations. Its checksum
detects accidental corruption but cannot establish freshness. See the
[signer operating notes](../src/lean_xmss_signer/README.md).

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

See the [scanner image guide](./README.md) for available fixtures and test commands.

## How we rate severity

- Critical: a remotely reachable consensus split between honest nodes, including
  one triggered by a single message, or network-wide loss of finality. Unsafe validator signing
  (slashable messages), key disclosure, and remote code execution are also critical.
- High: memory corruption in native code reachable from peer input without a
  demonstrated exploit, or a remote crash or stall that a peer can cheaply and
  repeatedly trigger on an individual node in its default configuration.
- Medium: denial of service that needs many peers, significant stake, sustained
  traffic, or a non-default configuration, and resource exhaustion that recovers
  on its own.
- Low: issues that need a trusted party (operator, configured execution engine,
  signer, or builder) to misbehave, and local-only faults.

For availability findings, report how many nodes are affected, the cost per node,
and how service recovers.

## Upcoming forks

Assess the affected code on every network where it is active, including public
testnets. Rate a public-testnet finding by its impact there and report it privately.
Issues confined to short-lived devnets before public-testnet activation can be
discussed publicly. If the same code also affects a public testnet or mainnet,
follow [SECURITY.md](../SECURITY.md).

## Out of scope

- Test-only code, mocks, and `packages/*/test` fixtures.
