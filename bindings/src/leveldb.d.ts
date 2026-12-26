export type LevelDbOptions = {
  createIfMissing?: boolean;
  errorIfExists?: boolean;
  /** Share the engine and cache with other opted-in handles in this addon, including worker threads. Defaults to false. */
  multithreading?: boolean;
  /** Defaults to 8 MiB. Must be an integer from 1 byte through 256 MiB. */
  cacheBytes?: number;
  /** Defaults to 4 MiB. Must be an integer from 64 KiB through 64 MiB. */
  writeBufferBytes?: number;
  /** Defaults to 1000. Must be an integer from 74 through 4096. */
  maxOpenFiles?: number;
  /** Defaults to 4096. Must be an integer from 1 through 65536. */
  maxPendingOperations?: number;
  /** Queued native inputs and metadata. Defaults to 8 GiB, with a 16 GiB maximum. */
  maxPendingBytes?: number;
};

export type LevelDbReadOptions = {
  /** Populate the engine's block cache. Defaults to true for get and getMany. */
  fillCache?: boolean;
};

export type LevelDbWriteOptions = {
  /** Wait for the engine to synchronize the write before resolving. Defaults to false. */
  sync?: boolean;
};

export type LevelDbOperation = {type: "put"; key: Uint8Array; value: Uint8Array} | {type: "del"; key: Uint8Array};
export type LevelDbEntry = {key: Uint8Array; value: Uint8Array};

export type LevelDbScanOptions = {
  /** Exclusive lower bound. Ignored when gte is present. */
  gt?: Uint8Array;
  /** Inclusive lower bound. Takes precedence over gt. */
  gte?: Uint8Array;
  /** Exclusive upper bound. Ignored when lte is present. */
  lt?: Uint8Array;
  /** Inclusive upper bound. Takes precedence over lt. */
  lte?: Uint8Array;
  reverse?: boolean;
  /** Populate the engine's block cache. Defaults to false for iterators. */
  fillCache?: boolean;
  /** Maximum rows across all pages, from 0 through 2^32 - 1. Defaults to 2^32 - 1. */
  limit?: number;
};

export type LevelDbIteratorOptions = LevelDbScanOptions & {
  /** Include keys. Defaults to true. Disabled components are empty Uint8Arrays. */
  keys?: boolean;
  /** Include values. Defaults to true. Disabled components are empty Uint8Arrays. */
  values?: boolean;
};

export interface LevelDbIterator<T = LevelDbEntry> extends AsyncIterableIterator<T, undefined, undefined> {
  /** Only one next() or nextv() may be pending; a concurrent pull rejects with IteratorBusy. */
  next(): Promise<IteratorResult<T, undefined>>;
  /** Returns up to size rows, draining cached rows first. Sizes below 1 become 1; maximum 16,777,216. */
  nextv(size: number): Promise<T[]>;
  return(): Promise<IteratorResult<T, undefined>>;
  throw(error?: unknown): Promise<IteratorResult<T, undefined>>;
  close(): Promise<void>;
}

/**
 * Asynchronous LevelDB access with copied inputs and outputs.
 * Every operation runs on Node's worker pool, concurrently with the others. Await a write before an
 * operation that must observe it. A cursor runs one operation at a time.
 * Keys are at most 4096 bytes, values at most 1 GiB, and atomic batch key/value totals at most 4 GiB.
 * Batches and getMany accept at most 16,777,216 entries. Each read result or cursor page is at most 1 GiB.
 * Admission rejects with PendingOperationsExceeded or PendingBytesExceeded instead of waiting for room.
 * Close iterators when abandoning them. Inputs must be attached Uint8Arrays backed by ordinary ArrayBuffers.
 * Errors use a stable string code; engine errors include their diagnostic detail in the message.
 */
export declare class LevelDb {
  private constructor();
  /**
   * Parent directories must exist. The path must contain 1 through 4096 UTF-8 bytes and no NUL characters.
   * With multithreading enabled, handles for the same resolved directory share the first opener's engine,
   * including handles in worker threads and Zig callers of the same registry. Every handle must opt in.
   */
  static open(path: string, options?: LevelDbOptions): Promise<LevelDb>;
  /** Removes an unopened database. Rejects while this addon has an open handle. */
  static destroy(path: string): Promise<void>;
  get(key: Uint8Array, options?: LevelDbReadOptions): Promise<Uint8Array | null>;
  /** Reads one consistent snapshot, preserving key order and duplicates. Missing keys yield null. */
  getMany(keys: readonly Uint8Array[], options?: LevelDbReadOptions): Promise<(Uint8Array | null)[]>;
  put(key: Uint8Array, value: Uint8Array, options?: LevelDbWriteOptions): Promise<void>;
  del(key: Uint8Array, options?: LevelDbWriteOptions): Promise<void>;
  /** Validates the entire batch before applying it atomically, in order. */
  batch(operations: readonly LevelDbOperation[], options?: LevelDbWriteOptions): Promise<void>;
  /**
   * Iterates a snapshot taken at this call, in byte order, descending when reverse is true.
   * At most 64 cursors may be live per shared database. Past that, an iterator waits for one of this
   * handle's iterators to close and takes its snapshot then; with none open it rejects with CursorCapacity.
   * The first next() reads one row; later refills read up to 1000 rows or 16 KiB.
   * for-await iteration, return(), close(), read errors and database close release the cursor.
   */
  iterator(options?: LevelDbIteratorOptions): LevelDbIterator;
  keys(options?: LevelDbScanOptions): LevelDbIterator<Uint8Array>;
  values(options?: LevelDbScanOptions): LevelDbIterator<Uint8Array>;
  /** Deletes all records in bounded batches. Not atomic; existing snapshots retain their view. */
  clear(): Promise<void>;
  /** Estimates disk usage in [start, end). May exclude recently written data. */
  approximateSize(start: Uint8Array, end: Uint8Array): Promise<number>;
  compactRange(start: Uint8Array, end: Uint8Array): Promise<void>;
  /** Reads an engine diagnostic property, capped at 1 MiB. Unknown property names return null. */
  getProperty(name: string): Promise<string | null>;
  /** Rejects new work immediately, waits for accepted work, and destroys all cursors. Repeated calls share a promise. */
  close(): Promise<void>;
}
