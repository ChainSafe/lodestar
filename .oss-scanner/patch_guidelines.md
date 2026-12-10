# How we would like patches made

## Size and scope of a fix

- As narrow as possible. Fix the faulty code, no refactoring.
- Edit sources only, never `packages/*/lib` or generated spec tests.

## Code style

- Follow `AGENTS.md`. Default to no comments; add one only for a non-obvious
  invariant or protocol rule.
- TypeScript: format with Biome (`pnpm lint`), no `any`, `.js` extensions on
  relative imports.
- Zig: `zig fmt`, bounded loops and allocations, cleanup paired with allocation,
  and `zig build test:tidy` passing.

## Tests

- Add a regression test to the nearest existing test file that fails without the
  fix.

## Branch and commit message

- Against the `unstable` branch.
- Conventional Commits subject, for example `fix: reject oversized req/resp chunk`.
