import {XMSS_DEPOSIT_PREFIX_LENGTH, XMSS_MESSAGE_SIZE, XMSS_PUBKEY_SIZE} from "@lodestar/params";
import {BLSPubkey} from "@lodestar/types";

/** An inclusive range of XMSS leaves or VRF slots */
export type XmssKeyRange = {first: number; last: number};

/** The signing root padded with zero bytes, the message leanXMSS signs (`compute_signing_root`) */
export function xmssMessage(signingRoot: Uint8Array): Uint8Array {
  const message = new Uint8Array(XMSS_MESSAGE_SIZE);
  message.set(signingRoot);
  return message;
}

/**
 * `XMSS_DEPOSIT_PREFIX || xmssPubkey`, the 48-byte public key that names a validator with an XMSS key in the
 * validator client and the beacon API
 */
export function toValidatorPubkey(xmssPubkey: Uint8Array): BLSPubkey {
  if (xmssPubkey.length !== XMSS_PUBKEY_SIZE) {
    throw Error(`XMSS public key of ${xmssPubkey.length} bytes is not of ${XMSS_PUBKEY_SIZE} bytes`);
  }
  const pubkey = new Uint8Array(XMSS_DEPOSIT_PREFIX_LENGTH + XMSS_PUBKEY_SIZE);
  pubkey.set(xmssPubkey, XMSS_DEPOSIT_PREFIX_LENGTH);
  return pubkey;
}
