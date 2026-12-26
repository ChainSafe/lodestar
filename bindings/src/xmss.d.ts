/** Experimental leanXMSS v0.2. The pinned scheme is under audit. */
export declare const XMSS_SEED_SIZE: 32;
export declare const XMSS_PUBKEY_SIZE: 40;
export declare const XMSS_MESSAGE_SIZE: 40;
export declare const XMSS_SIGNATURE_SIZE: 2264;
export declare const XMSS_VERIFY_MANY_MAX_SETS: 128;

export type XmssSignatureSet = {
  publicKey: Uint8Array;
  index?: never;
  message: Uint8Array;
  signature: Uint8Array;
};

/** Uses the preferred duty key. For slashings, pass the verifying state's explicit key. */
export type XmssIndexedSignatureSet = {
  index: number;
  publicKey?: never;
  message: Uint8Array;
  signature: Uint8Array;
};

/**
 * Verify the 40-byte message at the leaf carried in the signature. The public key is
 * the 20-byte parameter followed by the 20-byte root, without the deposit prefix. Throws on wrong lengths.
 */
export declare function xmssVerify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;

/**
 * Verify synchronously in input order, returning [] for no sets and false for each invalid signature.
 * Mix explicit public keys and validator indices. Pass an explicit key for branch-dependent lookups.
 * Throws for unknown indices, malformed inputs or more than XMSS_VERIFY_MANY_MAX_SETS sets.
 */
export declare function xmssVerifyMany(sets: readonly (XmssSignatureSet | XmssIndexedSignatureSet)[]): boolean[];

export type XmssKey = {
  /** Existing private local directory. All users of this key must share the same history. */
  parentDir: string;
  /** Trusted 40-byte public key. Zig derives the per-key subdirectory from it. */
  publicKey: Uint8Array;
};

/** Public tree data for provisioning and cache repair. */
export declare class XmssTree {
  private constructor();

  /**
   * Generate off-thread for 2^logLeaves leaves (0 through 32 for logLeaves). Use a fresh, uniformly
   * random 32-byte seed for each key. To resume, reuse the same seed, size and dedicated, private
   * checkpoint directory. Keep checkpoints separate from the signer directory.
   */
  static generate(seed: Uint8Array, logLeaves: number, checkpointDir?: string): Promise<XmssTree>;
  publicKey(): Uint8Array;
  /** Requires a stopped signer and existing history. Check the public key before repairing a cache. */
  installTreeCache(parentDir: string): Promise<void>;
  /** Wait for pending installs and release the tree. Idempotent. */
  close(): Promise<void>;
}

/**
 * One open signer per key, including registration. Apply consensus slashing protection separately.
 * Calls run in submission order. More than 32 outstanding requests on a handle reject with XmssQueueFull.
 */
export declare class XmssSigner {
  private constructor();

  /** Initialize a never-used key only. Fails if its directory already exists. */
  static createLeafHistory(key: XmssKey): Promise<void>;

  /**
   * Stop the source and verify the chain and key before importing complete history. Pairs are
   * inclusive [first, last] u32 indices in a fixed, non-shared buffer. Merges with local reservations
   * or initializes a new destination. After an error, retry the same import successfully before signing.
   */
  static importLeafHistory(key: XmssKey, ranges: Uint32Array): Promise<void>;

  /** Stop signing first. Returns sorted, disjoint inclusive pairs including unused reservations. */
  static exportLeafHistory(key: XmssKey): Promise<Uint32Array>;

  /**
   * Acquire the key's directory lock and prepare the next subtree. Requires existing history and
   * an installed cache. Copies the seed before returning the promise. Clear the caller's copy.
   */
  static open(key: XmssKey, seed: Uint8Array): Promise<XmssSigner>;
  publicKey(): Uint8Array;

  /**
   * Sign a 40-byte message at the next available leaf. A failure can still consume a leaf.
   * After an I/O error, close the signer, fix the storage fault and reopen.
   */
  sign(message: Uint8Array): Promise<Uint8Array>;
  /** Includes unused leaves in the current reservation. */
  remainingLeaves(): Promise<number>;
  /**
   * Stop accepting work, drain outstanding calls, wipe the seed and release the lock. Idempotent.
   * Closing or crashing forfeits unused leaves in the current reservation of up to 1,024 leaves.
   */
  close(): Promise<void>;
}
