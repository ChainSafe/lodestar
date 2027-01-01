import {routes} from "@lodestar/api";
import {CheckpointWithHex, IForkChoice} from "@lodestar/fork-choice";
import {type PubkeyCache} from "@lodestar/native/pubkeys";
import {GENESIS_SLOT} from "@lodestar/params";
import {IBeaconStateView, IBeaconStateViewGloas, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {
  BLSPubkey,
  BuilderIndex,
  Epoch,
  PubkeyHex,
  RootHex,
  Slot,
  ValidatorIndex,
  getValidatorStatus,
  phase0,
} from "@lodestar/types";
import {byteArrayEquals, fromHex, isRootHex, toHex, toPubkeyHex} from "@lodestar/utils";
import {IBeaconChain} from "../../../../chain/index.js";
import {GENESIS_EPOCH} from "../../../../constants/index.js";
import {IBeaconSync} from "../../../../sync/index.js";
import {isOptimisticBlock} from "../../../../util/forkChoice.js";
import {getStateSlotFromBytes} from "../../../../util/multifork.js";
import {ApiError, ValidationError} from "../../errors.js";
import {notWhileSyncing} from "../../utils.js";

export function resolveStateId(
  forkChoice: IForkChoice,
  stateId: routes.beacon.StateId
): RootHex | Slot | CheckpointWithHex {
  if (stateId === "head") {
    return forkChoice.getHead().stateRoot;
  }

  if (stateId === "genesis") {
    return GENESIS_SLOT;
  }

  if (stateId === "finalized") {
    return forkChoice.getFinalizedCheckpoint();
  }

  if (stateId === "justified") {
    return forkChoice.getJustifiedCheckpoint();
  }

  if (typeof stateId === "string" && stateId.startsWith("0x")) {
    if (!isRootHex(stateId)) {
      throw new ValidationError(`Invalid state id '${stateId}'`, "stateId");
    }
    // Fork choice and the state caches compare lowercase hex
    return stateId.toLowerCase();
  }

  // id must be slot
  const blockSlot = parseInt(String(stateId), 10);
  if (Number.isNaN(blockSlot) && Number.isNaN(blockSlot - 0)) {
    throw new ValidationError(`Invalid state id '${stateId}'`, "stateId");
  }

  return blockSlot;
}

export async function getStateResponseWithRegen(
  chain: IBeaconChain,
  sync: IBeaconSync,
  inStateId: routes.beacon.StateId
): Promise<{state: IBeaconStateView | Uint8Array; executionOptimistic: boolean; finalized: boolean}> {
  // "head", "finalized" and "justified" resolve to already-available cached states, and "genesis" to a
  // historical DB read - none trigger the forward regen that can walk back past the block-root window
  // (SLOTS_PER_HISTORICAL_ROOT) and wedge a far-behind node. Keep serving those (node observability,
  // dashboards, validator client checks) even while syncing; guard only the regen-capable lookups.
  if (inStateId !== "head" && inStateId !== "finalized" && inStateId !== "justified" && inStateId !== "genesis") {
    notWhileSyncing(chain, sync.state);
  }

  if (inStateId === "head") {
    const head = chain.forkChoice.getHead();
    // Head block's post-state is not cached after init from an anchor state at a skipped boundary slot,
    // it does not exist anywhere and regen has no seed for it, serve the closest head state instead
    const state = chain.regen.getStateSync(head.stateRoot) ?? chain.getHeadState();
    const finalizedEpoch = chain.forkChoice.getFinalizedCheckpoint().epoch;
    return {
      state,
      // The head can be the FULL variant, a state reports the status of the payload its block builds on
      executionOptimistic: isOptimisticBlock(chain.forkChoice.getBlockHexDefaultStatus(head.blockRoot) ?? head),
      finalized: state.epoch <= finalizedEpoch && finalizedEpoch !== GENESIS_EPOCH,
    };
  }

  const stateId = resolveStateId(chain.forkChoice, inStateId);

  const finalizedCheckpoint = chain.forkChoice.getFinalizedCheckpoint();
  if (stateId === computeStartSlotAtEpoch(finalizedCheckpoint.epoch)) {
    // If finality lags, this state is only on disk and regen for the API does not read states from disk
    const res = await chain.getStateOrBytesByCheckpoint(finalizedCheckpoint);
    const slot = res && (res.state instanceof Uint8Array ? getStateSlotFromBytes(res.state) : res.state.slot);
    // The state of an anchor checkpoint can be from before the epoch start slot, regen has to advance it
    if (res && slot === stateId) {
      return res;
    }
  }

  const res =
    typeof stateId === "string"
      ? await chain.getStateByStateRoot(stateId, {allowRegen: true})
      : typeof stateId === "number"
        ? stateId > chain.clock.currentSlot
          ? null // Don't try to serve future slots
          : stateId >= chain.forkChoice.getFinalizedBlock().slot
            ? await chain.getStateBySlot(stateId, {allowRegen: true})
            : await chain.getHistoricalStateBySlot(stateId)
        : await chain.getStateOrBytesByCheckpoint(stateId);

  if (!res) {
    if (
      typeof stateId === "number" &&
      stateId < chain.forkChoice.getFinalizedBlock().slot &&
      !chain.opts.serveHistoricalState
    ) {
      throw new ApiError(404, "Historical state regen is not enabled, set --serveHistoricalState to fetch this data");
    }
    throw new ApiError(404, `State not found for id '${inStateId}'`);
  }

  return res;
}

export function toValidatorResponse(
  index: ValidatorIndex,
  validator: phase0.Validator,
  balance: number,
  currentEpoch: Epoch
): routes.beacon.ValidatorResponse {
  return {
    index,
    status: getValidatorStatus(validator, balance, currentEpoch),
    balance,
    validator,
  };
}

type StateBuilderIndexResponse =
  | {valid: true; builderIndex: BuilderIndex}
  | {valid: false; code: number; reason: string};

export function getBuilderIndexByPubkey(state: IBeaconStateViewGloas): Map<string, BuilderIndex> {
  const builderIndexByPubkey = new Map<string, BuilderIndex>();
  const buildersLength = state.getBuildersLength();
  for (let builderIndex = 0; builderIndex < buildersLength; builderIndex++) {
    const pubkeyHex = toHex(state.getBuilder(builderIndex).pubkey);
    if (!builderIndexByPubkey.has(pubkeyHex)) {
      builderIndexByPubkey.set(pubkeyHex, builderIndex);
    }
  }
  return builderIndexByPubkey;
}

export function getStateBuilderIndex(
  id: routes.beacon.BuilderId | BLSPubkey,
  state: IBeaconStateViewGloas,
  getBuilderIndexByPubkeyMap: () => Map<string, BuilderIndex>
): StateBuilderIndexResponse {
  if (typeof id === "string") {
    // mutate `id` and fallthrough to below
    if (id.startsWith("0x")) {
      try {
        id = fromHex(id);
      } catch (_e) {
        return {valid: false, code: 400, reason: "Invalid pubkey hex encoding"};
      }
    } else {
      id = Number(id);
    }
  }

  if (typeof id === "number") {
    const builderIndex = id;
    // builder is invalid or added later than given stateId
    if (!Number.isSafeInteger(builderIndex) || builderIndex < 0) {
      return {valid: false, code: 400, reason: "Invalid builder index"};
    }
    if (builderIndex >= state.getBuildersLength()) {
      return {valid: false, code: 404, reason: "Builder index from future state"};
    }
    return {valid: true, builderIndex};
  }

  // typeof id === Uint8Array
  const builderIndex = getBuilderIndexByPubkeyMap().get(toHex(id));
  if (builderIndex === undefined) {
    return {valid: false, code: 404, reason: "Builder pubkey not found in state"};
  }
  return {valid: true, builderIndex};
}

export function filterStateValidatorsByStatus(
  statuses: string[],
  state: IBeaconStateView,
  pubkeyCache: PubkeyCache,
  currentEpoch: Epoch
): routes.beacon.ValidatorResponse[] {
  const responses: routes.beacon.ValidatorResponse[] = [];
  const validators = state.getValidatorsByStatus(new Set(statuses), currentEpoch);
  // The cache does not have the last validators of the state if they are not activated
  const uncachedIndices = new Map<PubkeyHex, ValidatorIndex>();
  for (let i = pubkeyCache.size; i < state.validatorCount; i++) {
    uncachedIndices.set(toPubkeyHex(state.getValidator(i).pubkey), i);
  }
  for (const validator of validators) {
    const validatorIndex = pubkeyCache.getIndex(validator.pubkey) ?? uncachedIndices.get(toPubkeyHex(validator.pubkey));
    if (validatorIndex !== undefined && validatorIndex < state.validatorCount) {
      responses.push(toValidatorResponse(validatorIndex, validator, state.getBalance(validatorIndex), currentEpoch));
    }
  }
  return responses;
}

type StateValidatorIndexResponse =
  | {valid: true; validatorIndex: ValidatorIndex}
  | {valid: false; code: number; reason: string};

export function getStateValidatorIndex(
  id: routes.beacon.ValidatorId | BLSPubkey,
  state: IBeaconStateView,
  pubkeyCache: PubkeyCache
): StateValidatorIndexResponse {
  if (typeof id === "string") {
    // mutate `id` and fallthrough to below
    if (id.startsWith("0x")) {
      try {
        id = fromHex(id);
      } catch (_e) {
        return {valid: false, code: 400, reason: "Invalid pubkey hex encoding"};
      }
    } else {
      id = Number(id);
    }
  }

  if (typeof id === "number") {
    const validatorIndex = id;
    // validator is invalid or added later than given stateId
    if (!Number.isSafeInteger(validatorIndex) || validatorIndex < 0) {
      return {valid: false, code: 400, reason: "Invalid validator index"};
    }
    if (validatorIndex >= state.validatorCount) {
      return {valid: false, code: 404, reason: "Validator index from future state"};
    }
    return {valid: true, validatorIndex};
  }

  // typeof id === Uint8Array
  let validatorIndex = pubkeyCache.getIndex(id);
  // The cache does not have the last validators of the state if they are not activated
  for (let i = pubkeyCache.size; validatorIndex === null && i < state.validatorCount; i++) {
    if (byteArrayEquals(state.getValidator(i).pubkey, id)) validatorIndex = i;
  }
  if (validatorIndex === null) {
    return {valid: false, code: 404, reason: "Validator pubkey not found in state"};
  }
  if (validatorIndex >= state.validatorCount) {
    return {valid: false, code: 404, reason: "Validator pubkey from future state"};
  }
  return {valid: true, validatorIndex};
}
