import bindings from "./index.js";

/** The native store holds the provider callbacks weakly, so each instance keeps them alive */
export class ForkChoice extends bindings.ForkChoice {
  #callbacks;

  constructor(config, genesisTime, anchor, provider, unfinalizedAncestors) {
    super(config, genesisTime, anchor, provider, unfinalizedAncestors);
    this.#callbacks = [
      provider.justifiedBalances,
      provider.slotCommitteeMembers,
      provider.stateBalanceIncrements,
      provider.checkpointBalanceSource,
      provider.pulledUpBalanceSource,
    ];
  }
}

/** Spec `PayloadStatus`; a node id is `blockIndex * NODES_PER_BLOCK + payloadStatus`. */
export const PayloadStatus = Object.freeze({Empty: 0, Full: 1, Pending: 2});

/** Fork choice nodes per block, one per `PayloadStatus`. */
export const NODES_PER_BLOCK = 3;

/** The engine's verdict on a payload. A worse status has a higher value. */
export const ExecutionStatus = Object.freeze({PreMerge: 0, Valid: 1, Syncing: 2, Invalid: 3});

/** Node id of no node, as reported by `bestChildren` and `latestMessages`. */
export const NO_NODE = 0xffffffff;

/** Block index of a block dropped by `prune`. */
export const NO_BLOCK = 0xffffffff;
