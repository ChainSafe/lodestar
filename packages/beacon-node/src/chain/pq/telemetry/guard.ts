import {Logger} from "@lodestar/utils";

/** A hook that keeps failing is logged once in this long, with how often it failed in between */
const HOOK_FAILURE_LOG_INTERVAL_MS = 60_000;

/** The hooks of the session and of each family, the bounded vocabulary their failures are counted by */
export const SESSION_HOOKS = ["reannounce", "close"] as const;
export const CL_HOOKS = [
  "cl.received",
  "cl.retry",
  "cl.attempt.onSubmitted",
  "cl.attempt.onQueued",
  "cl.attempt.onDropped",
  "cl.attempt.onCancelled",
  "cl.attempt.onGated",
  "cl.attempt.onIgnoredInline",
  "cl.attempt.onHeld",
  "cl.attempt.onDecodeStart",
  "cl.attempt.onDecodeFailed",
  "cl.attempt.onNotDecoded",
  "cl.attempt.onDecoded",
  "cl.attempt.onValidationStart",
  "cl.attempt.onAccepted",
  "cl.attempt.onRefused",
  "cl.attempt.expire",
  "cl.expireAttempts",
  "cl.noteSubmission",
  "cl.blockPublication",
  "cl.envelopePublication",
  "cl.publicationExpiry",
  "cl.interrupt",
  "cl.blockImported",
  "cl.blocksNotImported",
  "cl.blockRetry",
  "cl.handOver",
  "cl.envelopeNotImported",
  "cl.envelopeDataAvailability",
  "cl.envelopeExecution",
  "cl.envelopeImported",
] as const;
export const VOTE_HOOKS = [
  "votes.received",
  "votes.publication",
  "votes.publicationExpiry",
  "votes.known",
  "votes.attnetSubscription",
  "votes.countLoss",
] as const;
export const ORBIT_HOOKS = [
  "orbit.proposal",
  "orbit.proposal.build",
  "orbit.proposal.headProposer",
  "orbit.proposal.proposer",
  "orbit.proposal.close",
  "orbit.packing.start",
  "orbit.packing.finish",
  "orbit.verification",
  "orbit.verification.close",
] as const;
export const ORBIT_DUTY_HOOKS = [
  "orbit.duty.discovered",
  "orbit.duty.removed",
  "orbit.duty.proposal",
  "orbit.duty.expire",
  "orbit.duty.shutdown",
] as const;
export type TelemetryHook =
  | (typeof SESSION_HOOKS)[number]
  | (typeof CL_HOOKS)[number]
  | (typeof VOTE_HOOKS)[number]
  | (typeof ORBIT_HOOKS)[number]
  | (typeof ORBIT_DUTY_HOOKS)[number];

/** Instrumentation failures cannot block imports or publication. */
export class TelemetryGuard<Hook extends string = string> {
  private readonly failures = new Map<Hook, {loggedMs: number; unlogged: number}>();

  /** `countFailure` is told of every failure, the observation of which the hook lost */
  constructor(
    private readonly logger: Logger,
    private readonly countFailure?: (hook: Hook) => void
  ) {}

  /** What `fn` returns, or undefined if it throws */
  run<T>(hook: Hook, fn: () => T): T | undefined {
    try {
      return fn();
    } catch (e) {
      this.failed(hook, e);
      return undefined;
    }
  }

  /** `hook` threw `e`, or what it began rejected with it */
  failed(hook: Hook, e: unknown): void {
    try {
      this.countFailure?.(hook);
    } catch {
      // A counter that throws loses the count, not the log
    }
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
