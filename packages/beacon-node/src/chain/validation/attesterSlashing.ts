import {type PubkeyCache} from "@lodestar/native/pubkeys";
import {ForkAll, ForkPostIzar, ForkSeq, MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK} from "@lodestar/params";
import {
  IBeaconStateView,
  assertValidAttesterSlashing,
  computeSigningRoot,
  createIndexedSignatureSetFromComponents,
  getAttesterSlashableIndices,
  getAttesterSlashingSignatureSets,
  isSlashableAttestationData,
  isSlashableValidator,
  isValidIndexedAttestationIndices,
} from "@lodestar/state-transition";
import {AttesterSlashing, Domain, ssz} from "@lodestar/types";
import {AttesterSlashingError, AttesterSlashingErrorCode, GossipAction} from "../errors/index.js";
import {IBeaconChain} from "../index.js";
import {attesterSlashingsDisabledAtSlot, getAttesterSlashingSignatureDomains} from "../opPools/utils.js";
import {RegenCaller} from "../regen/index.js";
import {toStateXmssSignatureSet, verifyXmssSignatureSets} from "../xmss.js";

export async function validateApiAttesterSlashing(
  chain: IBeaconChain,
  attesterSlashing: AttesterSlashing<ForkAll>
): Promise<[Domain, Domain]> {
  const prioritizeBls = true;
  return validateAttesterSlashing(chain, attesterSlashing, prioritizeBls);
}

export async function validateGossipAttesterSlashing(
  chain: IBeaconChain,
  attesterSlashing: AttesterSlashing<ForkAll>
): Promise<[Domain, Domain]> {
  return validateAttesterSlashing(chain, attesterSlashing);
}

export async function validateAttesterSlashing(
  chain: IBeaconChain,
  attesterSlashing: AttesterSlashing<ForkAll>,
  prioritizeBls = false
): Promise<[Domain, Domain]> {
  // [IGNORE] Attester slashings are not disabled at the current slot (EIP-8560), checked first
  if (
    chain.opts.rejectAttesterSlashings !== false &&
    attesterSlashingsDisabledAtSlot(chain.config, chain.clock.currentSlot)
  ) {
    throw new AttesterSlashingError(GossipAction.IGNORE, {code: AttesterSlashingErrorCode.DISABLED});
  }

  // an indexed attestation carries one signature for each attester from Izar
  if (isIzarAttesterSlashing(attesterSlashing)) {
    return validateIzarAttesterSlashing(chain, attesterSlashing);
  }

  // [IGNORE] Izar verifies leanXMSS signatures only and does not accept slashings of messages signed before it. Peers
  // must not be penalized for sending one on the topic of the previous fork.
  if (chain.config.getForkSeq(chain.clock.currentSlot) >= ForkSeq.izar) {
    throw new AttesterSlashingError(GossipAction.IGNORE, {code: AttesterSlashingErrorCode.PRE_IZAR});
  }

  // [IGNORE] At least one index in the intersection of the attesting indices of each attestation has not yet been seen
  // in any prior attester_slashing (i.e.
  //   attester_slashed_indices = set(attestation_1.attesting_indices).intersection(attestation_2.attesting_indices
  // ), verify if any(attester_slashed_indices.difference(prior_seen_attester_slashed_indices))).
  const intersectingIndices = getAttesterSlashableIndices(attesterSlashing);
  if (chain.opPool.hasSeenAttesterSlashing(intersectingIndices)) {
    throw new AttesterSlashingError(GossipAction.IGNORE, {
      code: AttesterSlashingErrorCode.ALREADY_EXISTS,
    });
  }

  const state = chain.getHeadState();

  // [REJECT] All of the conditions within process_attester_slashing pass validation.
  try {
    // verifySignature = false, verified in batch below
    assertValidAttesterSlashing(chain.config, state.slot, state.validatorCount, attesterSlashing, false);
  } catch (e) {
    throw new AttesterSlashingError(GossipAction.REJECT, {
      code: AttesterSlashingErrorCode.INVALID,
      error: e as Error,
    });
  }

  const currentEpoch = state.epoch;
  if (!intersectingIndices.some((index) => isSlashableValidator(state.getValidator(index), currentEpoch))) {
    throw new AttesterSlashingError(GossipAction.REJECT, {
      code: AttesterSlashingErrorCode.INVALID,
      error: Error("AttesterSlashing has no slashable validators"),
    });
  }

  // Head state may lag behind a fork transition, verify against the fork of the clock slot
  const currentSlot = chain.clock.currentSlot;
  const signatureSets = getAttesterSlashingSignatureSets(chain.config, currentSlot, attesterSlashing);
  const verifiedDomains = getAttesterSlashingSignatureDomains(chain.config, currentSlot, attesterSlashing);
  if (!(await chain.bls.verifySignatureSets(signatureSets, {batchable: true, priority: prioritizeBls}))) {
    throw new AttesterSlashingError(GossipAction.REJECT, {
      code: AttesterSlashingErrorCode.INVALID_SIGNATURE,
    });
  }
  return verifiedDomains;
}

/**
 * The head state to check a slashing against. The state of a head block from before Izar has the BLS keys, so once the
 * clock reaches the fork it is processed across the upgrade to check the leanXMSS signatures of an Izar slashing
 */
export async function getSlashingHeadState(chain: IBeaconChain): Promise<IBeaconStateView> {
  const {IZAR_FORK_EPOCH} = chain.config;
  return chain.clock.currentEpoch < IZAR_FORK_EPOCH
    ? chain.getHeadState()
    : chain.getHeadStateAtEpoch(IZAR_FORK_EPOCH, RegenCaller.validateSlashing);
}

export function isIzarAttesterSlashing(
  attesterSlashing: AttesterSlashing<ForkAll>
): attesterSlashing is AttesterSlashing<ForkPostIzar> {
  return Array.isArray(attesterSlashing.attestation1.signature);
}

async function validateIzarAttesterSlashing(
  chain: IBeaconChain,
  attesterSlashing: AttesterSlashing<ForkPostIzar>
): Promise<[Domain, Domain]> {
  const {attestation1, attestation2} = attesterSlashing;

  // [REJECT] The attester slashing carries no more signatures than a block can
  const signatureCount = attestation1.attestingIndices.length + attestation2.attestingIndices.length;
  if (signatureCount > MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK) {
    throw new AttesterSlashingError(GossipAction.REJECT, {
      code: AttesterSlashingErrorCode.TOO_MANY_SIGNATURES,
      signatureCount,
    });
  }

  // [IGNORE] At least one index in the intersection has not yet been seen
  const intersectingIndices = getAttesterSlashableIndices(attesterSlashing);
  if (chain.opPool.hasSeenAttesterSlashing(intersectingIndices)) {
    throw new AttesterSlashingError(GossipAction.IGNORE, {
      code: AttesterSlashingErrorCode.ALREADY_EXISTS,
    });
  }

  // [REJECT] The attestation data is slashable (double vote or surround vote)
  if (!isSlashableAttestationData(attestation1.data, attestation2.data)) {
    throw new AttesterSlashingError(GossipAction.REJECT, {
      code: AttesterSlashingErrorCode.INVALID,
      error: Error("AttesterSlashing is not slashable"),
    });
  }

  const state = await getSlashingHeadState(chain);

  // [REJECT] The indices of each indexed attestation are valid, sorted and unique, with one signature for each
  for (const [i, attestation] of [attestation1, attestation2].entries()) {
    if (
      !isValidIndexedAttestationIndices(chain.config, state.slot, state.validatorCount, attestation.attestingIndices) ||
      attestation.signature.length !== attestation.attestingIndices.length
    ) {
      throw new AttesterSlashingError(GossipAction.REJECT, {
        code: AttesterSlashingErrorCode.INVALID,
        error: Error(`AttesterSlashing attestation${i} is invalid`),
      });
    }
  }

  // [REJECT] At least one validator in the intersection is slashable
  const currentEpoch = state.epoch;
  if (!intersectingIndices.some((index) => isSlashableValidator(state.getValidator(index), currentEpoch))) {
    throw new AttesterSlashingError(GossipAction.REJECT, {
      code: AttesterSlashingErrorCode.INVALID,
      error: Error("AttesterSlashing has no slashable validators"),
    });
  }

  // [REJECT] Both indexed attestations have a valid signature of each attester
  const currentSlot = chain.clock.currentSlot;
  const verifiedDomains = getAttesterSlashingSignatureDomains(chain.config, currentSlot, attesterSlashing);
  if (!(await verifyIzarAttesterSlashingSignatures(chain.pubkeyCache, state, attesterSlashing, verifiedDomains))) {
    throw new AttesterSlashingError(GossipAction.REJECT, {
      code: AttesterSlashingErrorCode.INVALID_SIGNATURE,
    });
  }
  return verifiedDomains;
}

/** Whether both indexed attestations have a valid signature of each attester, with the attester's key from `state` */
export async function verifyIzarAttesterSlashingSignatures(
  pubkeyCache: PubkeyCache,
  state: IBeaconStateView,
  attesterSlashing: AttesterSlashing<ForkPostIzar>,
  domains: [Domain, Domain]
): Promise<boolean> {
  const {attestation1, attestation2} = attesterSlashing;
  const signatureSets = [attestation1, attestation2].flatMap((attestation, i) => {
    const signingRoot = computeSigningRoot(ssz.phase0.AttestationDataBigint, attestation.data, domains[i]);
    return attestation.attestingIndices.map((index, j) =>
      createIndexedSignatureSetFromComponents(index, signingRoot, attestation.signature[j])
    );
  });
  return verifyXmssSignatureSets(
    pubkeyCache,
    signatureSets.map((set) => toStateXmssSignatureSet(state, set))
  );
}
