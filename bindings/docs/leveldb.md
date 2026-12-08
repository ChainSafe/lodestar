# LevelDB storage

`@lodestar/native/leveldb` exposes asynchronous binary storage backed by Google LevelDB through the Zig
module in `src/leveldb`.

```js
import {LevelDb} from "@lodestar/native/leveldb";

const db = await LevelDb.open("./beacon-db");
try {
  const key = new Uint8Array([1, 2, 3]);
  await db.put(key, new Uint8Array([4, 5]), {sync: true});
  const value = await db.get(key);

  for await (const {key, value} of db.iterator({gte: new Uint8Array([1]), lt: new Uint8Array([2])})) {
    console.log(key, value);
  }
} finally {
  await db.close();
}
```

Keys and values are `Uint8Array`. Missing keys return `null`. Inputs are copied before the call returns
and results own their bytes.

## Concurrency

Every operation is one job on Node's worker pool and jobs run concurrently; LevelDB serializes what it
must. A long `compactRange` or `clear` does not delay reads, writes or iterators. Await a write before an
operation that must observe it. An iterator reads the snapshot taken when `iterator()` was called and runs
one native operation at a time.

`close()` rejects new work, waits for accepted work and destroys the handle's cursors. A collected handle
and a terminated worker do the same.

## Sharing

LevelDB allows one open per directory per process. Handles opened with `multithreading: true` on the same
resolved path share one engine through the registry in `src/leveldb/shared.zig`: other handles, worker
threads, and Zig code calling `leveldb.shared.Database.open`. Engine options come from the first opener
and the last release closes the engine. The 64-cursor limit applies across all of them. At the limit an
iterator waits for one of its own handle's iterators to close and takes its snapshot then. A handle with
no open iterators cannot observe the others' releases, so it rejects with `CursorCapacity`.

## Limits

| Resource | Limit |
| --- | --- |
| Key | 4 KiB |
| Value | 1 GiB |
| Atomic write batch | 16,777,216 operations and 4 GiB of keys plus values |
| Multi-get | 16,777,216 keys, 1 GiB of results |
| Cursor page | 16 KiB soft watermark, 1 GiB hard limit |
| Live cursors per database | 64 |
| Pending operations per handle | 4,096 by default (`maxPendingOperations`, up to 65,536) |
| Pending copied input per handle | 8 GiB by default (`maxPendingBytes`, up to 16 GiB) |

Exceeding a limit rejects; nothing waits or is split. The limits bound what the binding copies and
admits, not LevelDB's own memory.
