import {IClock, computeEpochAtSlot, isStartSlotOfEpoch} from "@lodestar/state-transition";
import {Epoch, Slot} from "@lodestar/types";
import {SyncingStatusTracker} from "./syncingStatusTracker.js";

/**
 * Run duties tasks every epoch and after the beacon node resynced. If they fail, run them again in the next slot,
 * otherwise validators could miss their duties until the next epoch.
 *
 * @param runDutiesTasks must resolve to false if duties could not be fetched
 */
export function scheduleDutiesTasks(
  clock: IClock,
  syncingStatusTracker: SyncingStatusTracker,
  runDutiesTasks: (epoch: Epoch) => Promise<boolean>
): void {
  // Runs can overlap, e.g. at an epoch boundary. Only the result of the latest one counts, even if it finishes first
  let latestRun = {hasFailed: false};

  const run = async (epoch: Epoch): Promise<void> => {
    const currentRun = {hasFailed: false};
    latestRun = currentRun;
    currentRun.hasFailed = !(await runDutiesTasks(epoch));
  };

  const runAtSlot = async (slot: Slot): Promise<void> => {
    // Skip on first slot of epoch since tasks are already scheduled
    if (!isStartSlotOfEpoch(slot)) {
      await run(computeEpochAtSlot(slot));
    }
  };

  clock.runEveryEpoch(run);
  syncingStatusTracker.runOnResynced(runAtSlot);
  clock.runEverySlot(async (slot) => {
    // Avoid failing every slot while the node is syncing or unreachable. The tasks run once it is resynced
    if (latestRun.hasFailed && syncingStatusTracker.isNodeSynced()) {
      await runAtSlot(slot);
    }
  });
}
