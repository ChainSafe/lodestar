/** The process's native beacon chain. Created when the addon loads; configured once per process. */
export interface BeaconChain {
  /**
   * Set the chain config. Identical repeat calls are no-ops; a different config throws `BeaconChainConfigMismatch`.
   * Numeric u64 fields accept safe unsigned integers or Infinity as the maximum u64 sentinel. Main thread only.
   */
  configure(chainConfig: object, genesisValidatorsRoot: Uint8Array): void;
  /**
   * Tests only: clear the config so the next configure() can set a different one. State views and fork choice
   * instances built on the previous config must not be used afterwards.
   */
  resetConfig(): void;
}

export declare const beaconChain: BeaconChain;
