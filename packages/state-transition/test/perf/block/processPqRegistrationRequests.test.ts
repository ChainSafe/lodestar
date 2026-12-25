import {bench, describe} from "@chainsafe/benchmark";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {COMPOUNDING_WITHDRAWAL_PREFIX, FAR_FUTURE_EPOCH, ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {heze, ssz} from "@lodestar/types";
import {processValidatorPqRegistrationRequest} from "../../../src/block/processValidatorPqRegistrationRequest.js";
import {createCachedBeaconState} from "../../../src/index.js";
import {IBeaconStateViewGloas} from "../../../src/stateView/interface.js";
import {createBeaconStateView} from "../../../src/stateView/stateViewFactory.js";
import {CachedBeaconStateHeze} from "../../../src/types.js";
import {getValidatorPqRegistration} from "../../../src/util/heze.js";
import {interopSecretKey} from "../../../src/util/interop.js";

// PERF: The registrations of a state grow with the number of registered validators, up to the whole validator set.
// Requests and overwrites look up one validator, so they must not depend on that number.

const requestCount = 1024;
// Requesters, then one validator that registers before the benchmarks so that they start from built positions
const warmupValidator = requestCount;
const validatorCount = warmupValidator + 1;

const chainConfig = {...getConfig(ForkName.heze), HEZE_FORK_EPOCH: 0};
const config = createBeaconConfig(chainConfig, new Uint8Array(32));

function address(validatorIndex: number): Uint8Array {
  const bytes = new Uint8Array(20);
  new DataView(bytes.buffer).setUint32(0, validatorIndex + 1);
  return bytes;
}

function pqData(seed: number): Uint8Array {
  const bytes = new Uint8Array(80);
  new DataView(bytes.buffer).setUint32(0, seed + 1);
  return bytes;
}

function registration(validatorIndex: number): heze.ValidatorPQRegistration {
  return {validatorIndex, pqData: pqData(validatorIndex), targetIndex: validatorIndex, sweepThreshold: 32, slot: 0};
}

/** Heze state with `registrationCount` registrations of validators that the benchmarks do not use */
function getStateBytes(registrationCount: number): Uint8Array {
  const state = ssz.heze.BeaconState.defaultValue();
  state.slot = (chainConfig.SHARD_COMMITTEE_PERIOD + 1) * SLOTS_PER_EPOCH;
  state.fork = {
    previousVersion: chainConfig.GLOAS_FORK_VERSION,
    currentVersion: chainConfig.HEZE_FORK_VERSION,
    epoch: 0,
  };
  const pubkeys = Array.from({length: validatorCount + registrationCount}, (_, i) =>
    interopSecretKey(i).toPublicKey().toBytes()
  );
  for (let i = 0; i < pubkeys.length; i++) {
    const withdrawalCredentials = new Uint8Array(32);
    withdrawalCredentials[0] = COMPOUNDING_WITHDRAWAL_PREFIX;
    withdrawalCredentials.set(address(i), 12);
    state.validators.push({
      pubkey: pubkeys[i],
      withdrawalCredentials,
      effectiveBalance: 32e9,
      slashed: false,
      activationEligibilityEpoch: 0,
      activationEpoch: 0,
      exitEpoch: FAR_FUTURE_EPOCH,
      withdrawableEpoch: FAR_FUTURE_EPOCH,
    });
    state.balances.push(32e9);
    state.previousEpochParticipation.push(0);
    state.currentEpochParticipation.push(0);
    state.inactivityScores.push(0);
  }
  state.currentSyncCommittee.pubkeys.fill(state.validators[0].pubkey);
  state.nextSyncCommittee.pubkeys.fill(state.validators[0].pubkey);

  for (let i = 0; i < registrationCount; i++) {
    state.validatorPqRegistrations.push(registration(validatorCount + i));
  }
  pubkeyCache.ensureCapacity(pubkeys.length);
  return ssz.heze.BeaconState.serialize(state);
}

function registrationRequest(validatorIndex: number): heze.ValidatorPQRegistrationRequest {
  return {
    sourceAddress: address(validatorIndex),
    validatorPubkey: interopSecretKey(validatorIndex).toPublicKey().toBytes(),
    pqData: pqData(validatorIndex),
    sweepThreshold: 32,
  };
}

for (const registrationCount of [100_000]) {
  describe(`PQ registrations - ${registrationCount} registered`, () => {
    const stateBytes = getStateBytes(registrationCount);
    const requests = Array.from({length: requestCount}, (_, i) => registrationRequest(i));

    // Positions are built once per state and then shared with clones, as for a chain of blocks
    const warmState = createCachedBeaconState(
      ssz.heze.BeaconState.deserializeToViewDU(stateBytes),
      {config, pubkeyCache},
      {skipSyncCommitteeCache: true}
    ) as CachedBeaconStateHeze;
    processValidatorPqRegistrationRequest(warmState, registrationRequest(warmupValidator));
    warmState.commit();

    bench({
      id: `TS ${requestCount} validator PQ registration requests`,
      beforeEach: () => warmState.clone(),
      fn: (state) => {
        for (const request of requests) {
          processValidatorPqRegistrationRequest(state, request);
        }
      },
    });

    bench({
      id: "TS build PQ registration positions",
      minRuns: 3,
      maxRuns: 5,
      maxWarmUpRuns: 1,
      beforeEach: () => {
        const state = warmState.clone();
        state.pqRegistrationPositions = null;
        return state;
      },
      fn: (state) => {
        getValidatorPqRegistration(state, warmupValidator);
      },
    });

    // The native view builds its positions in the post state of a parent payload, later ones share them
    const nativeView = createBeaconStateView({
      nativeStateTransition: true,
      config,
      stateBytes,
    }) as IBeaconStateViewGloas;
    const warmupPayload = ssz.heze.ExecutionRequests.defaultValue();
    warmupPayload.validatorPqRegistrations.push(registrationRequest(warmupValidator));
    const warmNative = nativeView.withParentPayloadApplied(warmupPayload);
    nativeView.release();

    const registrationPayload = ssz.heze.ExecutionRequests.defaultValue();
    registrationPayload.validatorPqRegistrations = requests;
    bench({
      id: `native ${requestCount} validator PQ registration requests`,
      fn: () => warmNative.withParentPayloadApplied(registrationPayload).release(),
    });
  });
}
