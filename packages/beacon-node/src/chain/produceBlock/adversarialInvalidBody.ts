import {ForkName, isForkPostIzar} from "@lodestar/params";
import {BeaconBlockBody, electra, izar} from "@lodestar/types";

/**
 * ADVERSARIAL (devnet test only): replace vote signatures of the block body by genuine signatures that do not belong to
 * the votes, so that they decode and only their verification fails. From Izar on two votes swap their signatures, before
 * that an attestation gets the RANDAO reveal, because a block often has a single aggregate. The attestations are copied,
 * their objects belong to the pools. Returns false if the block has too few votes, it is not changed then.
 */
export function setWrongVoteSignature(fork: ForkName, body: BeaconBlockBody): boolean {
  if (isForkPostIzar(fork)) {
    const izarBody = body as unknown as izar.BeaconBlockBody;
    const attestations = izarBody.attestations.map((attestation) => ({
      ...attestation,
      signature: [...attestation.signature],
    }));
    const [first, second] = attestations.flatMap(({signature}) => signature.map((_, i) => ({signature, i})));
    if (second === undefined) return false;
    const firstSignature = first.signature[first.i];
    first.signature[first.i] = second.signature[second.i];
    second.signature[second.i] = firstSignature;
    izarBody.attestations = attestations;
    return true;
  }

  const electraBody = body as electra.BeaconBlockBody;
  const [attestation, ...others] = electraBody.attestations;
  if (attestation === undefined) return false;
  electraBody.attestations = [{...attestation, signature: electraBody.randaoReveal}, ...others];
  return true;
}
