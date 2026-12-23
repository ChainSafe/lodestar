# Offline scanner image

The checkout and development dependencies are in `/src`. The image includes
the built TypeScript packages, the mainnet, minimal, and gnosis native addons,
and the Zig toolchain. It includes the consensus spec, era, and execution-proof
fixtures. The separate fork-choice compliance vectors are outside the image.

Run targeted tests from `/src`.

```sh
pnpm vitest run --project unit packages/reqresp/test/unit/encodingStrategies/sszSnappy/decode.test.ts
pnpm vitest run --project unit packages/validator/test/unit/slashingProtection/block.test.ts
pnpm vitest run --project spec-minimal packages/beacon-node/test/spec/presets/transition.test.ts -t transition_with_voluntary_exit_right_after_fork
pnpm --filter @lodestar/native test test/execution-proof-verifier.test.ts
zig build test:ssz
zig build test:fork_choice
zig build test:spec_tests -Dpreset=minimal
```

The transition test uses TypeScript by default. Prefix the command with
`LODESTAR_NATIVE_STATE_TRANSITION=true` to run the same case through the Zig addon.
After editing Zig or binding sources, rebuild the addon for the relevant preset
with `pnpm --filter @lodestar/native prepare-mainnet` (or `prepare-minimal`).
`LODESTAR_PRESET` selects which addon loads.

Native parser fuzz targets and their seed corpora are in `test/fuzz`. Browser
binaries, Docker-backed devnets, live networks, and large historical-chain
datasets require a separate environment.
