import {ForkAll, ForkPostIzar} from "@lodestar/params";
import {
  assertValidAttesterSlashing,
  getAttesterSlashableIndices,
  getAttesterSlashingSignatureSets,
  isSlashableAttestationData,
  isSlashableValidator,
} from "@lodestar/state-transition";
import {AttesterSlashing, Domain} from "@lodestar/types";
import {AttesterSlashingError, AttesterSlashingErrorCode, GossipAction} from "../errors/index.js";
import {IBeaconChain} from "../index.js";
import {attesterSlashingsDisabledAtSlot, getAttesterSlashingSignatureDomains} from "../opPools/utils.js";
import {isIzarAttesterSlashing, verifyIzarAttesterSlashingProofs} from "../pq/index.js";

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
  // [Modified in PQ:EIP8530] an indexed attestation carries a proof of its attesters' signatures from Izar
  if (isIzarAttesterSlashing(attesterSlashing)) {
    return validateIzarAttesterSlashing(chain, attesterSlashing);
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
 * The checks of an Izar attester slashing, cheapest first: the proofs are checked last
 *
 * https://github.com/ethereum/consensus-specs/blob/4aa9b2e5dcb4062f6314ec48a780c80ff5673287/specs/_features/pq/p2p-interface.md#modified-attester_slashing
 */
async function validateIzarAttesterSlashing(
  chain: IBeaconChain,
  attesterSlashing: AttesterSlashing<ForkPostIzar>
): Promise<[Domain, Domain]> {
  const {attestation1, attestation2} = attesterSlashing;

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

  const state = chain.getHeadState();

  for (const [i, attestation] of [attestation1, attestation2].entries()) {
    const indices = attestation.attestingIndices;
    // [REJECT] All validator indices in the indexed attestation are valid
    // [New in PQ:EIP8530] [REJECT] The indexed attestation has at least one index
    // [New in PQ:EIP8530] [REJECT] The indexed attestation indices are sorted and unique
    let prev = -1;
    for (const index of indices) {
      if (index >= state.validatorCount || index <= prev) {
        throw new AttesterSlashingError(GossipAction.REJECT, {
          code: AttesterSlashingErrorCode.INVALID,
          error: Error(`AttesterSlashing attestation${i + 1} indices are invalid, unsorted or repeated`),
        });
      }
      prev = index;
    }
    if (indices.length === 0) {
      throw new AttesterSlashingError(GossipAction.REJECT, {
        code: AttesterSlashingErrorCode.INVALID,
        error: Error(`AttesterSlashing attestation${i + 1} has no indices`),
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

  // [New in PQ:EIP8530] [REJECT] The stark of each indexed attestation is valid
  const currentSlot = chain.clock.currentSlot;
  const verifiedDomains = getAttesterSlashingSignatureDomains(chain.config, currentSlot, attesterSlashing);
  let valid: boolean;
  try {
    valid = await verifyIzarAttesterSlashingProofs(chain.config, chain.pq, chain.getXmssPubkey, attesterSlashing);
  } catch (e) {
    throw new AttesterSlashingError(GossipAction.REJECT, {code: AttesterSlashingErrorCode.INVALID, error: e as Error});
  }
  if (!valid) {
    throw new AttesterSlashingError(GossipAction.REJECT, {
      code: AttesterSlashingErrorCode.INVALID_SIGNATURE,
    });
  }
  return verifiedDomains;
}
