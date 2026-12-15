/**
 * ADVERSARIAL (devnet test only): runtime targets of --adversarial.spam.unknownRootEnvelopes, set through
 * POST /eth/v1/lodestar/adversarial/envelope_spam. Peer ids are not known when a devnet node is launched.
 */
export const envelopeSpamTargets: {peerIds: string[]; count?: number} = {peerIds: []};
