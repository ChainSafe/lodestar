import {ForkSeq, XMSS_SIGNATURE_SIZE} from "@lodestar/params";
import {assertValidProposerSlashing, getProposerSlashingSignatureSets} from "@lodestar/state-transition";
import {Domain, phase0} from "@lodestar/types";
import {GossipAction, ProposerSlashingError, ProposerSlashingErrorCode} from "../errors/index.js";
import {IBeaconChain} from "../index.js";
import {SlashingVerification, getProposerSlashingSignatureDomain, getSlashableXmssPubkeys} from "../opPools/utils.js";
import {isIzarForkEpochFinalized, toStateXmssSignatureSet, verifyXmssSignatureSet} from "../xmss.js";

export async function validateApiProposerSlashing(
  chain: IBeaconChain,
  proposerSlashing: phase0.ProposerSlashing
): Promise<SlashingVerification<[Domain]>> {
  const prioritizeBls = true;
  return validateProposerSlashing(chain, proposerSlashing, prioritizeBls);
}

export async function validateGossipProposerSlashing(
  chain: IBeaconChain,
  proposerSlashing: phase0.ProposerSlashing
): Promise<SlashingVerification<[Domain]>> {
  return validateProposerSlashing(chain, proposerSlashing);
}

async function validateProposerSlashing(
  chain: IBeaconChain,
  proposerSlashing: phase0.ProposerSlashing,
  prioritizeBls = false
): Promise<SlashingVerification<[Domain]>> {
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
    // [IGNORE] The signature can be valid on the branch of the peer
    const isBranchDependent = isXmssSigned && !isIzarForkEpochFinalized(chain);
    throw new ProposerSlashingError(isBranchDependent ? GossipAction.IGNORE : GossipAction.REJECT, {
      code: ProposerSlashingErrorCode.INVALID_SIGNATURE,
    });
  }
  const {proposerIndex} = proposerSlashing.signedHeader1.message;
  return {
    domains: [verifiedDomain],
    xmssPubkeys: isXmssSigned ? getSlashableXmssPubkeys(state, [proposerIndex]) : null,
  };
}
