/** Bytes of the seed a key is expanded from, all of its secret. */
export declare const XMSS_SEED_SIZE: number;
export declare const XMSS_PUBKEY_SIZE: number;
/** Bytes of a signed message: a signing root padded with zero bytes. */
export declare const XMSS_MESSAGE_SIZE: number;
export declare const XMSS_SIGNATURE_SIZE: number;
/** Sets one `xmssVerifyBatch` takes at most. */
export declare const XMSS_MAX_BATCH_SIZE: number;
/** The leaves of the XMSS key of an interop validator, as Lighthouse's. */
export declare const XMSS_INTEROP_FIRST_LEAF: number;
export declare const XMSS_INTEROP_LAST_LEAF: number;

/**
 * A leanXMSS secret key over the leaves `firstLeaf()..=lastLeaf()`. The range is part of the key: keys of one seed
 * over different ranges have different public keys.
 *
 * A key signs once at each leaf. Signing two different messages at one leaf breaks the key, and nothing here records
 * which leaves were used.
 */
export declare class XmssSecretKey {
  /**
   * Resolves with the key of `seed` over the leaves `firstLeaf..=lastLeaf`, generated off the JS thread. Takes time
   * in proportion to the leaves: seconds for `2^15`.
   */
  static generate(seed: Uint8Array, firstLeaf: number, lastLeaf: number): Promise<XmssSecretKey>;
  /** Resolves with the XMSS key of the interop validator with the 32-byte BLS secret key `blsSecretKey`. */
  static generateInterop(blsSecretKey: Uint8Array): Promise<XmssSecretKey>;
  /**
   * The key of `seed` from the bytes of `toCache()`, without generating it again. Throws unless they are the cache of
   * the key of `seed` with `publicKey`, which the caller knows from elsewhere: the cache is not authenticated.
   */
  static fromCache(seed: Uint8Array, publicKey: Uint8Array, cache: Uint8Array): XmssSecretKey;
  publicKey(): Uint8Array;
  firstLeaf(): number;
  lastLeaf(): number;
  /** The bytes `fromCache` loads the key from. They hold no secret. */
  toCache(): Uint8Array;
  /**
   * Resolves with the signature of `message` at `leafIndex`, computed off the JS thread. Deterministic. NEVER sign two
   * different messages at one leaf. Throws for a leaf outside the key's range.
   */
  sign(message: Uint8Array, leafIndex: number): Promise<Uint8Array>;
  /** `sign` on the JS thread, which it blocks for tens of milliseconds. */
  signSync(message: Uint8Array, leafIndex: number): Uint8Array;
}

export type XmssSignatureSet = {
  publicKey: Uint8Array;
  message: Uint8Array;
  signature: Uint8Array;
};

/** Whether `signature` is `publicKey`'s signature of `message` at the leaf it carries. Throws on a wrong length. */
export declare function xmssVerify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;

/**
 * Resolves with whether every set verifies, checked on threads of their own off the JS thread. True for no sets.
 * Rejects on a wrong length or more than `XMSS_MAX_BATCH_SIZE` sets.
 */
export declare function xmssVerifyBatch(sets: XmssSignatureSet[]): Promise<boolean>;

/** The XMSS seed of the interop validator with `blsSecretKey`: `sha256("leanxmss-seed" || blsSecretKey)`. */
export declare function xmssInteropSeed(blsSecretKey: Uint8Array): Uint8Array;
