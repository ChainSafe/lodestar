import bindings from "./bindings.js";

const native = bindings.beaconChain;

/** @type {import("./beacon-chain.d.ts").BeaconChain} */
export const beaconChain = {
  configure(chainConfig, genesisValidatorsRoot) {
    native.configure(chainConfig, genesisValidatorsRoot);
  },

  resetConfig() {
    native.resetConfig();
  },
};
