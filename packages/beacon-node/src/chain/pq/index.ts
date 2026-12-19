import {BeaconConfig} from "@lodestar/config";
import {type PubkeyCache} from "@lodestar/native/pubkeys";
import {
  DOMAIN_BEACON_ATTESTER,
  ForkAll,
  ForkPostIzar,
  MIN_SEED_LOOKAHEAD,
  XMSS_PUBKEY_SIZE,
  XMSS_SIGNATURE_SIZE,
} from "@lodestar/params";
import {
  computeEpochAtSlot,
  computeSigningRoot,
  computeStartSlotAtEpoch,
  isStatePostIzar,
} from "@lodestar/state-transition";
import {
  Attestation,
  AttesterSlashing,
  CommitteeIndex,
  RootHex,
  SingleAttestation,
  Slot,
  ValidatorIndex,
  izar,
  phase0,
  ssz,
} from "@lodestar/types";
import type {IBeaconChain} from "../interface.js";
import {PqAttestationPool} from "../opPools/pqAttestationPool.js";
import {InsertOutcome} from "../opPools/types.js";
import type {RegenCaller} from "../regen/index.js";
import {getXmssPubkey, xmssMessage} from "../xmss.js";
import {XMSS_CLAIM_SIZE, XMSS_SIGNED_SIZE} from "./leanvm.js";
import {IPqVerifier, XmssProofSet} from "./verifier.js";

export * from "./verifier.js";

/** Gives the 40-byte leanXMSS public key of a validator, throws for an unknown one */
export type XmssPubkeyGetter = (index: ValidatorIndex) => Uint8Array;

export function getXmssPubkeyGetter(pubkeyCache: PubkeyCache): XmssPubkeyGetter {
  return (index) => {
    const pubkey = getXmssPubkey(pubkeyCache, index);
    if (pubkey === null || pubkey.length !== XMSS_PUBKEY_SIZE) {
      throw Error(`No leanXMSS public key for validator ${index}`);
    }
    return pubkey;
  };
}

/** From Izar a single attestation carries a leanXMSS signature and an attestation none */
export function isIzarSingleAttestation(
  attestation: SingleAttestation<ForkAll>
): attestation is SingleAttestation<ForkPostIzar> {
  return attestation.signature.length === XMSS_SIGNATURE_SIZE;
}

/** From Izar an attestation carries no signature, its signers are proven by a proof that covers it */
export function isIzarAttestation(attestation: Attestation<ForkAll>): attestation is Attestation<ForkPostIzar> {
  return !("signature" in attestation);
}

/**
 * The signing root of attestation data, under the domain of the fork of its target epoch, as gossip and blocks
 * check it (`get_attestation_statements`)
 */
export function getAttestationDataXmssSigningRoot(config: BeaconConfig, data: phase0.AttestationData): Uint8Array {
  const slot = computeStartSlotAtEpoch(data.target.epoch);
  const domain = config.getDomainAtFork(config.getForkName(slot), DOMAIN_BEACON_ATTESTER);
  return computeSigningRoot(ssz.phase0.AttestationData, data, domain);
}

/**
 * The claims that each of `attestingIndices` signed `data`, packed: `XMSSAggregateStatement(pubkeys, message)`
 * flattened into one claim per signer
 */
export function getAttestationClaims(
  config: BeaconConfig,
  getPubkey: XmssPubkeyGetter,
  data: phase0.AttestationData,
  attestingIndices: ArrayLike<ValidatorIndex>
): Uint8Array {
  const message = xmssMessage(getAttestationDataXmssSigningRoot(config, data));
  const claims = new Uint8Array(attestingIndices.length * XMSS_CLAIM_SIZE);
  for (let i = 0; i < attestingIndices.length; i++) {
    claims.set(getPubkey(attestingIndices[i]), i * XMSS_CLAIM_SIZE);
    claims.set(message, i * XMSS_CLAIM_SIZE + XMSS_PUBKEY_SIZE);
  }
  return claims;
}

/** Keeps a verified single attestation's signature for an aggregator or a proposer to prove */
export function addPqSingleAttestation(
  config: BeaconConfig,
  pool: PqAttestationPool,
  getPubkey: XmssPubkeyGetter,
  attestation: izar.SingleAttestation,
  attDataRootHex: RootHex,
  validatorCommitteeIndex: number,
  committeeSize: number
): InsertOutcome {
  const {data} = attestation;
  const signed = new Uint8Array(XMSS_SIGNED_SIZE);
  signed.set(getPubkey(attestation.attesterIndex), 0);
  signed.set(xmssMessage(getAttestationDataXmssSigningRoot(config, data)), XMSS_PUBKEY_SIZE);
  signed.set(attestation.signature, XMSS_CLAIM_SIZE);
  return pool.addSingle(
    attestation.committeeIndex,
    data,
    attDataRootHex,
    validatorCommitteeIndex,
    committeeSize,
    signed
  );
}

/** Keeps a verified aggregate and its proof for a proposer to merge */
export function addPqAggregate(
  config: BeaconConfig,
  pool: PqAttestationPool,
  getPubkey: XmssPubkeyGetter,
  aggregateAndProof: izar.AggregateAndProof,
  attDataRootHex: RootHex,
  attestingIndices: ValidatorIndex[]
): InsertOutcome {
  const {aggregate, proof} = aggregateAndProof;
  const committeeIndex = aggregate.committeeBits.getSingleTrueBit();
  if (committeeIndex === null) throw Error("A network aggregate covers one committee");
  return pool.addAggregate(
    committeeIndex,
    aggregate.data,
    attDataRootHex,
    aggregate.aggregationBits,
    proof,
    getAttestationClaims(config, getPubkey, aggregate.data, attestingIndices)
  );
}

/** What the `proof` of an indexed attestation, as an attester slashing holds two of, proves */
export function getIndexedAttestationProofSet(
  config: BeaconConfig,
  getPubkey: XmssPubkeyGetter,
  indexedAttestation: izar.IndexedAttestationBigint
): XmssProofSet {
  const data = ssz.phase0.AttestationData.deserialize(
    ssz.phase0.AttestationDataBigint.serialize(indexedAttestation.data)
  );
  return {
    claims: getAttestationClaims(config, getPubkey, data, indexedAttestation.attestingIndices),
    proof: indexedAttestation.proof,
  };
}

/** From Izar the indexed attestations of an attester slashing carry proofs in place of signatures */
export function isIzarAttesterSlashing(
  attesterSlashing: AttesterSlashing<ForkAll>
): attesterSlashing is AttesterSlashing<ForkPostIzar> {
  return "proof" in attesterSlashing.attestation1;
}

/** Checks the proofs of both indexed attestations of an Izar attester slashing */
export async function verifyIzarAttesterSlashingProofs(
  config: BeaconConfig,
  verifier: IPqVerifier,
  getPubkey: XmssPubkeyGetter,
  attesterSlashing: izar.AttesterSlashing
): Promise<boolean> {
  return verifier.verifyProofSets([
    getIndexedAttestationProofSet(config, getPubkey, attesterSlashing.attestation1),
    getIndexedAttestationProofSet(config, getPubkey, attesterSlashing.attestation2),
  ]);
}

/**
 * The proof set of the attestations of an Izar block: one proof covers the signatures of every attester of
 * every attestation. `attestingIndices` holds the attesters of each attestation of the block, in order.
 */
export function getBlockAttestationsProofSet(
  config: BeaconConfig,
  getPubkey: XmssPubkeyGetter,
  body: izar.BeaconBlockBody,
  attestingIndices: ValidatorIndex[][]
): XmssProofSet {
  if (attestingIndices.length !== body.attestations.length) {
    throw Error(
      `Attesting indices of ${attestingIndices.length} attestations, the block has ${body.attestations.length}`
    );
  }
  const claims = body.attestations.map((attestation, i) =>
    getAttestationClaims(config, getPubkey, attestation.data, attestingIndices[i])
  );
  return {claims: Buffer.concat(claims), proof: body.proof};
}

/**
 * [New in PQ:EIP8530] The aggregators of the beacon committee at `slot` for `index`, from the head state, dialed to
 * the epoch of `slot` if the head is behind it, e.g. still before the Izar fork. Null if no state at hand holds the
 * aggregation committees of that epoch.
 */
export async function getAggregationCommitteeAtSlot(
  chain: IBeaconChain,
  slot: Slot,
  index: CommitteeIndex,
  regenCaller: RegenCaller
): Promise<Uint32Array | null> {
  const epoch = computeEpochAtSlot(slot);
  let state = chain.getHeadState();
  if (!isStatePostIzar(state) || epoch > state.epoch + MIN_SEED_LOOKAHEAD) {
    state = await chain.getHeadStateAtEpoch(epoch, regenCaller);
  }
  // The window of a state holds the previous, current and next epoch
  if (!isStatePostIzar(state) || epoch + 1 < state.epoch || epoch > state.epoch + MIN_SEED_LOOKAHEAD) {
    return null;
  }
  try {
    return state.getAggregationCommittee(slot, index);
  } catch {
    return null;
  }
}
