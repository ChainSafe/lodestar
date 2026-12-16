/** Bytes of the seed a tree is derived from, all of its secret. */
export declare const VRF_SEED_SIZE: number;
/** Bytes of a secret, leaf or node. */
export declare const VRF_VALUE_SIZE: number;
export declare const VRF_TREE_DEPTH: number;
/** The most slots a `VrfTree` spans. */
export declare const VRF_MAX_RANGE_SLOTS: number;
/** The slots of the VRF tree of an interop validator. */
export declare const VRF_INTEROP_FIRST_SLOT: number;
export declare const VRF_INTEROP_LAST_SLOT: number;

/**
 * The VRF tree of a seed pruned to the slots `firstSlot()..=lastSlot()`, as leanVRF's `VrfKey.from_seed_pruned`: the
 * root depends on the range too, so every party that builds or checks a validator's root uses the same range.
 */
export declare class VrfTree {
  /** The tree of `seed`, built while the JS thread waits: about two hashes per slot, on threads of its own. */
  static fromSeed(seed: Uint8Array, firstSlot: number, lastSlot: number): VrfTree;
  /** Resolves with the tree of `seed`, built off the JS thread. */
  static build(seed: Uint8Array, firstSlot: number, lastSlot: number): Promise<VrfTree>;
  root(): Uint8Array;
  firstSlot(): number;
  lastSlot(): number;
  /**
   * The RANDAO reveal for `slot`, the value of the SSZ `VRFProof`: its secret, then the Merkle branch of its leaf from
   * the bottom up. Throws outside the tree's slots.
   */
  proof(slot: number): Uint8Array[];
}

/**
 * Whether `proof` reveals the secret that the leaf at index `slot` of the tree under `root` commits to. Throws on a
 * wrong length.
 */
export declare function vrfVerify(root: Uint8Array, slot: number, proof: Uint8Array[]): boolean;

/** The VRF seed of the interop validator with `blsSecretKey`: `sha256("vrf-seed" || blsSecretKey)`. */
export declare function vrfInteropSeed(blsSecretKey: Uint8Array): Uint8Array;
