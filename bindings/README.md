# @lodestar/native

Native consensus modules for [Lodestar](https://github.com/ChainSafe/lodestar),
implemented in Zig and exposed to Node.js through NAPI bindings.

## Installation

```sh
pnpm add @lodestar/native
```

The wrapper and its platform packages use the same version as the Lodestar monorepo.
Published packages include binaries for Linux (glibc and musl) and macOS, on x64 and arm64.
The macOS binaries require macOS 15 or later.

## Development

The Zig sources and build files live at the repository root. From that root:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test:native
```

For native-only changes, rebuild with `pnpm build:native`. It builds one addon per preset
into `bindings/zig-out/lib/bindings-<preset>.node`, and `LODESTAR_PRESET` selects which one
is loaded (default `mainnet`). Use `pnpm --filter @lodestar/native prepare-mainnet`,
`prepare-minimal` or `prepare-gnosis` to rebuild a single preset. Do not run them
concurrently; they share an intermediate output file.

Bindings use their own Vitest configuration and the root workspace lockfile.
Consensus spec vectors are pinned in [`build.zig.zon`](../build.zig.zon).
See [contributing](../CONTRIBUTING.md).

## LevelDB

`@lodestar/native/leveldb` provides asynchronous binary storage with bounded result
copying, atomic batches, and snapshot cursors. See [docs/leveldb.md](./docs/leveldb.md).
Its Zig module lives in [`src/leveldb`](../src/leveldb); run its tests with
`zig build test:leveldb`. The adapted ChainSafe LevelDB handles retain their
[MIT license](../src/leveldb/LICENSE).

## Publishing

`pnpm release:publish` uses zapi to build and publish the platform packages at the
shared version, skipping versions already on npm, then runs Lerna for the wrapper and the
remaining Lodestar packages. The wrapper's `prepack` script pins the platform packages
as `optionalDependencies`.
Use `--dist-tag next` or `--dist-tag rc` for pre-releases. `--dry-run` builds and
prepares the native packages without publishing.

## License

Apache-2.0
