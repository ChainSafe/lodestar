import {describe, expect, it} from "vitest";
import {createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {
  FAR_FUTURE_EPOCH,
  ForkName,
  MAX_EFFECTIVE_BALANCE,
  PREREGISTRATIONS_LIMIT,
  PREREGISTRATION_EXPIRY_EPOCHS,
  SLOTS_PER_EPOCH,
} from "@lodestar/params";
import {Epoch, Slot, pq, ssz} from "@lodestar/types";
import {
  getPreregistration,
  processBuilderPreregistrationRequest,
  processPreregistrationExpiry,
  processValidatorPreregistrationRequest,
} from "../../../src/block/processPreregistrationRequest.js";
import {createCachedBeaconState} from "../../../src/cache/stateCache.js";
import {CachedBeaconStatePq} from "../../../src/types.js";

describe("pq preregistrations", () => {
  const genesisValidatorsRoot = new Uint8Array(32).fill(1);
  const config = createBeaconConfig(createChainForkConfig(getConfig(ForkName.pq)), genesisValidatorsRoot);
  const validatorCount = 4;

  // Keys of validators count up from 1, keys of requests down from 255, so the two never meet
  function validatorPubkey(index: number): Uint8Array {
    const pubkey = new Uint8Array(32);
    new DataView(pubkey.buffer).setUint32(0, index + 1, true);
    return pubkey;
  }

  function requestPubkey(i: number): Uint8Array {
    const pubkey = new Uint8Array(32).fill(255);
    new DataView(pubkey.buffer).setUint32(0, i, true);
    return pubkey;
  }

  function getState(slot: Slot, latestPayloadSlot: Slot): CachedBeaconStatePq {
    const state = ssz.pq.BeaconState.defaultValue();
    state.slot = slot;
    state.genesisValidatorsRoot = genesisValidatorsRoot;
    state.fork = {previousVersion: config.GLOAS_FORK_VERSION, currentVersion: config.PQ_FORK_VERSION, epoch: 0};
    state.latestExecutionPayloadBid.slot = latestPayloadSlot;
    for (let i = 0; i < validatorCount; i++) {
      state.validators.push({
        ...ssz.pq.Validator.defaultValue(),
        pubkey: validatorPubkey(i),
        effectiveBalance: MAX_EFFECTIVE_BALANCE,
        exitEpoch: FAR_FUTURE_EPOCH,
        withdrawableEpoch: FAR_FUTURE_EPOCH,
      });
      state.balances.push(MAX_EFFECTIVE_BALANCE);
      state.inactivityScores.push(0);
      state.previousEpochParticipation.push(0);
      state.currentEpochParticipation.push(0);
    }
    pubkeyCache.ensureCapacity(validatorCount);
    return createCachedBeaconState(
      ssz.pq.BeaconState.toViewDU(state),
      {config, pubkeyCache},
      {skipSyncPubkeys: false}
    ) as CachedBeaconStatePq;
  }

  function validatorRequest(i: number, fill = 7): pq.ValidatorPreregistrationRequest {
    return {
      pubkey: requestPubkey(i),
      withdrawalCredentials: new Uint8Array(32).fill(fill),
      vrfRoot: new Uint8Array(32).fill(fill + 1),
    };
  }

  function storedExpiryEpochs(state: CachedBeaconStatePq): Epoch[] {
    state.validatorPreregistrations.commit();
    return state.validatorPreregistrations.getAllReadonlyValues().map((stored) => stored.expiryEpoch);
  }

  it("stores a request with the epoch it expires at", () => {
    const epoch = 2;
    const state = getState(epoch * SLOTS_PER_EPOCH + 3, epoch * SLOTS_PER_EPOCH + 2);
    processValidatorPreregistrationRequest(state, validatorRequest(0));
    processBuilderPreregistrationRequest(state, {
      pubkey: requestPubkey(1),
      withdrawalCredentials: new Uint8Array(32).fill(9),
    });

    expect(storedExpiryEpochs(state)).toEqual([epoch + PREREGISTRATION_EXPIRY_EPOCHS]);
    state.builderPreregistrations.commit();
    expect(state.builderPreregistrations.getAllReadonlyValues().map((stored) => stored.expiryEpoch)).toEqual([
      epoch + PREREGISTRATION_EXPIRY_EPOCHS,
    ]);
  });

  it("ignores a request for a key that is bound, or that a validator has", () => {
    const state = getState(SLOTS_PER_EPOCH, SLOTS_PER_EPOCH - 1);
    processValidatorPreregistrationRequest(state, validatorRequest(0, 7));
    processValidatorPreregistrationRequest(state, validatorRequest(0, 20));
    processValidatorPreregistrationRequest(state, {...validatorRequest(1), pubkey: validatorPubkey(0)});

    expect(storedExpiryEpochs(state)).toHaveLength(1);
    expect(getPreregistration(state, "validator", requestPubkey(0))?.withdrawalCredentials).toEqual(
      new Uint8Array(32).fill(7)
    );
    expect(getPreregistration(state, "validator", validatorPubkey(0))).toBeNull();
  });

  it("stores no more than the limit", () => {
    const state = getState(SLOTS_PER_EPOCH, SLOTS_PER_EPOCH - 1);
    for (let i = 0; i < PREREGISTRATIONS_LIMIT + 2; i++) {
      processValidatorPreregistrationRequest(state, validatorRequest(i));
    }
    expect(storedExpiryEpochs(state)).toHaveLength(PREREGISTRATIONS_LIMIT);
    expect(getPreregistration(state, "validator", requestPubkey(PREREGISTRATIONS_LIMIT))).toBeNull();
  });

  // The requests of a payload are applied by the next block, so it is the epoch of the latest payload that a
  // preregistration expires against, not that of the state: epochs without a payload do not expire it
  it.each([
    {latestPayloadEpoch: 9, stateEpoch: 10, kept: true},
    {latestPayloadEpoch: 9, stateEpoch: 14, kept: true},
    {latestPayloadEpoch: 10, stateEpoch: 10, kept: false},
    {latestPayloadEpoch: 10, stateEpoch: 14, kept: false},
  ])(
    "expiring at epoch 10, with the latest payload of epoch $latestPayloadEpoch in a state of epoch $stateEpoch, is kept: $kept",
    ({latestPayloadEpoch, stateEpoch, kept}) => {
      const expiryEpoch = 10;
      const state = getState(
        (expiryEpoch - PREREGISTRATION_EXPIRY_EPOCHS) * SLOTS_PER_EPOCH,
        (expiryEpoch - PREREGISTRATION_EXPIRY_EPOCHS) * SLOTS_PER_EPOCH
      );
      processValidatorPreregistrationRequest(state, validatorRequest(0));
      expect(storedExpiryEpochs(state)).toEqual([expiryEpoch]);

      state.slot = (stateEpoch + 1) * SLOTS_PER_EPOCH - 1;
      state.latestExecutionPayloadBid.slot = (latestPayloadEpoch + 1) * SLOTS_PER_EPOCH - 1;
      processPreregistrationExpiry(state);

      expect(storedExpiryEpochs(state)).toHaveLength(kept ? 1 : 0);
      // What is stored binds its key until it is swept
      expect(getPreregistration(state, "validator", requestPubkey(0)) !== null).toBe(kept);
    }
  );
});
