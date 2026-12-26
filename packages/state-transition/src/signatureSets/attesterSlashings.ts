import {BeaconConfig} from "@lodestar/config";
import {PublicKey, aggregatePublicKeys} from "@lodestar/native/blst";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {DOMAIN_BEACON_ATTESTER} from "@lodestar/params";
import {AttesterSlashing, IndexedAttestationBigint, SignedBeaconBlock, Slot, ssz} from "@lodestar/types";
import {IBeaconStateView} from "../stateView/interface.js";
import {ISignatureSet, SignatureSetType, computeSigningRoot, computeStartSlotAtEpoch} from "../util/index.js";

/** Without it, verification throws if a slashing includes a validator that is not in the pubkey cache */
export type ValidatorsView = Pick<IBeaconStateView, "getValidator">;

/** Get signature sets from all AttesterSlashing objects in a block */
export function getAttesterSlashingsSignatureSets(
  config: BeaconConfig,
  signedBlock: SignedBeaconBlock,
  state: ValidatorsView
): ISignatureSet[] {
  // the getDomain() api requires the state slot as 1st param, however it's the same to block.slot in state-transition
  // and the same epoch when we verify blocks in batch in beacon-node. So we can safely use block.slot here.
  const blockSlot = signedBlock.message.slot;
  return signedBlock.message.body.attesterSlashings.flatMap((attesterSlashing) =>
    getAttesterSlashingSignatureSets(config, blockSlot, attesterSlashing, state)
  );
}

/** Get signature sets from a single AttesterSlashing object */
export function getAttesterSlashingSignatureSets(
  config: BeaconConfig,
  stateSlot: Slot,
  attesterSlashing: AttesterSlashing,
  state?: ValidatorsView
): ISignatureSet[] {
  return [attesterSlashing.attestation1, attesterSlashing.attestation2].map((attestation) =>
    getIndexedAttestationBigintSignatureSet(config, stateSlot, attestation, state)
  );
}

export function getIndexedAttestationBigintSignatureSet(
  config: BeaconConfig,
  stateSlot: Slot,
  indexedAttestation: IndexedAttestationBigint,
  state?: ValidatorsView
): ISignatureSet {
  const messageSlot = computeStartSlotAtEpoch(Number(indexedAttestation.data.target.epoch as bigint));
  const domain = config.getDomain(stateSlot, DOMAIN_BEACON_ATTESTER, messageSlot);

  const indices = indexedAttestation.attestingIndices.map((i) => Number(i));
  const signingRoot = computeSigningRoot(ssz.phase0.AttestationDataBigint, indexedAttestation.data, domain);
  const {signature} = indexedAttestation;

  // The indices are not from a committee, they can include a validator that is not activated and not in the pubkey cache
  const cachedCount = pubkeyCache.size;
  const uncached = indices.filter((i) => i >= cachedCount);
  if (state && uncached.length > 0) {
    const cached = indices.filter((i) => i < cachedCount);
    const pubkeys = uncached.map((i) => PublicKey.fromBytes(state.getValidator(i).pubkey));
    if (cached.length > 0) pubkeys.push(pubkeyCache.aggregate(cached));
    return {type: SignatureSetType.single, pubkey: aggregatePublicKeys(pubkeys).toBytes(), signingRoot, signature};
  }

  return {type: SignatureSetType.aggregate, indices, signingRoot, signature};
}
