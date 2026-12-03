import {PREREGISTRATIONS_LIMIT, PREREGISTRATION_EXPIRY_EPOCHS} from "@lodestar/params";
import {pq, ssz} from "@lodestar/types";
import {byteArrayEquals} from "@lodestar/utils";
import {CachedBeaconStatePq} from "../types.js";
import {computeEpochAtSlot} from "../util/epoch.js";
import {computeDepositPubkey} from "../util/pq.js";

// A preregistration binds a new public key to withdrawal credentials, and for a validator to a VRF
// root, so that nobody else can deposit for it first. The system contract verifies the key's
// signature before it emits the request.

type Preregistration = pq.ValidatorPreregistration | pq.BuilderPreregistration;
type Kind = "validator" | "builder";
type Stored<K extends Kind> = K extends "validator" ? pq.ValidatorPreregistration : pq.BuilderPreregistration;

function getList(state: CachedBeaconStatePq, kind: Kind) {
  const list = kind === "validator" ? state.validatorPreregistrations : state.builderPreregistrations;
  list.commit();
  return list;
}

/** The preregistration of `pubkey`, if any */
export function getPreregistration<K extends Kind>(
  state: CachedBeaconStatePq,
  kind: K,
  pubkey: pq.XMSSPubkey
): Stored<K> | null {
  for (const preregistration of getList(state, kind).getAllReadonlyValues()) {
    if (byteArrayEquals(preregistration.pubkey, pubkey)) return preregistration as Stored<K>;
  }
  return null;
}

function retain(state: CachedBeaconStatePq, kind: Kind, keep: (preregistration: Preregistration) => boolean): void {
  const stored = getList(state, kind).getAllReadonlyValues();
  const kept = stored.filter(keep);
  if (kept.length === stored.length) return;
  if (kind === "validator") {
    state.validatorPreregistrations = ssz.pq.ValidatorPreregistrations.toViewDU(kept as pq.ValidatorPreregistration[]);
  } else {
    state.builderPreregistrations = ssz.pq.BuilderPreregistrations.toViewDU(kept);
  }
}

export function removePreregistration(state: CachedBeaconStatePq, kind: Kind, pubkey: pq.XMSSPubkey): void {
  retain(state, kind, (preregistration) => !byteArrayEquals(preregistration.pubkey, pubkey));
}

/**
 * Drops the preregistrations that expired by the epoch of the latest payload. Its execution requests are
 * applied by the next block, so a preregistration stays until every payload before its expiry epoch has had
 * its requests checked against it, even across empty epochs.
 */
export function processPreregistrationExpiry(state: CachedBeaconStatePq): void {
  const latestPayloadEpoch = computeEpochAtSlot(state.latestExecutionPayloadBid.slot);
  const isUnexpired = (preregistration: Preregistration): boolean => latestPayloadEpoch < preregistration.expiryEpoch;
  retain(state, "validator", isUnexpired);
  retain(state, "builder", isUnexpired);
}

function isPendingValidator(state: CachedBeaconStatePq, pubkey: pq.XMSSPubkey): boolean {
  state.pendingDeposits.commit();
  for (const deposit of state.pendingDeposits.getAllReadonlyValues()) {
    if (byteArrayEquals(computeDepositPubkey(deposit.pubkey), pubkey)) return true;
  }
  return false;
}

export function processValidatorPreregistrationRequest(
  state: CachedBeaconStatePq,
  request: pq.ValidatorPreregistrationRequest
): void {
  const {pubkey} = request;

  if (getList(state, "validator").length >= PREREGISTRATIONS_LIMIT) return;
  if (getPreregistration(state, "validator", pubkey) !== null) return;
  // The pubkey cache is shared between states: only an index inside this state's registry counts
  const validatorIndex = state.epochCtx.getValidatorIndex(pubkey);
  if (validatorIndex !== null && validatorIndex < state.validators.length) return;
  if (isPendingValidator(state, pubkey)) return;

  state.validatorPreregistrations.push(
    ssz.pq.ValidatorPreregistration.toViewDU({
      pubkey,
      withdrawalCredentials: request.withdrawalCredentials,
      vrfRoot: request.vrfRoot,
      expiryEpoch: computeEpochAtSlot(state.slot) + PREREGISTRATION_EXPIRY_EPOCHS,
    })
  );
}

export function processBuilderPreregistrationRequest(
  state: CachedBeaconStatePq,
  request: pq.BuilderPreregistrationRequest
): void {
  const {pubkey} = request;

  if (getList(state, "builder").length >= PREREGISTRATIONS_LIMIT) return;
  if (getPreregistration(state, "builder", pubkey) !== null) return;
  state.builders.commit();
  for (const builder of state.builders.getAllReadonlyValues()) {
    if (byteArrayEquals(builder.pubkey, pubkey)) return;
  }

  state.builderPreregistrations.push(
    ssz.pq.BuilderPreregistration.toViewDU({
      pubkey,
      withdrawalCredentials: request.withdrawalCredentials,
      expiryEpoch: computeEpochAtSlot(state.slot) + PREREGISTRATION_EXPIRY_EPOCHS,
    })
  );
}
