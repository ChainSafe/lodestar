import {LodestarError, TimeoutError, retry, sleep, withTimeout} from "@lodestar/utils";
import {
  type BuildRequest,
  type BuiltPayload,
  type PayloadSource,
  PayloadSourceError,
  PayloadSourceErrorCode,
} from "./payloadSource.js";

const PREPARE_RETRY_DELAY = 100;

export type PayloadBuildJob = {
  /** Jobs with the same ID share one build and its result. */
  id: string;
  request: BuildRequest;
  /** Unix timestamp in milliseconds at which the prepared payload should be retrieved. */
  getPayloadAt: number;
};

export type PayloadOrchestratorOptions = {
  /** Maximum time in milliseconds to wait for payload retrieval. */
  getPayloadTimeout: number;
};

export enum PayloadOrchestratorErrorCode {
  PREPARE_DEADLINE_REACHED = "PAYLOAD_ORCHESTRATOR_ERROR_PREPARE_DEADLINE_REACHED",
  PREPARE_TIMEOUT = "PAYLOAD_ORCHESTRATOR_ERROR_PREPARE_TIMEOUT",
  GET_PAYLOAD_TIMEOUT = "PAYLOAD_ORCHESTRATOR_ERROR_GET_PAYLOAD_TIMEOUT",
}

export type PayloadOrchestratorErrorType =
  | {
      code: PayloadOrchestratorErrorCode.PREPARE_DEADLINE_REACHED;
      jobId: string;
      getPayloadAt: number;
    }
  | {
      code: PayloadOrchestratorErrorCode.PREPARE_TIMEOUT;
      jobId: string;
      lastError: string | null;
    }
  | {
      code: PayloadOrchestratorErrorCode.GET_PAYLOAD_TIMEOUT;
      jobId: string;
    };

export class PayloadOrchestratorError extends LodestarError<PayloadOrchestratorErrorType> {}

type RunningJob = {
  promise: Promise<BuiltPayload>;
  controller: AbortController;
};

/**
 * Prepares a payload and retrieves it at the requested time. A missing payload ID is retried until the
 * retrieval time, the execution client may not have imported the parent payload yet. Other errors fail the build.
 */
export class PayloadOrchestrator {
  private readonly jobs = new Map<string, RunningJob>();

  constructor(
    private readonly source: PayloadSource,
    private readonly options: PayloadOrchestratorOptions,
    private readonly signal: AbortSignal
  ) {
    // Each job has its own signal so that it can be aborted on its own, an abort of the orchestrator is forwarded
    // to all of them. Not AbortSignal.any(), Node retains every composite until the long-lived signal aborts.
    signal.addEventListener(
      "abort",
      () => {
        for (const {controller} of this.jobs.values()) {
          controller.abort();
        }
      },
      {once: true}
    );
  }

  run(job: PayloadBuildJob): Promise<BuiltPayload> {
    const {id} = job;
    let running = this.jobs.get(id);
    if (running === undefined) {
      const controller = new AbortController();
      if (this.signal.aborted) {
        controller.abort();
      }
      const promise = this.runJob(job, controller.signal).finally(() => {
        // An aborted job may already be replaced by a new job with the same ID
        if (this.jobs.get(id)?.controller === controller) {
          this.jobs.delete(id);
        }
      });
      running = {promise, controller};
      this.jobs.set(id, running);
    }
    return running.promise;
  }

  /**
   * Aborts the job with the given ID if it is running, its build fails with `ErrorAborted`.
   * A later job with the same ID starts a new build.
   */
  abort(id: string): void {
    const running = this.jobs.get(id);
    if (running !== undefined) {
      this.jobs.delete(id);
      running.controller.abort();
    }
  }

  private async runJob({id, request, getPayloadAt}: PayloadBuildJob, jobSignal: AbortSignal): Promise<BuiltPayload> {
    const prepareTimeout = getPayloadAt - Date.now();
    if (!(prepareTimeout > 0)) {
      throw new PayloadOrchestratorError(
        {code: PayloadOrchestratorErrorCode.PREPARE_DEADLINE_REACHED, jobId: id, getPayloadAt},
        `Payload preparation deadline reached jobId=${id} getPayloadAt=${getPayloadAt}`
      );
    }

    let lastError: Error | null = null;
    const handle = await withTimeout(
      (signal = jobSignal) =>
        retry(() => this.source.prepare(request, signal), {
          retries: Infinity,
          retryDelay: PREPARE_RETRY_DELAY,
          shouldRetry: (error) =>
            error instanceof PayloadSourceError && error.type.code === PayloadSourceErrorCode.NO_PAYLOAD_ID,
          onRetry: (error) => {
            lastError = error;
          },
          signal,
        }),
      prepareTimeout,
      jobSignal
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new PayloadOrchestratorError(
          {code: PayloadOrchestratorErrorCode.PREPARE_TIMEOUT, jobId: id, lastError: lastError?.message ?? null},
          `Payload preparation timed out jobId=${id} lastError=${lastError?.message}`
        );
      }
      throw error;
    });

    await sleep(getPayloadAt - Date.now(), jobSignal);

    return withTimeout(
      (signal = jobSignal) => this.source.getPayload(handle, signal),
      this.options.getPayloadTimeout,
      jobSignal
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) {
        throw new PayloadOrchestratorError({code: PayloadOrchestratorErrorCode.GET_PAYLOAD_TIMEOUT, jobId: id});
      }
      throw error;
    });
  }
}
