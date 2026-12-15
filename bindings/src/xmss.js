import bindings from "./bindings.js";

const xmss = bindings.xmss;

export const XMSS_SEED_SIZE = xmss.SEED_SIZE;
export const XMSS_PUBKEY_SIZE = xmss.PUBKEY_SIZE;
export const XMSS_MESSAGE_SIZE = xmss.MESSAGE_SIZE;
export const XMSS_SIGNATURE_SIZE = xmss.SIGNATURE_SIZE;
export const XMSS_MAX_BATCH_SIZE = xmss.MAX_BATCH_SIZE;
export const XMSS_INTEROP_FIRST_LEAF = xmss.INTEROP_FIRST_LEAF;
export const XMSS_INTEROP_LAST_LEAF = xmss.INTEROP_LAST_LEAF;

export const XmssSecretKey = xmss.XmssSecretKey;

export const xmssVerify = xmss.verify;
export const xmssInteropSeed = xmss.interopSeed;

/** @type {typeof import("./xmss.d.ts").PQ_ROLE} */
export const PQ_ROLE = xmss.PqRole;
export const pqAccountSeed = xmss.accountSeed;
export const pqXmssSeed = xmss.xmssSeedOfAccount;
export const pqVrfSeed = xmss.vrfSeedOfAccount;

/** @type {typeof import("./xmss.d.ts").xmssVerifyBatch} */
export async function xmssVerifyBatch(sets) {
  return xmss.verifyBatch(sets);
}
