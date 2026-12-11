import {mkdir} from "node:fs/promises";
import {LevelDb, LevelDbIterator, LevelDbIteratorOptions} from "@lodestar/native/leveldb";
import {Logger} from "@lodestar/utils";
import {DatabaseController, DatabaseOptions, DbBatch, DbReqOpts, FilterOptions, KeyValue} from "./interface.js";
import {LevelDbControllerMetrics} from "./metrics.js";

enum Status {
  started = "started",
  closed = "closed",
}

export interface LevelDBOptions extends DatabaseOptions {
  /** An already-open database whose ownership transfers to the controller. */
  db?: LevelDb;
}

export type LevelDbControllerModules = {
  logger: Logger;
  metrics?: LevelDbControllerMetrics | null;
};

const BUCKET_ID_UNKNOWN = "unknown";

/** Time between capturing metric for db size, every few minutes is sufficient */
const ALL_PAGE_ENTRIES = 1000;
const DB_SIZE_METRIC_INTERVAL_MS = 5 * 60 * 1000;

/**
 * The LevelDB implementation of DB
 */
export class LevelDbController implements DatabaseController<Uint8Array, Uint8Array> {
  private status = Status.started;
  private closing?: Promise<void>;

  private dbSizeMetricInterval?: NodeJS.Timeout;

  constructor(
    private readonly logger: Logger,
    private readonly db: LevelDb,
    private metrics: LevelDbControllerMetrics | null
  ) {
    this.metrics = metrics ?? null;

    if (this.metrics) {
      this.collectDbSizeMetric();
    }
  }

  static async create(opts: LevelDBOptions, {metrics, logger}: LevelDbControllerModules): Promise<LevelDbController> {
    let db = opts.db;
    if (db === undefined) {
      const path = opts.name || "beaconchain";
      await mkdir(path, {recursive: true});
      try {
        db = await LevelDb.open(path, {multithreading: true});
      } catch (e) {
        if ((e as LevelDbError).code === "IOError" && (e as Error).message.includes("LOCK")) {
          throw new Error("Database already in use by another process");
        }
        throw e;
      }
    }

    return new LevelDbController(logger, db, metrics ?? null);
  }

  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.status = Status.closed;

    if (this.dbSizeMetricInterval) {
      clearInterval(this.dbSizeMetricInterval);
    }

    this.closing = this.db.close().catch((error: unknown) => {
      this.closing = undefined;
      throw error;
    });
    return this.closing;
  }

  /** To inject metrics after CLI initialization */
  setMetrics(metrics: LevelDbControllerMetrics): void {
    if (this.metrics !== null) {
      throw Error("metrics can only be set once");
    }

    this.metrics = metrics;
    if (this.status === Status.started) {
      this.collectDbSizeMetric();
    }
  }

  async clear(): Promise<void> {
    await this.db.clear();
  }

  async get(key: Uint8Array, opts?: DbReqOpts): Promise<Uint8Array | null> {
    this.metrics?.dbReadReq.inc({bucket: opts?.bucketId ?? BUCKET_ID_UNKNOWN}, 1);
    this.metrics?.dbReadItems.inc({bucket: opts?.bucketId ?? BUCKET_ID_UNKNOWN}, 1);
    return this.db.get(key, {fillCache: opts?.fillCache});
  }

  /** Returns values in key order, with undefined for missing keys. */
  async getMany(keys: Uint8Array[], opts?: DbReqOpts): Promise<(Uint8Array | undefined)[]> {
    this.metrics?.dbReadReq.inc({bucket: opts?.bucketId ?? BUCKET_ID_UNKNOWN}, 1);
    this.metrics?.dbReadItems.inc({bucket: opts?.bucketId ?? BUCKET_ID_UNKNOWN}, keys.length);
    return (await this.db.getMany(keys, {fillCache: opts?.fillCache})).map((value) => value ?? undefined);
  }

  put(key: Uint8Array, value: Uint8Array, opts?: DbReqOpts): Promise<void> {
    this.metrics?.dbWriteReq.inc({bucket: opts?.bucketId ?? BUCKET_ID_UNKNOWN}, 1);
    this.metrics?.dbWriteItems.inc({bucket: opts?.bucketId ?? BUCKET_ID_UNKNOWN}, 1);

    return this.db.put(key, value, {sync: opts?.sync});
  }

  delete(key: Uint8Array, opts?: DbReqOpts): Promise<void> {
    this.metrics?.dbWriteReq.inc({bucket: opts?.bucketId ?? BUCKET_ID_UNKNOWN}, 1);
    this.metrics?.dbWriteItems.inc({bucket: opts?.bucketId ?? BUCKET_ID_UNKNOWN}, 1);

    return this.db.del(key, {sync: opts?.sync});
  }

  batchPut(items: KeyValue<Uint8Array, Uint8Array>[], opts?: DbReqOpts): Promise<void> {
    this.metrics?.dbWriteReq.inc({bucket: opts?.bucketId ?? BUCKET_ID_UNKNOWN}, 1);
    this.metrics?.dbWriteItems.inc({bucket: opts?.bucketId ?? BUCKET_ID_UNKNOWN}, items.length);

    return this.db.batch(
      items.map((item) => ({type: "put", key: item.key, value: item.value})),
      {sync: opts?.sync}
    );
  }

  batchDelete(keys: Uint8Array[], opts?: DbReqOpts): Promise<void> {
    this.metrics?.dbWriteReq.inc({bucket: opts?.bucketId ?? BUCKET_ID_UNKNOWN}, 1);
    this.metrics?.dbWriteItems.inc({bucket: opts?.bucketId ?? BUCKET_ID_UNKNOWN}, keys.length);

    return this.db.batch(
      keys.map((key) => ({type: "del", key: key})),
      {sync: opts?.sync}
    );
  }

  batch(batch: DbBatch<Uint8Array, Uint8Array>, opts?: DbReqOpts): Promise<void> {
    this.metrics?.dbWriteReq.inc({bucket: opts?.bucketId ?? BUCKET_ID_UNKNOWN}, 1);
    this.metrics?.dbWriteItems.inc({bucket: opts?.bucketId ?? BUCKET_ID_UNKNOWN}, batch.length);

    return this.db.batch(batch, {sync: opts?.sync});
  }

  keysStream(opts: FilterOptions<Uint8Array> = {}): AsyncIterable<Uint8Array> {
    return this.metricsIterator(this.db.keys(levelIteratorOptions(opts)), opts.bucketId ?? BUCKET_ID_UNKNOWN);
  }

  valuesStream(opts: FilterOptions<Uint8Array> = {}): AsyncIterable<Uint8Array> {
    return this.metricsIterator(this.db.values(levelIteratorOptions(opts)), opts.bucketId ?? BUCKET_ID_UNKNOWN);
  }

  entriesStream(opts: FilterOptions<Uint8Array> = {}): AsyncIterable<KeyValue<Uint8Array, Uint8Array>> {
    return this.metricsIterator(this.db.iterator(levelIteratorOptions(opts)), opts.bucketId ?? BUCKET_ID_UNKNOWN);
  }

  async keys(opts: FilterOptions<Uint8Array> = {}): Promise<Uint8Array[]> {
    return this.metricsAll(this.db.keys(levelIteratorOptions(opts)), opts.bucketId ?? BUCKET_ID_UNKNOWN);
  }

  async values(opts: FilterOptions<Uint8Array> = {}): Promise<Uint8Array[]> {
    return this.metricsAll(this.db.values(levelIteratorOptions(opts)), opts.bucketId ?? BUCKET_ID_UNKNOWN);
  }

  async entries(opts: FilterOptions<Uint8Array> = {}): Promise<KeyValue<Uint8Array, Uint8Array>[]> {
    return this.metricsAll(this.db.iterator(levelIteratorOptions(opts)), opts.bucketId ?? BUCKET_ID_UNKNOWN);
  }

  /**
   * Get the approximate number of bytes of file system space used by the range [start..end).
   * The result might not include recently written data.
   */
  approximateSize(start: Uint8Array, end: Uint8Array): Promise<number> {
    return this.db.approximateSize(start, end);
  }

  /**
   * Manually trigger a database compaction in the range [start..end].
   */
  compactRange(start: Uint8Array, end: Uint8Array): Promise<void> {
    return this.db.compactRange(start, end);
  }

  /** Reads a whole range in native pages instead of one row per await. */
  private async metricsAll<T>(iterator: LevelDbIterator<T>, bucket: string): Promise<T[]> {
    this.metrics?.dbReadReq.inc({bucket}, 1);
    const items: T[] = [];
    try {
      for (let page = await iterator.nextv(ALL_PAGE_ENTRIES); page.length > 0; ) {
        for (const item of page) items.push(item);
        page = await iterator.nextv(ALL_PAGE_ENTRIES);
      }
    } finally {
      await iterator.close();
    }
    this.metrics?.dbReadItems.inc({bucket}, items.length);
    return items;
  }

  private metricsIterator<T>(
    iterator: AsyncIterableIterator<T> & {close(): Promise<void>},
    bucket: string
  ): AsyncIterableIterator<T> {
    let started = false;
    let itemsRead = 0;
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      if (!closing) {
        if (started) this.metrics?.dbReadItems.inc({bucket}, itemsRead);
        closing = iterator.close();
      }
      return closing;
    };
    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      next: async () => {
        if (closing !== undefined) return {done: true, value: undefined};
        if (!started) {
          started = true;
          this.metrics?.dbReadReq.inc({bucket}, 1);
        }
        try {
          const result = await iterator.next();
          if (result.done) await close();
          else itemsRead++;
          return result;
        } catch (error) {
          await close();
          throw error;
        }
      },
      return: async () => {
        await close();
        return {done: true, value: undefined};
      },
      throw: async (error: unknown) => {
        await close();
        throw error;
      },
    };
  }

  /** Start interval to capture metric for db size */
  private collectDbSizeMetric(): void {
    this.dbSizeMetric();
    this.dbSizeMetricInterval = setInterval(this.dbSizeMetric.bind(this), DB_SIZE_METRIC_INTERVAL_MS);
  }

  /** Capture metric for db size */
  private dbSizeMetric(): void {
    const timer = this.metrics?.dbApproximateSizeTime.startTimer();
    const minKey = Buffer.from([0x00]);
    const maxKey = Buffer.from([0xff]);

    this.approximateSize(minKey, maxKey)
      .then((dbSize) => {
        this.metrics?.dbSizeTotal.set(dbSize);
      })
      .catch((e) => {
        this.logger.debug("Error approximating db size", {}, e);
      })
      .finally(timer);
  }

  static async destroy(location: string): Promise<void> {
    return LevelDb.destroy(location);
  }
}

function levelIteratorOptions(opts: FilterOptions<Uint8Array>): LevelDbIteratorOptions {
  const {gt, gte, lt, lte, reverse, fillCache, limit} = opts;
  return {
    gt,
    gte,
    lt,
    lte,
    reverse,
    fillCache: fillCache ?? false,
    limit: limit !== undefined && Number.isInteger(limit) && limit >= 0 ? limit : undefined,
  };
}

type LevelDbError = {code?: string};
