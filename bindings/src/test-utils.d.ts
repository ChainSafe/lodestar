/**
 * Tests only: replace the process's chain config. State views and fork choice instances built on the previous config
 * must not be used afterwards, so call it only when no node from an earlier config is still running.
 */
export declare function configureNativeChain(chainConfig: object, genesisValidatorsRoot?: Uint8Array): void;
