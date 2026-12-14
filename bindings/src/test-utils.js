import {beaconChain} from "./beacon-chain.js";

export function configureNativeChain(chainConfig, genesisValidatorsRoot = new Uint8Array(32)) {
  beaconChain.resetConfig();
  beaconChain.configure(chainConfig, genesisValidatorsRoot);
}
