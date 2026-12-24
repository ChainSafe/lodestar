import {BeaconConfig, ChainForkConfig, createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName, isForkPostIzar} from "@lodestar/params";
import {
  BeaconStateAllForks,
  BeaconStateView,
  IBeaconStateView,
  createBeaconStateView,
  createCachedBeaconState,
} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {createCachedBeaconStateTest} from "../../utils/cachedBeaconState.js";

/**
 * Creates the state-view implementation used by state-transition spec tests.
 *
 * When `LODESTAR_NATIVE_STATE_TRANSITION=true`, this wraps the fixture state bytes in a
 * `NativeBeaconStateView` and uses the native view for `stateTransition` and
 * `processSlots` instance methods.
 *
 * Otherwise it returns the normal Lodestar `BeaconStateView` backed by a test cached state.
 */
export function createBeaconStateViewForTest(
  fork: ForkName,
  state: BeaconStateAllForks,
  chainConfig: ChainForkConfig = getConfig(fork)
): IBeaconStateView {
  if (nativeStateTransition) {
    pubkeyCache.ensureCapacity(state.validators.length);
    return createBeaconStateView({
      nativeStateTransition: true,
      config: createBeaconConfig(chainConfig, state.genesisValidatorsRoot),
      stateBytes: state.serialize(),
    });
  }

  return new BeaconStateView(createCachedBeaconStateTest(state, chainConfig));
}

/** The anchor state of a fork choice test. Izar has no JS state transition, so its states are always native */
export function createAnchorStateView(
  fork: ForkName,
  anchorState: BeaconStateAllForks,
  config: BeaconConfig
): IBeaconStateView {
  if (isForkPostIzar(fork)) {
    pubkeyCache.ensureCapacity(anchorState.validators.length);
    return createBeaconStateView({nativeStateTransition: true, config, stateBytes: anchorState.serialize()});
  }

  pubkeyCache.syncPubkeys(anchorState.validators.getAllReadonlyValues());
  return new BeaconStateView(createCachedBeaconState(anchorState, {config, pubkeyCache}, {skipSyncPubkeys: true}));
}

/**
 * Converts a spec-test state view back into the SSZ tree-view shape expected by
 * `expectEqualBeaconState()`.
 *
 * The native and non-native runners both operate through `IBeaconStateView`,
 * but the spec-test comparison utilities still compare `BeaconStateAllForks`
 * values.
 **/
export function stateViewToBeaconState(fork: ForkName, state: IBeaconStateView): BeaconStateAllForks {
  try {
    return ssz[fork].BeaconState.deserializeToViewDU(state.serialize()) as BeaconStateAllForks;
  } finally {
    state.release();
  }
}

/**
 * Creates a replacement state view and releases the input view.
 *
 * State transition methods return a new view without releasing the input view.
 * The caller owns the returned view and must release that view separately.
 * Do not use `state` after this function returns or throws.
 */
export function replaceStateViewForTest(
  state: IBeaconStateView,
  createNextState: (state: IBeaconStateView) => IBeaconStateView
): IBeaconStateView {
  try {
    return createNextState(state);
  } finally {
    state.release();
  }
}

/**
 * Spec-test-only native transition toggle.
 *
 * Production native selection is made by constructing the initial `IBeaconStateView`
 * at boot. Spec tests still start from SSZ fixtures so we need an environment variable to opt
 * into the native runner.
 */
export const nativeStateTransition = process.env.LODESTAR_NATIVE_STATE_TRANSITION === "true";
