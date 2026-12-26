import {Worker} from "node:worker_threads";
import {XMSS_SIGNATURE_SIZE, XMSS_VERIFY_MANY_MAX_SETS} from "@lodestar/native/xmss";
import type {ISignatureSet} from "@lodestar/state-transition";
import {LodestarError, type Logger, defer} from "@lodestar/utils";
import type {Metrics} from "../../metrics/index.js";
import {LinkedList} from "../../util/array.js";
import {QueueError, QueueErrorCode} from "../../util/queue/index.js";
import {defaultPoolSize} from "../bls/multithread/poolSize.js";
import {
  type IXmssVerifier,
  type NativeSet,
  type WorkerResult,
  type XmssVerifyOpts,
  snapshotSet,
  verifyOnMainThread,
} from "./verifier.js";

const workerUrl = new URL(
  process.env.NODE_ENV === "test" ? "../../../lib/chain/xmss/worker.js" : "./worker.js",
  import.meta.url
);

// At most 18.4 MiB of key, message and signature bytes, including dispatched jobs.
const MAX_PENDING_SETS = 8192;

type Job = {
  sets: NativeSet[];
  signatures: ArrayBuffer;
  submitted: number;
  result: ReturnType<typeof defer<boolean[]>>;
};

type Dispatch = {
  jobs: Job[];
  started: number;
};

export class XmssMultiThreadWorkerPool implements IXmssVerifier {
  private readonly workerCount: number;
  private readonly logger: Logger;
  private readonly metrics: Metrics | null;
  private readonly workers = new Set<Worker>();
  private readonly active = new Map<Worker, Dispatch>();
  private readonly priority = new LinkedList<Job>();
  private readonly normal = new LinkedList<Job>();
  private pendingSets = 0;
  private scheduled?: NodeJS.Immediate;
  private closePromise?: Promise<void>;

  constructor(
    {xmssWorkerCount = Math.max(defaultPoolSize - 1, 1)}: {xmssWorkerCount?: number},
    {logger, metrics}: {logger: Logger; metrics: Metrics | null}
  ) {
    if (!Number.isSafeInteger(xmssWorkerCount) || xmssWorkerCount < 1) {
      throw new RangeError("Invalid XMSS worker count");
    }
    this.workerCount = xmssWorkerCount;
    this.logger = logger;
    this.metrics = metrics;
    metrics?.xmss.pendingSets.addCollect((gauge) => gauge.set(this.pendingSets));
    metrics?.xmss.workersBusy.addCollect((gauge) => gauge.set(this.active.size));
  }

  canAcceptWork(): boolean {
    return (
      this.closePromise === undefined &&
      this.active.size < this.workerCount &&
      this.pendingSets + XMSS_VERIFY_MANY_MAX_SETS <= MAX_PENDING_SETS
    );
  }

  async verifyMany(sets: readonly ISignatureSet[], opts: XmssVerifyOpts = {}): Promise<boolean[]> {
    const {priority, verifyOnMainThread: onMainThread} = opts;
    if (this.closePromise !== undefined) throw new QueueError({code: QueueErrorCode.QUEUE_ABORTED});
    if (onMainThread) return verifyOnMainThread(sets, this.metrics);
    const count = sets.length;
    if (count === 0) return [];
    if (count > MAX_PENDING_SETS - this.pendingSets) {
      this.metrics?.xmss.rejectedSets.inc(count);
      throw new QueueError({code: QueueErrorCode.QUEUE_MAX_LENGTH});
    }

    const submitted = performance.now();
    const jobs: Job[] = [];
    // Reserve the entire request and snapshot it before making any chunk runnable.
    this.pendingSets += count;
    try {
      for (let start = 0; start < count; start += XMSS_VERIFY_MANY_MAX_SETS) {
        const chunk: NativeSet[] = [];
        const end = Math.min(count, start + XMSS_VERIFY_MANY_MAX_SETS);
        // Transfer one owned buffer per job. A caller's views can share a backing buffer with other requests.
        const signatures = new ArrayBuffer((end - start) * XMSS_SIGNATURE_SIZE);
        for (let i = start; i < end; i++) {
          const signature = new Uint8Array(signatures, (i - start) * XMSS_SIGNATURE_SIZE, XMSS_SIGNATURE_SIZE);
          chunk.push(snapshotSet(sets[i], signature));
        }
        jobs.push({sets: chunk, signatures, submitted, result: defer<boolean[]>()});
      }
      if (this.closePromise !== undefined) throw new QueueError({code: QueueErrorCode.QUEUE_ABORTED});
    } catch (e) {
      this.pendingSets -= count;
      throw e;
    }

    const queue = priority ? this.priority : this.normal;
    for (const job of jobs) queue.push(job);
    if (priority) {
      this.dispatch();
    } else {
      this.scheduled ??= setImmediate(() => {
        this.scheduled = undefined;
        this.dispatch();
      });
    }
    return (await Promise.all(jobs.map((job) => job.result.promise))).flat();
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    if (this.scheduled) clearImmediate(this.scheduled);
    const aborted = new QueueError({code: QueueErrorCode.QUEUE_ABORTED});
    this.rejectQueued(aborted);
    for (const {jobs} of this.active.values()) this.rejectJobs(jobs, aborted);
    this.active.clear();
    this.closePromise = Promise.all(Array.from(this.workers, (worker) => this.terminate(worker))).then(() => {});
    this.workers.clear();
    return this.closePromise;
  }

  private dispatch(): void {
    while (this.priority.length + this.normal.length > 0 && this.active.size < this.workerCount) {
      let worker: Worker;
      try {
        worker = this.getIdleWorker();
      } catch (e) {
        this.rejectQueued(e as Error);
        return;
      }
      const queue = this.priority.length > 0 ? this.priority : this.normal;
      const jobs: Job[] = [];
      const started = performance.now();
      let count = 0;
      while (count < XMSS_VERIFY_MANY_MAX_SETS) {
        const job = queue.first();
        if (!job || count + job.sets.length > XMSS_VERIFY_MANY_MAX_SETS) break;
        queue.shift();
        jobs.push(job);
        count += job.sets.length;
        this.metrics?.xmss.queueWait.observe((started - job.submitted) / 1000);
      }
      this.active.set(worker, {jobs, started});
      this.metrics?.xmss.batchSize.observe(count);
      try {
        worker.postMessage(
          jobs.map((job) => job.sets),
          jobs.map((job) => job.signatures)
        );
      } catch (e) {
        this.active.delete(worker);
        this.rejectJobs(jobs, e as Error);
      }
    }
  }

  private getIdleWorker(): Worker {
    for (const worker of this.workers) {
      if (!this.active.has(worker)) return worker;
    }

    const worker = new Worker(workerUrl);
    this.workers.add(worker);
    worker.on("message", (results: WorkerResult[]) => this.complete(worker, results));
    worker.on("messageerror", (error) => {
      this.workerFailed(worker, error);
      void this.terminate(worker);
    });
    worker.on("error", (error) => this.workerFailed(worker, error));
    worker.on("exit", (exitCode) => {
      if (this.workers.has(worker)) this.workerFailed(worker, new LodestarError({code: "XMSS_WORKER_EXIT", exitCode}));
    });
    return worker;
  }

  private async terminate(worker: Worker): Promise<void> {
    try {
      await worker.terminate();
    } catch (e) {
      this.logger.error("Failed to terminate XMSS worker", {workerId: worker.threadId}, e as Error);
    }
  }

  private complete(worker: Worker, results: WorkerResult[]): void {
    const dispatch = this.active.get(worker);
    if (!dispatch) return;
    this.active.delete(worker);
    this.metrics?.xmss.verificationDuration.observe({thread: "worker"}, (performance.now() - dispatch.started) / 1000);
    const {jobs} = dispatch;
    if (!Array.isArray(results) || results.length !== jobs.length) {
      this.rejectJobs(jobs, new RangeError("Invalid XMSS worker result count"));
    } else {
      for (const [i, job] of jobs.entries()) {
        this.pendingSets -= job.sets.length;
        const result = results[i];
        if (
          Array.isArray(result) &&
          result.length === job.sets.length &&
          job.sets.every((_, index) => typeof result[index] === "boolean")
        ) {
          job.result.resolve(result);
        } else if (result && !Array.isArray(result) && result.error instanceof Error) {
          job.result.reject(Object.assign(result.error, {code: result.code}));
        } else {
          job.result.reject(new RangeError("Invalid XMSS worker result"));
        }
      }
    }
    this.dispatch();
  }

  private workerFailed(worker: Worker, error: Error): void {
    if (!this.workers.delete(worker)) return;
    this.logger.error("XMSS verification worker failed", {workerId: worker.threadId}, error);
    const dispatch = this.active.get(worker);
    if (dispatch) {
      this.active.delete(worker);
      this.rejectJobs(dispatch.jobs, error);
    }
    if (this.workers.size === 0) this.rejectQueued(error);
  }

  private rejectQueued(error: Error): void {
    for (const queue of [this.priority, this.normal]) {
      this.rejectJobs(queue, error);
      queue.clear();
    }
  }

  private rejectJobs(jobs: Iterable<Job>, error: Error): void {
    for (const job of jobs) {
      this.pendingSets -= job.sets.length;
      job.result.reject(error);
    }
  }
}
