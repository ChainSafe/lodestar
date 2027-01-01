import {BeaconConfig} from "@lodestar/config";
import {
  DataAvailabilityStatus,
  ExecutionPayloadStatus,
  IBeaconStateView,
  createBeaconStateViewForHistoricalRegen,
} from "@lodestar/state-transition";
import {byteArrayEquals} from "@lodestar/utils";
import {IBeaconDb} from "../../../db/index.js";
import {HistoricalStateRegenMetrics} from "./metrics.js";
import {RegenErrorType} from "./types.js";

/**
 * Get the nearest BeaconState at or before a slot
 */
export async function getNearestState(
  slot: number,
  config: BeaconConfig,
  db: IBeaconDb,
  nativeStateTransition: boolean
): Promise<IBeaconStateView> {
  const stateBytesArr = await db.stateArchive.binaries({limit: 1, lte: slot, reverse: true});
  if (!stateBytesArr.length) {
    throw new Error("No near state found in the database");
  }

  const stateBytes = stateBytesArr[0];
  return createBeaconStateViewForHistoricalRegen({nativeStateTransition: nativeStateTransition, config, stateBytes});
}

/**
 * Get and regenerate a historical state
 */
export async function getHistoricalState(
  slot: number,
  config: BeaconConfig,
  db: IBeaconDb,
  nativeStateTransition: boolean,
  metrics?: HistoricalStateRegenMetrics
): Promise<Uint8Array> {
  const regenTimer = metrics?.regenTime.startTimer();

  const loadStateTimer = metrics?.loadStateTime.startTimer();
  let state = await getNearestState(slot, config, db, nativeStateTransition).catch((e) => {
    metrics?.regenErrorCount.inc({reason: RegenErrorType.loadState});
    throw e;
  });
  loadStateTimer?.();

  try {
    const transitionTimer = metrics?.stateTransitionTime.startTimer();
    let blockCount = 0;
    for await (const block of db.blockArchive.valuesStream({gt: state.slot, lte: slot})) {
      // Pruned history keeps the genesis state but not the blocks after it, without this check the
      // first block would only be rejected after processing every slot in between
      if (
        blockCount === 0 &&
        !byteArrayEquals(block.message.parentRoot, state.computeAnchorCheckpoint().checkpoint.root)
      ) {
        metrics?.regenErrorCount.inc({reason: RegenErrorType.blockProcessing});
        throw Error(`Archived blocks do not extend nearest state slot=${state.slot} blockSlot=${block.message.slot}`);
      }
      let postState: IBeaconStateView;
      try {
        postState = state.stateTransition(
          {block},
          {
            verifyProposer: false,
            verifySignatures: false,
            verifyStateRoot: false,
            executionPayloadStatus: ExecutionPayloadStatus.valid,
            dataAvailabilityStatus: DataAvailabilityStatus.Available,
          },
          {metrics: metrics?.stateTransition}
        );
      } catch (e) {
        metrics?.regenErrorCount.inc({reason: RegenErrorType.blockProcessing});
        throw e;
      }
      const preState = state;
      state = postState;
      preState.release();
      blockCount++;
      if (!byteArrayEquals(state.hashTreeRoot(), block.message.stateRoot)) {
        metrics?.regenErrorCount.inc({reason: RegenErrorType.invalidStateRoot});
      }
    }
    metrics?.stateTransitionBlocks.observe(blockCount);
    transitionTimer?.();

    if (state.slot !== slot) {
      throw Error(`Failed to generate historical state for slot ${slot}`);
    }

    const serializeTimer = metrics?.stateSerializationTime.startTimer();
    const stateBytes = state.serialize();
    serializeTimer?.();

    regenTimer?.();
    return stateBytes;
  } finally {
    state.release();
  }
}
