import bindings from "./bindings.js";

const vrf = bindings.vrf;

export const VRF_SEED_SIZE = vrf.SEED_SIZE;
export const VRF_VALUE_SIZE = vrf.VALUE_SIZE;
export const VRF_TREE_DEPTH = vrf.TREE_DEPTH;
export const VRF_MAX_POPULATED_DEPTH = vrf.MAX_POPULATED_DEPTH;
export const VRF_INTEROP_POPULATED_DEPTH = vrf.INTEROP_POPULATED_DEPTH;

export const VrfTree = vrf.VrfTree;

export const vrfVerify = vrf.verify;
export const vrfInteropSeed = vrf.interopSeed;
