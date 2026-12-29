import bindings from "./bindings.js";

const vrf = bindings.vrf;

export const VRF_SEED_SIZE = vrf.SEED_SIZE;
export const VRF_VALUE_SIZE = vrf.VALUE_SIZE;
export const VRF_TREE_DEPTH = vrf.TREE_DEPTH;
export const VRF_MAX_RANGE_SLOTS = vrf.MAX_RANGE_SLOTS;
export const VRF_INTEROP_FIRST_SLOT = vrf.INTEROP_FIRST_SLOT;
export const VRF_INTEROP_LAST_SLOT = vrf.INTEROP_LAST_SLOT;

export const VrfTree = vrf.VrfTree;

export const vrfVerify = vrf.verify;
export const vrfInteropSeed = vrf.interopSeed;
