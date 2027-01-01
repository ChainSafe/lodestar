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

## Experimental leanXMSS

`@lodestar/native/xmss` implements leanXMSS v0.2. Upstream advises against production use
while the scheme is under audit. See the [API](src/xmss.d.ts) and [signer recovery guide](../src/lean_xmss_signer/README.md).

Pass an existing private local directory as `parentDir`. The caller chooses this path independently
of keystores and secrets. Zig creates a subdirectory per key for its leaf history and tree cache.
Keep the history when removing a keystore. A seed cannot recover spent leaves.

For a **never-used key**, save the fresh 32-byte seed and key size securely. Generate its tree,
save the public key, call `await XmssSigner.createLeafHistory(key)`, then `await tree.installTreeCache(parentDir)`.
Close the tree when done. The optional third argument to `XmssTree.generate(seed, logLeaves, checkpointDir)`
is a separate private directory for resuming key generation.

On startup, open once per key. Share this signer for registration and all subsequent signatures.
For example, an application can accept a directory override alongside its validator data directory.

```js
import {join} from "node:path";
import {XmssSigner} from "@lodestar/native/xmss";

const parentDir = xmssSignerDir ?? join(dataDir, "xmss");
const key = {parentDir, publicKey};
const opening = XmssSigner.open(key, seed);
seed.fill(0);
const signer = await opening;
try {
  for await (const message of messages) {
    await publish(message, await signer.sign(message));
  }
} finally {
  await signer.close();
}
```

Closing forfeits unused leaves in the current reservation of up to 1,024 leaves. To migrate, stop
the source signer, then `await XmssSigner.exportLeafHistory(key)`. Transfer the returned inclusive
index pairs with the key and chain identity. Verify both before calling
`await XmssSigner.importLeafHistory(destinationKey, ranges)` and installing the destination cache.
Keep the source stopped. Apply consensus slashing protection separately.

`xmssVerify(publicKey, message, signature)` verifies one signature. `xmssVerifyMany(sets)` checks up
to 128 sets synchronously and returns one boolean per input in order. Use a worker for bulk verification.

### Indexed XMSS verification

`xmssPubkeyCache` is an in-memory registry shared by the main thread and workers. Populate it
from one trusted, append-only validator list using raw 40-byte keys in validator index order.
It is independent of the BLS cache and the signer's on-disk tree cache.

```js
import {xmssPubkeyCache} from "@lodestar/native/pubkeys";
import {xmssVerifyMany} from "@lodestar/native/xmss";

xmssPubkeyCache.syncPubkeys(validators);
const results = xmssVerifyMany([
  {index, message, signature},
  {publicKey: stateKey, message: otherMessage, signature: otherSignature},
]);
```

Bulk sync trusts all previously cached indices and reads only the missing suffix. An unknown index
in a verification batch throws `PubkeyIndexNotFound`. Only Zig's `syncIzarUpgrade` can reconcile a
legacy key and a registered key at the same index. Indexed reads then prefer the registered key.
Both keys can return that index from `getIndex`, so check the index and exact key against the
queried state. For slashings and other state-specific checks, pass the state's explicit key.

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

## Publishing

`pnpm release:publish` uses zapi to build and publish the platform packages at the
shared version, skipping versions already on npm, then runs Lerna for the wrapper and the
remaining Lodestar packages. The wrapper's `prepack` script pins the platform packages
as `optionalDependencies`.
Use `--dist-tag next` or `--dist-tag rc` for pre-releases. `--dry-run` builds and
prepares the native packages without publishing.

## License

Apache-2.0
