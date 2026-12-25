import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {XMSS_SIGNATURE_SIZE, XMSS_VERIFY_MANY_MAX_SETS} from "@lodestar/native/xmss";
import {createIndexedSignatureSetFromComponents} from "@lodestar/state-transition";
import {defer} from "@lodestar/utils";
import {XmssMultiThreadWorkerPool} from "../../../../src/chain/xmss/index.js";
import type {NativeSet} from "../../../../src/chain/xmss/verifier.js";
import {QueueErrorCode} from "../../../../src/util/queue/index.js";
import {getMockedLogger} from "../../../mocks/loggerMock.js";

const {TestWorker, workers} = await vi.hoisted(async () => {
  const {EventEmitter} = await import("node:events");
  const workers: TestWorker[] = [];
  class TestWorker extends EventEmitter {
    postMessage = vi.fn<(jobs: NativeSet[][], transfers: ArrayBuffer[]) => void>();
    terminate = vi.fn<() => Promise<number>>().mockResolvedValue(0);

    constructor() {
      super();
      workers.push(this);
    }
  }

  return {TestWorker, workers};
});

vi.mock("node:worker_threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:worker_threads")>()),
  Worker: TestWorker,
}));

const logger = getMockedLogger();
const indexed = createIndexedSignatureSetFromComponents(0, new Uint8Array(32), new Uint8Array(XMSS_SIGNATURE_SIZE));
const aborted = {type: {code: QueueErrorCode.QUEUE_ABORTED}};

describe("XMSS dispatch", () => {
  let pool: XmssMultiThreadWorkerPool;
  beforeEach(() => {
    workers.length = 0;
    pool = new XmssMultiThreadWorkerPool({xmssWorkerCount: 1}, {logger, metrics: null});
  });
  afterEach(async () => {
    await pool.close();
  });

  it("starts workers on demand and dispatches priority jobs first in FIFO order", async () => {
    await expect(pool.verifyMany([indexed], {verifyOnMainThread: true})).rejects.toThrow("PubkeyIndexNotFound");
    const normal = pool.verifyMany([{...indexed, index: 1}]);
    expect(workers).toHaveLength(0);
    const first = pool.verifyMany([{...indexed, index: 2}], {priority: true});
    expect(workers).toHaveLength(1);
    const [worker] = workers;
    expect(pool.canAcceptWork()).toBe(false);
    const second = pool.verifyMany([{...indexed, index: 3}], {priority: true});
    const third = pool.verifyMany([{...indexed, index: 4}], {priority: true});
    worker.emit("message", [[true]]);
    worker.emit("message", [[false], [true]]);
    worker.emit("message", [[false]]);
    expect(worker.postMessage.mock.calls.map(([jobs]) => jobs.flat().map((set) => set.index))).toEqual([
      [2],
      [3, 4],
      [1],
    ]);
    expect(await Promise.all([normal, first, second, third])).toEqual([[false], [true], [false], [true]]);
    expect(pool.canAcceptWork()).toBe(true);
  });

  it("transfers one tightly sized signature buffer per chunk and returns results in submission order", async () => {
    await pool.close();
    pool = new XmssMultiThreadWorkerPool({xmssWorkerCount: 2}, {logger, metrics: null});
    const sets = Array.from({length: XMSS_VERIFY_MANY_MAX_SETS + 1}, () => indexed);
    const pending = pool.verifyMany(sets, {priority: true});
    const [[first], transfers] = workers[0].postMessage.mock.calls[0];
    expect(transfers).toHaveLength(1);
    expect(transfers[0]).not.toBe(indexed.signature.buffer);
    expect(transfers[0].byteLength).toBe(XMSS_VERIFY_MANY_MAX_SETS * XMSS_SIGNATURE_SIZE);
    expect(first.every((set) => set.signature.buffer === transfers[0])).toBe(true);
    workers[1].emit("message", [[false]]);
    const valid = new Array<boolean>(XMSS_VERIFY_MANY_MAX_SETS).fill(true);
    workers[0].emit("message", [valid]);
    expect(await pending).toEqual([...valid, false]);
  });

  it("prepares a request atomically and releases the reservation on a bad final set", async () => {
    const sets = Array.from({length: XMSS_VERIFY_MANY_MAX_SETS}, () => indexed);
    await expect(pool.verifyMany([...sets, {...indexed, index: 0.5}], {priority: true})).rejects.toThrow(
      "InvalidUnsignedInteger"
    );
    expect(workers).toHaveLength(0);
    expect(pool.canAcceptWork()).toBe(true);
  });

  it("bounds queued and active signatures together and restores capacity when work completes", async () => {
    const sets = Array.from({length: 8192}, () => indexed);
    const pending = pool.verifyMany(sets, {priority: true});
    expect(pool.canAcceptWork()).toBe(false);
    await expect(pool.verifyMany([indexed])).rejects.toMatchObject({type: {code: QueueErrorCode.QUEUE_MAX_LENGTH}});
    const results = new Array<boolean>(XMSS_VERIFY_MANY_MAX_SETS).fill(true);
    for (let i = 0; i < sets.length; i += results.length) workers[0].emit("message", [results]);
    expect(await pending).toHaveLength(sets.length);
    expect(pool.canAcceptWork()).toBe(true);
  });

  it("rejects queued and active jobs on close, waits for termination and ignores late replies", async () => {
    const active = pool.verifyMany([indexed], {priority: true});
    const queued = pool.verifyMany([indexed]);
    const urgent = pool.verifyMany([indexed], {priority: true});
    const rejected = [active, queued, urgent].map((promise) => expect(promise).rejects.toMatchObject(aborted));
    const termination = defer<number>();
    workers[0].terminate.mockReturnValue(termination.promise);
    const closing = pool.close();
    const onClosed = vi.fn();
    void closing.then(onClosed);
    expect(pool.close()).toBe(closing);
    workers[0].emit("message", [[true]]);
    await Promise.all(rejected);
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
    expect(workers[0].postMessage).toHaveBeenCalledTimes(1);
    expect(onClosed).not.toHaveBeenCalled();
    termination.resolve(0);
    await closing;
    expect(onClosed).toHaveBeenCalledOnce();
    expect(pool.canAcceptWork()).toBe(false);
  });

  it("keeps another worker's request alive after a worker failure", async () => {
    await pool.close();
    pool = new XmssMultiThreadWorkerPool({xmssWorkerCount: 2}, {logger, metrics: null});
    const first = pool.verifyMany([indexed], {priority: true});
    const second = pool.verifyMany([indexed], {priority: true});
    const failure = new TypeError("Worker startup failed");
    workers[0].emit("error", failure);
    workers[0].emit("exit", 1);
    workers[1].emit("message", [[true]]);
    await expect(first).rejects.toBe(failure);
    expect(await second).toEqual([true]);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("rejects outstanding requests when the last worker exits and replaces it on demand", async () => {
    const active = pool.verifyMany([indexed], {priority: true});
    const queued = pool.verifyMany([indexed]);
    const failed = [active, queued].map((promise) =>
      expect(promise).rejects.toMatchObject({type: {code: "XMSS_WORKER_EXIT", exitCode: 1}})
    );
    workers[0].emit("exit", 1);
    await Promise.all(failed);
    expect(logger.error).toHaveBeenCalledTimes(1);
    const next = pool.verifyMany([indexed], {priority: true});
    workers[1].emit("message", [[true]]);
    expect(await next).toEqual([true]);
  });

  it("rejects truncated or malformed results instead of reporting invalid signatures", async () => {
    for (const reply of [[], [[]], [[1]], [new Array<boolean>(1)]]) {
      const result = pool.verifyMany([indexed], {priority: true});
      workers[0].emit("message", reply);
      await expect(result, JSON.stringify(reply)).rejects.toThrow("Invalid XMSS worker result");
    }
  });
});
