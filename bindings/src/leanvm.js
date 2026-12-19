import bindings from "./bindings.js";

const leanvm = bindings.leanvm;

export const LEANVM_AVAILABLE = leanvm.isAvailable();
export const LEANVM_PROTOCOL_VERSION = LEANVM_AVAILABLE ? leanvm.protocolVersion() : 0;

export const XMSS_CLAIM_SIZE = leanvm.CLAIM_SIZE;
export const XMSS_SIGNED_SIZE = leanvm.SIGNED_SIZE;
export const XMSS_AGGREGATE_MAX_CHILDREN = leanvm.MAX_RECURSIONS;
export const XMSS_AGGREGATE_MIN_LOG_INV_RATE = leanvm.MIN_LOG_INV_RATE;
export const XMSS_AGGREGATE_MAX_LOG_INV_RATE = leanvm.MAX_LOG_INV_RATE;

export const leanvmAllocatorStats = leanvm.allocatorStats;

/** @type {typeof import("./leanvm.d.ts").setupXmssAggregation} */
export async function setupXmssAggregation() {
  return leanvm.setup();
}

/** @type {typeof import("./leanvm.d.ts").aggregateXmssSignatures} */
export async function aggregateXmssSignatures(children, signed, logInvRate, declare) {
  return leanvm.aggregate(children, signed, declare, logInvRate);
}

/** @type {typeof import("./leanvm.d.ts").verifyXmssAggregate} */
export async function verifyXmssAggregate(proof, claims) {
  return leanvm.verifyAggregate(proof, claims);
}
