import {MetricsRegisterExtra} from "@lodestar/utils";

export type FastConfirmationMetrics = ReturnType<typeof getFastConfirmationMetrics>;

export enum FastConfirmationSteps {
  buildCache = "buildCache",
  buildSnapshot = "buildSnapshot",
  runRules = "runRules",
}

export function getFastConfirmationMetrics(register: MetricsRegisterExtra) {
  return {
    fastConfirmation: {
      totalDuration: register.histogram({
        name: "lodestar_fast_confirmation_duration_seconds",
        help: "Time to run Fast Confirmation Rule algorithm",
        buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 2],
      }),
      stepsDuration: register.histogram<{step: FastConfirmationSteps}>({
        name: "lodestar_fast_confirmation_steps_duration_seconds",
        help: "Time to run Fast Confirmation Steps",
        buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 2],
        labelNames: ["step"],
      }),
      confirmedEpoch: register.gauge({
        name: "lodestar_fast_confirmation_confirmed_epoch",
        help: "Current confirmed epoch from fast confirmation",
      }),
      votesTracked: register.gauge({
        name: "lodestar_fast_confirmation_votes_tracked",
        help: "Number of checkpoint votes tracked by fast confirmation",
      }),
      paused: register.gauge({
        name: "lodestar_fast_confirmation_paused",
        help: "Whether the fast confirmation rule is paused (1 while node is syncing, 0 while running)",
      }),
      resets: register.counter({
        name: "lodestar_fast_confirmation_resets_total",
        help: "Total number of fast confirmation resets (any cause)",
      }),
      skippedSlots: register.counter({
        name: "lodestar_fast_confirmation_skipped_slots_total",
        help: "Total number of slots whose fast confirmation run was skipped because a later slot tick came first",
      }),
      // Standardized Fast Confirmation metrics
      slot: register.gauge({
        name: "beacon_fast_confirmation_slot",
        help: "Slot of the most recent confirmed block",
      }),
      reorgs: register.counter({
        name: "beacon_fast_confirmation_reorgs_total",
        help: "Total number of confirmed block reorganizations",
      }),
      fallbacks: register.counter({
        name: "beacon_fast_confirmation_fallbacks_total",
        help: "Total number of fallbacks to finality",
      }),
      restarts: register.counter({
        name: "beacon_fast_confirmation_restarts_total",
        help: "Total number of restarts from a safe unrealized justified block",
      }),
    },
  };
}
