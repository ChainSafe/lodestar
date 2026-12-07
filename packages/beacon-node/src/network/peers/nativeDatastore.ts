import {mkdir} from "node:fs/promises";
import {AbortOptions} from "@libp2p/interface";
import {BaseDatastore} from "datastore-core";
import {Batch, Key, KeyQuery, Pair, Query} from "interface-datastore";
import {DeleteFailedError, GetFailedError, NotFoundError, OpenFailedError, PutFailedError} from "interface-store";
import {raceSignal} from "race-signal";
import {LevelDb, LevelDbOperation} from "@lodestar/native/leveldb";

export class NativeDatastore extends BaseDatastore {
  private database?: Promise<LevelDb>;
  private closing?: Promise<void>;

  constructor(private readonly path: string) {
    super();
  }

  async open(): Promise<void> {
    if (this.closing !== undefined) await this.closing;
    this.database ??= mkdir(this.path, {recursive: true})
      .then(() => LevelDb.open(this.path))
      .catch((error: unknown) => {
        this.database = undefined;
        throw new OpenFailedError(String(error));
      });
    await this.database;
  }

  close(): Promise<void> {
    this.closing ??= this.closeDatabase().finally(() => {
      this.closing = undefined;
    });
    return this.closing;
  }

  private async closeDatabase(): Promise<void> {
    if (this.database !== undefined) {
      await (await this.database).close();
      this.database = undefined;
    }
  }

  async put(key: Key, value: Uint8Array, options?: AbortOptions): Promise<Key> {
    await this.run(options, (db) => db.put(keyBytes(key), value), PutFailedError);
    return key;
  }

  async get(key: Key, options?: AbortOptions): Promise<Uint8Array> {
    const value = await this.run(options, (db) => db.get(keyBytes(key)), GetFailedError);
    if (value === null) throw new NotFoundError();
    return value;
  }

  async has(key: Key, options?: AbortOptions): Promise<boolean> {
    return (await this.run(options, (db) => db.get(keyBytes(key)))) !== null;
  }

  delete(key: Key, options?: AbortOptions): Promise<void> {
    return this.run(options, (db) => db.del(keyBytes(key)), DeleteFailedError);
  }

  batch(): Batch {
    const operations: LevelDbOperation[] = [];
    return {
      put: (key, value) => operations.push({type: "put", key: keyBytes(key), value}),
      delete: (key) => operations.push({type: "del", key: keyBytes(key)}),
      commit: (options) => this.run(options, (db) => db.batch(operations)),
    };
  }

  async *_all(query: Query, options?: AbortOptions): AsyncGenerator<Pair> {
    options?.signal?.throwIfAborted();
    const db = await this.getDatabase();
    for await (const {key, value} of db.iterator(prefixRange(query.prefix))) {
      options?.signal?.throwIfAborted();
      yield {key: new Key(key, false), value};
    }
  }

  async *_allKeys(query: KeyQuery, options?: AbortOptions): AsyncGenerator<Key> {
    options?.signal?.throwIfAborted();
    const db = await this.getDatabase();
    for await (const key of db.keys(prefixRange(query.prefix))) {
      options?.signal?.throwIfAborted();
      yield new Key(key, false);
    }
  }

  private getDatabase(): Promise<LevelDb> {
    if (this.database === undefined || this.closing !== undefined) throw new OpenFailedError("Datastore is not open");
    return this.database;
  }

  private async run<T>(
    options: AbortOptions | undefined,
    operation: (db: LevelDb) => Promise<T>,
    ErrorType?: new (message: string) => Error
  ): Promise<T> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    try {
      const pending = this.getDatabase().then((db) => {
        signal?.throwIfAborted();
        return operation(db);
      });
      return await raceSignal(pending, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (ErrorType) throw new ErrorType(String(error));
      throw error;
    }
  }
}

function keyBytes(key: Key): Uint8Array {
  return Buffer.from(key.toString(), "utf8");
}

function prefixRange(prefix?: string): {gte?: Uint8Array; lt?: Uint8Array} {
  if (!prefix) return {};
  const gte = Buffer.from(prefix, "utf8");
  const lt = Buffer.from(gte);
  // A UTF-8 prefix never ends in 0xff, so incrementing its last byte forms the exclusive bound.
  lt[lt.length - 1]++;
  return {gte, lt};
}
