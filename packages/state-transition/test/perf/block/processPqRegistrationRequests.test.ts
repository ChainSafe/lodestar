import {bench, describe} from "@chainsafe/benchmark";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {
  COMPOUNDING_WITHDRAWAL_PREFIX,
  FAR_FUTURE_EPOCH,
  FULL_EXIT_REQUEST_AMOUNT,
  ForkName,
  ForkSeq,
  MAX_WITHDRAWAL_REQUESTS_PER_PAYLOAD,
  SLOTS_PER_EPOCH,
} from "@lodestar/params";
import {heze, ssz} from "@lodestar/types";
import {initiateValidatorExit} from "../../../src/block/initiateValidatorExit.js";
import {PendingConsolidationTargets} from "../../../src/block/pendingConsolidationTargets.js";
import {processValidatorPqRegistrationRequest} from "../../../src/block/processValidatorPqRegistrationRequest.js";
import {createCachedBeaconState} from "../../../src/index.js";
import {IBeaconStateViewGloas} from "../../../src/stateView/interface.js";
import {createBeaconStateView} from "../../../src/stateView/stateViewFactory.js";
import {CachedBeaconStateHeze} from "../../../src/types.js";
import {removeValidatorPqRegistration} from "../../../src/util/heze.js";
import {interopSecretKey} from "../../../src/util/interop.js";

// PERF: The registrations of a state grow with the number of registered validators, up to the whole validator set.
// Requests, exits and overwrites look up one validator and a removal only moves the last registration, so they must
// not depend on that number.

const requestCount = 1024;
const exitCount = MAX_WITHDRAWAL_REQUESTS_PER_PAYLOAD;
// Requesters, then validators that exit with a registration, then validators that exit without one, then one
// validator that registers before the benchmarks so that they start from built positions
const registeredExiter = (i: number): number => requestCount + i;
const unregisteredExiter = (i: number): number => requestCount + exitCount + i;
const warmupValidator = requestCount + 2 * exitCount;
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

/**
 * Heze state with `registrationCount` registrations. Most belong to validator indices past the registry, since
 * only the list size matters, and the registered exiters are spread over the list.
 */
function getStateBytes(registrationCount: number): Uint8Array {
  const state = ssz.heze.BeaconState.defaultValue();
  state.slot = (chainConfig.SHARD_COMMITTEE_PERIOD + 1) * SLOTS_PER_EPOCH;
  state.fork = {
    previousVersion: chainConfig.GLOAS_FORK_VERSION,
    currentVersion: chainConfig.HEZE_FORK_VERSION,
    epoch: 0,
  };
  for (let i = 0; i < validatorCount; i++) {
    const withdrawalCredentials = new Uint8Array(32);
    withdrawalCredentials[0] = COMPOUNDING_WITHDRAWAL_PREFIX;
    withdrawalCredentials.set(address(i), 12);
    state.validators.push({
      pubkey: interopSecretKey(i).toPublicKey().toBytes(),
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
  for (let i = 0; i < exitCount; i++) {
    const position = Math.floor(((i + 0.5) * registrationCount) / exitCount);
    state.validatorPqRegistrations[position] = registration(registeredExiter(i));
  }
  pubkeyCache.ensureCapacity(validatorCount);
  return ssz.heze.BeaconState.serialize(state);
}

function registrationRequest(validatorIndex: number): heze.ValidatorPQRegistrationRequest {
  const pubkey = interopSecretKey(validatorIndex).toPublicKey().toBytes();
  return {
    sourceAddress: address(validatorIndex),
    validatorPubkey: pubkey,
    pqData: pqData(validatorIndex),
    targetPubkey: pubkey,
    sweepThreshold: 32,
  };
}

function fullExitRequests(validatorIndex: (i: number) => number): heze.ExecutionRequests {
  const requests = ssz.heze.ExecutionRequests.defaultValue();
  for (let i = 0; i < exitCount; i++) {
    requests.withdrawals.push({
      sourceAddress: address(validatorIndex(i)),
      validatorPubkey: interopSecretKey(validatorIndex(i)).toPublicKey().toBytes(),
      amount: BigInt(FULL_EXIT_REQUEST_AMOUNT),
    });
  }
  return requests;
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
    processValidatorPqRegistrationRequest(
      warmState,
      registrationRequest(warmupValidator),
      new PendingConsolidationTargets(warmState)
    );
    warmState.commit();

    bench({
      id: `TS ${requestCount} validator PQ registration requests`,
      beforeEach: () => warmState.clone(),
      fn: (state) => {
        const pendingConsolidationTargets = new PendingConsolidationTargets(state);
        for (const request of requests) {
          processValidatorPqRegistrationRequest(state, request, pendingConsolidationTargets);
        }
      },
    });

    bench({
      id: `TS ${exitCount} exits without PQ registration`,
      beforeEach: () => warmState.clone(),
      fn: (state) => {
        for (let i = 0; i < exitCount; i++) {
          const index = unregisteredExiter(i);
          initiateValidatorExit(ForkSeq.heze, state, state.validators.get(index), index);
        }
      },
    });

    bench({
      id: "TS 1 exit with PQ registration",
      minRuns: 3,
      maxRuns: 5,
      maxWarmUpRuns: 1,
      beforeEach: () => warmState.clone(),
      fn: (state) => {
        const index = registeredExiter(exitCount >> 1);
        initiateValidatorExit(ForkSeq.heze, state, state.validators.get(index), index);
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
      fn: (state) => removeValidatorPqRegistration(state, unregisteredExiter(0)),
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

    const registeredExits = fullExitRequests(registeredExiter);
    bench({
      id: `native ${exitCount} full exits with PQ registration`,
      minRuns: 3,
      maxRuns: 5,
      maxWarmUpRuns: 1,
      fn: () => warmNative.withParentPayloadApplied(registeredExits).release(),
    });

    const unregisteredExits = fullExitRequests(unregisteredExiter);
    bench({
      id: `native ${exitCount} full exits without PQ registration`,
      fn: () => warmNative.withParentPayloadApplied(unregisteredExits).release(),
    });
  });
}
