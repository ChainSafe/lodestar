import {Logger} from "@lodestar/utils";

/** A hook that keeps failing is logged once in this long, with how often it failed in between */
const HOOK_FAILURE_LOG_INTERVAL_MS = 60_000;

/** Instrumentation failures cannot block imports or publication. */
export class TelemetryGuard {
  private readonly failures = new Map<string, {loggedMs: number; unlogged: number}>();

  constructor(private readonly logger: Logger) {}

  /** What `fn` returns, or undefined if it throws */
  run<T>(hook: string, fn: () => T): T | undefined {
    try {
      return fn();
    } catch (e) {
      this.failed(hook, e);
      return undefined;
    }
  }

  /** `hook` threw `e`, or what it began rejected with it */
  failed(hook: string, e: unknown): void {
    try {
      const nowMs = Date.now();
      const failure = this.failures.get(hook);
      if (failure && nowMs - failure.loggedMs < HOOK_FAILURE_LOG_INTERVAL_MS) {
        failure.unlogged++;
        return;
      }
      this.failures.set(hook, {loggedMs: nowMs, unlogged: 0});
      this.logger.warn("Telemetry hook failed", {hook, unlogged: failure?.unlogged ?? 0}, e as Error);
    } catch {
      // A logger that throws is not to be heard of either
    }
  }
}
