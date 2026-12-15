/** Bytes of the seed a tree is derived from, all of its secret. */
export declare const VRF_SEED_SIZE: number;
/** Bytes of a secret, leaf or node. */
export declare const VRF_VALUE_SIZE: number;
export declare const VRF_TREE_DEPTH: number;
/** The deepest populated part a `VrfTree` builds. */
export declare const VRF_MAX_POPULATED_DEPTH: number;
/** The populated depth of the VRF tree of an interop validator, as Lighthouse's. */
export declare const VRF_INTEROP_POPULATED_DEPTH: number;

/**
 * The VRF tree of a seed with the leaves of its first `2^populatedDepth()` slots populated and the others zero, as
 * Lighthouse's `VrfTree`. Its root is the spec's `compute_vrf_root` only if all `2^VRF_TREE_DEPTH` are populated.
 */
export declare class VrfTree {
  /** The tree of `seed`, built on the JS thread: about `2^(populatedDepth + 1)` hashes. */
  static fromSeed(seed: Uint8Array, populatedDepth: number): VrfTree;
  /** Resolves with the tree of `seed`, built off the JS thread. */
  static build(seed: Uint8Array, populatedDepth: number): Promise<VrfTree>;
  root(): Uint8Array;
  populatedDepth(): number;
  /**
   * The RANDAO reveal for `slot`, the value of the SSZ `VRFProof`: its secret, then the Merkle branch of its leaf from
   * the bottom up. Throws from slot `2^populatedDepth()` on.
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
