# AGENTS.md

- Target branch: `unstable`.
- Run targeted checks for changed files (`biome check`, `tsc`, targeted `vitest run --project unit <file>`, `node scripts/assert_metrics_naming.mjs`, `node scripts/assert_bindings_exports.mjs`); do not run the full unit test suite by default.
- Reuse `LODESTAR_TEST_DATA_DIR` outside the checkout instead of re-downloading multi-GB spec or era fixtures per worktree.
- Keep responses concise and do not use em dashes.
