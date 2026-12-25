import {ForkSeq, XMSS_SIGNATURE_SIZE, isForkPostIzar} from "@lodestar/params";
import {assertValidProposerSlashing, getProposerSlashingSignatureSets} from "@lodestar/state-transition";
import {Domain, phase0} from "@lodestar/types";
import {GossipAction, ProposerSlashingError, ProposerSlashingErrorCode} from "../errors/index.js";
import {IBeaconChain} from "../index.js";
import {getProposerSlashingSignatureDomain} from "../opPools/utils.js";
import {toStateXmssSignatureSet, verifyXmssSignatureSet} from "../xmss.js";

export async function validateApiProposerSlashing(
  chain: IBeaconChain,
  proposerSlashing: phase0.ProposerSlashing
): Promise<Domain> {
  const prioritizeBls = true;
  return validateProposerSlashing(chain, proposerSlashing, prioritizeBls);
}

export async function validateGossipProposerSlashing(
  chain: IBeaconChain,
  proposerSlashing: phase0.ProposerSlashing
): Promise<Domain> {
  return validateProposerSlashing(chain, proposerSlashing);
}

async function validateProposerSlashing(
  chain: IBeaconChain,
  proposerSlashing: phase0.ProposerSlashing,
  prioritizeBls = false
): Promise<Domain> {
  // The headers of an Izar proposer slashing carry leanXMSS signatures
  const isXmssSigned = proposerSlashing.signedHeader1.signature.length === XMSS_SIGNATURE_SIZE;

  // [IGNORE] Izar verifies leanXMSS signatures only, a slashing with BLS signatures can no longer be included. Peers
  // must not be penalized for sending one on the topic of the previous fork.
  if (!isXmssSigned && chain.config.getForkSeq(chain.clock.currentSlot) >= ForkSeq.izar) {
    throw new ProposerSlashingError(GossipAction.IGNORE, {code: ProposerSlashingErrorCode.PRE_IZAR});
  }

  // [IGNORE] The proposer slashing is the first valid proposer slashing received for the proposer with index
  // proposer_slashing.signed_header_1.message.proposer_index.
  if (chain.opPool.hasSeenProposerSlashing(proposerSlashing.signedHeader1.message.proposerIndex)) {
    throw new ProposerSlashingError(GossipAction.IGNORE, {
      code: ProposerSlashingErrorCode.ALREADY_EXISTS,
    });
  }

  const state = chain.getHeadState();

  // [IGNORE] The leanXMSS signatures can not be checked yet, do not regenerate the state for a gossip message
  if (isXmssSigned && !isForkPostIzar(state.forkName)) {
    throw new ProposerSlashingError(GossipAction.IGNORE, {code: ProposerSlashingErrorCode.HEAD_STATE_PRE_IZAR});
  }

  // [REJECT] All of the conditions within process_proposer_slashing pass validation.
  try {
    const {proposerIndex} = proposerSlashing.signedHeader1.message;
    if (proposerIndex >= state.validatorCount) {
      throw Error(`Unknown proposer index ${proposerIndex}`);
    }
    const proposer = state.getValidator(proposerIndex);
    // verifySignature = false, verified in batch below
    assertValidProposerSlashing(chain.config, state.slot, proposerSlashing, proposer, false);
  } catch (e) {
    throw new ProposerSlashingError(GossipAction.REJECT, {
      code: ProposerSlashingErrorCode.INVALID,
      error: e as Error,
    });
  }

  // Head state may lag behind a fork transition, verify against the fork of the clock slot
  const currentSlot = chain.clock.currentSlot;
  const signatureSets = getProposerSlashingSignatureSets(chain.config, currentSlot, proposerSlashing);
  const verifiedDomain = getProposerSlashingSignatureDomain(chain.config, currentSlot, proposerSlashing);
  const isValid = isXmssSigned
    ? signatureSets.every((set) => verifyXmssSignatureSet(chain.pubkeyCache, toStateXmssSignatureSet(state, set)))
    : await chain.bls.verifySignatureSets(signatureSets, {batchable: true, priority: prioritizeBls});
  if (!isValid) {
    throw new ProposerSlashingError(GossipAction.REJECT, {
      code: ProposerSlashingErrorCode.INVALID_SIGNATURE,
    });
  }
  return verifiedDomain;
}
