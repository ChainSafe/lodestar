import {FAR_FUTURE_EPOCH} from "@lodestar/params";
import {PubkeyHex, heze, ssz} from "@lodestar/types";
import {byteArrayEquals, toHex, toPubkeyHex} from "@lodestar/utils";
import {CachedBeaconStateHeze} from "../types.js";
import {IndexedBuilderState} from "./indexedBuilderState.js";

/**
 * Block-scoped index over `state.builderPqRegistrations` for O(1) uniqueness and overwrite lookups.
 * Only valid while `state.builderPqRegistrations` is mutated exclusively via `upsert()`.
 */
export class IndexedBuilderPqRegistrations {
  private readonly pqDataCounts = new Map<string, number>();
  private readonly indexByBuilderPubkey = new Map<PubkeyHex, number>();

  constructor(private readonly state: CachedBeaconStateHeze) {
    state.builderPqRegistrations.commit();
    const values = state.builderPqRegistrations.getAllReadonlyValues();
    for (let i = 0; i < values.length; i++) {
      const registration = values[i];
      this.incrementPqData(toHex(registration.pqData));
      const builderPubkeyHex = toPubkeyHex(registration.builderPubkey);
      if (!this.indexByBuilderPubkey.has(builderPubkeyHex)) {
        this.indexByBuilderPubkey.set(builderPubkeyHex, i);
      }
    }
  }

  hasPqData(pqDataHex: string): boolean {
    return this.pqDataCounts.has(pqDataHex);
  }

  upsert(builderPubkey: Uint8Array, builderPubkeyHex: PubkeyHex, pqData: Uint8Array, pqDataHex: string): void {
    const existingIndex = this.indexByBuilderPubkey.get(builderPubkeyHex);
    if (existingIndex !== undefined) {
      const registration = this.state.builderPqRegistrations.get(existingIndex);
      const oldPqDataHex = toHex(registration.pqData);
      registration.pqData = pqData;
      this.decrementPqData(oldPqDataHex);
      this.incrementPqData(pqDataHex);
      return;
    }

    const newIndex = this.state.builderPqRegistrations.length;
    this.state.builderPqRegistrations.push(
      ssz.heze.BuilderPQRegistration.toViewDU({
        builderPubkey,
        pqData,
      })
    );
    this.indexByBuilderPubkey.set(builderPubkeyHex, newIndex);
    this.incrementPqData(pqDataHex);
  }

  private incrementPqData(pqDataHex: string): void {
    this.pqDataCounts.set(pqDataHex, (this.pqDataCounts.get(pqDataHex) ?? 0) + 1);
  }

  private decrementPqData(pqDataHex: string): void {
    const count = this.pqDataCounts.get(pqDataHex);
    if (count === undefined || count <= 1) {
      this.pqDataCounts.delete(pqDataHex);
    } else {
      this.pqDataCounts.set(pqDataHex, count - 1);
    }
  }
}

export function processBuilderPqRegistrationRequest(
  indexedState: IndexedBuilderState,
  request: heze.BuilderPQRegistrationRequest,
  indexedRegistrations: IndexedBuilderPqRegistrations
): void {
  const state = indexedState.state as CachedBeaconStateHeze;
  const builderIndex = indexedState.findBuilderIndexByPubkey(request.builderPubkey);
  if (builderIndex === null) {
    return;
  }

  const builder = state.builders.getReadonly(builderIndex);
  if (builder.withdrawableEpoch !== FAR_FUTURE_EPOCH) {
    return;
  }
  if (!byteArrayEquals(builder.executionAddress, request.sourceAddress)) {
    return;
  }

  const pqDataHex = toHex(request.pqData);
  if (indexedRegistrations.hasPqData(pqDataHex)) {
    return;
  }
  indexedRegistrations.upsert(request.builderPubkey, toPubkeyHex(request.builderPubkey), request.pqData, pqDataHex);
}
