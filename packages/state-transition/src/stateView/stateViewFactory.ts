import {BeaconConfig} from "@lodestar/config";
import bindings from "@lodestar/native";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {createCachedBeaconState} from "../cache/stateCache.js";
import {BeaconStateAllForks} from "../cache/types.js";
import {getStateTypeFromBytes} from "../util/sszBytes.js";
import {BeaconStateView} from "./beaconStateView.js";
import {IBeaconStateView, IBeaconStateViewNative} from "./interface.js";
import {NativeBeaconStateView} from "./nativeBeaconStateView.js";

// ---- createBeaconStateView (startup path) ----

type CreateBeaconStateViewOpts = {
  nativeStateTransition: boolean;
  config: BeaconConfig;
  stateBytes: Uint8Array;
};

/**
 * Create a BeaconStateView from raw SSZ bytes. Used at node startup.
 *
 * Caller must reserve pubkey capacity before calling this function.
 *
 * Set `nativeStateTransition: true` to use the native (Zig) implementation.
 */
export function createBeaconStateView(opts: CreateBeaconStateViewOpts): IBeaconStateView {
  if (opts.nativeStateTransition) {
    return createNativeBeaconStateView(opts.config, opts.stateBytes);
  }
  const {config, stateBytes} = opts;
  // The JS state transition refuses Izar states in createCachedBeaconState
  const state = getStateTypeFromBytes(config, stateBytes).deserializeToViewDU(stateBytes) as BeaconStateAllForks;
  const cachedState = createCachedBeaconState(state, {config, pubkeyCache}, {skipSyncPubkeys: false});
  return new BeaconStateView(cachedState);
}

// ---- createBeaconStateViewForHistoricalRegen (regen path) ----

type RegenNodeJSOpts = {
  nativeStateTransition: false;
  config: BeaconConfig;
  stateBytes: Uint8Array;
};

type RegenNativeOpts = {
  nativeStateTransition: true;
  config: BeaconConfig;
  stateBytes: Uint8Array;
};

/**
 * Create a BeaconStateView from raw SSZ bytes. Used in the historical state regen worker thread.
 *
 * Set `nativeStateTransition: true` to use the native (Zig) implementation.
 */
export function createBeaconStateViewForHistoricalRegen(opts: RegenNodeJSOpts | RegenNativeOpts): IBeaconStateView {
  if (opts.nativeStateTransition) {
    return createNativeBeaconStateView(opts.config, opts.stateBytes);
  }
  const {config, stateBytes} = opts;
  const state = getStateTypeFromBytes(config, stateBytes).deserializeToViewDU(stateBytes) as BeaconStateAllForks;
  const cachedState = createCachedBeaconState(state, {config, pubkeyCache}, {skipSyncPubkeys: true});
  return new BeaconStateView(cachedState);
}

function createNativeBeaconStateView(config: BeaconConfig, stateBytes: Uint8Array): IBeaconStateView {
  const nativeConfig = new bindings.BeaconConfig(config, config.genesisValidatorsRoot);
  return new NativeBeaconStateView(
    config,
    bindings.BeaconStateView.createFromBytes(stateBytes, nativeConfig) as IBeaconStateViewNative
  );
}
