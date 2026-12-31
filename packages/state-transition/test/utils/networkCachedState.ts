import {NetworkName} from "@lodestar/config/networks";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {getNetworkCachedStateBytes} from "@lodestar/test-utils";
import {BeaconStateAllForks, CachedBeaconStateAllForks} from "../../src/index.js";
import {testCachePath} from "../../src/testUtils/cache.js";
import {createCachedBeaconStateTest} from "../../src/testUtils/state.js";

export async function getNetworkCachedState(network: NetworkName, slot: number): Promise<CachedBeaconStateAllForks> {
  const {config, bytes} = await getNetworkCachedStateBytes(network, slot, testCachePath);
  pubkeyCache.reset();
  const state = config.getForkTypes(slot).BeaconState.deserializeToViewDU(bytes) as BeaconStateAllForks;
  return createCachedBeaconStateTest(state, config);
}
