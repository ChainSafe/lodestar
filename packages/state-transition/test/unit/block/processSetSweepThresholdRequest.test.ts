import {describe, expect, it} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {
  COMPOUNDING_WITHDRAWAL_PREFIX,
  EFFECTIVE_BALANCE_INCREMENT,
  ETH1_ADDRESS_WITHDRAWAL_PREFIX,
  FAR_FUTURE_EPOCH,
  ForkName,
  ForkSeq,
  MAX_EFFECTIVE_BALANCE_ELECTRA,
  MAX_EFFECTIVE_BALANCE_HEZE,
  MIN_ACTIVATION_BALANCE,
  SLOTS_PER_EPOCH,
} from "@lodestar/params";
import {heze, ssz} from "@lodestar/types";
import {addValidatorToRegistry} from "../../../src/block/processDeposit.js";
import {processParentExecutionPayload} from "../../../src/block/processParentExecutionPayload.js";
import {processSetSweepThresholdRequest} from "../../../src/block/processSetSweepThresholdRequest.js";
import {beforeProcessEpoch} from "../../../src/cache/epochTransitionCache.js";
import {processEffectiveBalanceUpdates} from "../../../src/epoch/processEffectiveBalanceUpdates.js";
import {createCachedBeaconState} from "../../../src/index.js";
import {upgradeStateToHeze} from "../../../src/slot/upgradeStateToHeze.js";
import {CachedBeaconStateGloas, CachedBeaconStateHeze} from "../../../src/types.js";
import {switchToCompoundingValidator, withSweepThreshold} from "../../../src/util/electra.js";
import {interopSecretKey} from "../../../src/util/interop.js";
import {getSweepThreshold, isPartiallyWithdrawableValidator} from "../../../src/util/validator.js";

const ETH = EFFECTIVE_BALANCE_INCREMENT;
const address = new Uint8Array(20).fill(0x11);

function credentials(prefix: number, thresholdBytes: [number, number] = [0, 0]): Uint8Array {
  const creds = new Uint8Array(32);
  creds[0] = prefix;
  creds[1] = thresholdBytes[0];
  creds[2] = thresholdBytes[1];
  creds.set(address, 12);
  return creds;
}

/** Validator 0 is compounding at the default threshold, validator 1 has 0x01 credentials */
function buildState<F extends ForkName.gloas | ForkName.heze>(
  fork: F,
  opts?: {slot?: number; parentBidSlot?: number; hezeForkEpoch?: number}
): F extends ForkName.heze ? CachedBeaconStateHeze : CachedBeaconStateGloas {
  const hezeForkEpoch = opts?.hezeForkEpoch ?? (fork === ForkName.heze ? 0 : 2);
  const chainConfig = {...getConfig(ForkName.heze), HEZE_FORK_EPOCH: hezeForkEpoch};
  const view = ssz[fork].BeaconState.defaultViewDU();
  view.slot = opts?.slot ?? 1;
  view.fork = ssz.phase0.Fork.toViewDU({
    previousVersion: chainConfig.GLOAS_FORK_VERSION,
    currentVersion: fork === ForkName.heze ? chainConfig.HEZE_FORK_VERSION : chainConfig.GLOAS_FORK_VERSION,
    epoch: 0,
  });
  view.latestBlockHeader = ssz.phase0.BeaconBlockHeader.toViewDU({
    ...ssz.phase0.BeaconBlockHeader.defaultValue(),
    slot: opts?.parentBidSlot ?? view.slot - 1,
  });

  pubkeyCache.reset();
  const validatorCreds = [
    credentials(COMPOUNDING_WITHDRAWAL_PREFIX, fork === ForkName.heze ? [0x00, 0x08] : [0, 0]),
    credentials(ETH1_ADDRESS_WITHDRAWAL_PREFIX),
  ];
  for (const [i, withdrawalCredentials] of validatorCreds.entries()) {
    view.validators.push(
      ssz.phase0.Validator.toViewDU({
        pubkey: interopSecretKey(i).toPublicKey().toBytes(),
        withdrawalCredentials,
        effectiveBalance: MIN_ACTIVATION_BALANCE,
        slashed: false,
        activationEligibilityEpoch: 0,
        activationEpoch: 0,
        exitEpoch: FAR_FUTURE_EPOCH,
        withdrawableEpoch: FAR_FUTURE_EPOCH,
      })
    );
    view.balances.push(MIN_ACTIVATION_BALANCE);
    view.previousEpochParticipation.push(0);
    view.currentEpochParticipation.push(0);
    view.inactivityScores.push(0);
  }

  view.latestExecutionPayloadBid = ssz.gloas.ExecutionPayloadBid.toViewDU({
    ...ssz.gloas.ExecutionPayloadBid.defaultValue(),
    blockHash: new Uint8Array(32).fill(0x02),
    slot: opts?.parentBidSlot ?? view.slot - 1,
  });

  view.commit();
  return createCachedBeaconState(
    view,
    {config: createBeaconConfig(chainConfig, view.genesisValidatorsRoot), pubkeyCache},
    {skipSyncCommitteeCache: true}
  ) as F extends ForkName.heze ? CachedBeaconStateHeze : CachedBeaconStateGloas;
}

function request(state: CachedBeaconStateHeze, threshold: number, index = 0): heze.SetSweepThresholdRequest {
  return {
    sourceAddress: address,
    validatorPubkey: state.validators.getReadonly(index).pubkey,
    threshold: BigInt(threshold),
  };
}

describe("Heze EIP-8148 sweep threshold", () => {
  it("reads and writes the threshold in bytes 1..2 of compounding credentials", () => {
    const creds = withSweepThreshold(credentials(COMPOUNDING_WITHDRAWAL_PREFIX), 1000 * ETH);
    expect([creds[1], creds[2]]).toEqual([0xe8, 0x03]);
    expect(getSweepThreshold(creds)).toBe(1000 * ETH);

    for (const bytes of [
      [0, 0],
      [31, 0],
      [0x01, 0x20],
      [0xff, 0xff],
    ] as [number, number][]) {
      expect(getSweepThreshold(credentials(COMPOUNDING_WITHDRAWAL_PREFIX, bytes))).toBe(MAX_EFFECTIVE_BALANCE_ELECTRA);
    }
    expect(getSweepThreshold(credentials(COMPOUNDING_WITHDRAWAL_PREFIX, [32, 0]))).toBe(MIN_ACTIVATION_BALANCE);
    expect(getSweepThreshold(credentials(COMPOUNDING_WITHDRAWAL_PREFIX, [0x01, 0x08]))).toBe(2049 * ETH);
    expect(getSweepThreshold(credentials(COMPOUNDING_WITHDRAWAL_PREFIX, [0x00, 0x20]))).toBe(
      MAX_EFFECTIVE_BALANCE_HEZE
    );
    expect(getSweepThreshold(credentials(ETH1_ADDRESS_WITHDRAWAL_PREFIX, [0xe8, 0x03]))).toBe(MIN_ACTIVATION_BALANCE);
  });

  it("sets the threshold of a compounding validator from its withdrawal address", () => {
    const state = buildState(ForkName.heze);
    processSetSweepThresholdRequest(state, request(state, 100 * ETH));
    expect(getSweepThreshold(state.validators.getReadonly(0).withdrawalCredentials)).toBe(100 * ETH);
    processSetSweepThresholdRequest(state, request(state, MAX_EFFECTIVE_BALANCE_HEZE));
    expect(getSweepThreshold(state.validators.getReadonly(0).withdrawalCredentials)).toBe(MAX_EFFECTIVE_BALANCE_HEZE);
  });

  it("ignores invalid set sweep threshold requests", () => {
    const cases: {name: string; mutate: (state: CachedBeaconStateHeze, req: heze.SetSweepThresholdRequest) => void}[] =
      [
        {name: "unknown pubkey", mutate: (_, req) => (req.validatorPubkey = new Uint8Array(48).fill(0xee))},
        {
          name: "non-compounding",
          mutate: (state, req) => (req.validatorPubkey = state.validators.getReadonly(1).pubkey),
        },
        {name: "wrong source address", mutate: (_, req) => (req.sourceAddress = new Uint8Array(20).fill(0x99))},
        {name: "exiting", mutate: (state) => (state.validators.get(0).exitEpoch = 10)},
        {name: "unchanged", mutate: (_, req) => (req.threshold = BigInt(MAX_EFFECTIVE_BALANCE_ELECTRA))},
        {name: "below balance", mutate: (state) => state.balances.set(0, 100 * ETH + 1)},
        {name: "not a multiple of the increment", mutate: (_, req) => (req.threshold = BigInt(100 * ETH + 1))},
        {name: "below minimum", mutate: (_, req) => (req.threshold = BigInt(31 * ETH))},
        {name: "above maximum", mutate: (_, req) => (req.threshold = BigInt(MAX_EFFECTIVE_BALANCE_HEZE + ETH))},
        {name: "above 2**53", mutate: (_, req) => (req.threshold = BigInt(2) ** BigInt(64) - BigInt(1))},
      ];

    for (const {name, mutate} of cases) {
      const state = buildState(ForkName.heze);
      const req = request(state, 100 * ETH);
      mutate(state, req);
      const before = state.validators.getReadonly(0).withdrawalCredentials.slice();
      processSetSweepThresholdRequest(state, req);
      expect(state.validators.getReadonly(0).withdrawalCredentials, name).toEqual(before);
    }
  });

  it("processes sweep threshold requests of a full parent and rejects them on a pre-Heze parent", () => {
    const requests = ssz.heze.ExecutionRequests.defaultValue();
    const state = buildState(ForkName.heze);
    requests.sweepThresholds.push(request(state, 100 * ETH));
    state.latestExecutionPayloadBid.executionRequestsRoot = ssz.heze.ExecutionRequests.hashTreeRoot(requests);

    const block = ssz.heze.BeaconBlock.defaultValue();
    block.slot = state.slot;
    block.body.signedExecutionPayloadBid.message.parentBlockHash = state.latestExecutionPayloadBid.blockHash;
    block.body.parentExecutionRequests = requests;
    processParentExecutionPayload(state, block);
    expect(getSweepThreshold(state.validators.getReadonly(0).withdrawalCredentials)).toBe(100 * ETH);

    const hezeForkEpoch = 2;
    const preForkState = buildState(ForkName.heze, {
      hezeForkEpoch,
      slot: hezeForkEpoch * SLOTS_PER_EPOCH,
      parentBidSlot: hezeForkEpoch * SLOTS_PER_EPOCH - 1,
    });
    preForkState.latestExecutionPayloadBid.executionRequestsRoot = ssz.gloas.ExecutionRequests.hashTreeRoot(
      ssz.gloas.ExecutionRequests.defaultValue()
    );
    block.slot = preForkState.slot;
    expect(() => processParentExecutionPayload(preForkState, block)).toThrow(
      "Pre-Heze parent execution requests cannot include set sweep threshold requests"
    );
  });

  it("sweeps the balance above the threshold once the effective balance reaches it", () => {
    const creds = withSweepThreshold(credentials(COMPOUNDING_WITHDRAWAL_PREFIX), 100 * ETH);
    const validator = {...ssz.phase0.Validator.defaultValue(), withdrawalCredentials: creds};

    validator.effectiveBalance = 99 * ETH;
    expect(isPartiallyWithdrawableValidator(ForkSeq.heze, validator, 101 * ETH)).toBe(false);
    validator.effectiveBalance = 100 * ETH;
    expect(isPartiallyWithdrawableValidator(ForkSeq.heze, validator, 100 * ETH)).toBe(false);
    expect(isPartiallyWithdrawableValidator(ForkSeq.heze, validator, 100 * ETH + 1)).toBe(true);
    // Above the threshold is still withdrawable, Electra required equality
    validator.effectiveBalance = 101 * ETH;
    expect(isPartiallyWithdrawableValidator(ForkSeq.heze, validator, 102 * ETH)).toBe(true);
  });

  it("lowers an effective balance above a lowered threshold on an upward balance change", () => {
    const state = buildState(ForkName.heze);
    const validator = state.validators.get(0);
    validator.effectiveBalance = 100 * ETH;
    state.epochCtx.effectiveBalanceIncrementsSet(0, 100 * ETH);
    validator.withdrawalCredentials = withSweepThreshold(validator.withdrawalCredentials, 40 * ETH);
    state.balances.set(0, 140 * ETH);
    state.commit();

    processEffectiveBalanceUpdates(ForkSeq.heze, state, beforeProcessEpoch(state));
    expect(state.validators.getReadonly(0).effectiveBalance).toBe(40 * ETH);
  });

  it("stores the default for an out-of-range deposit threshold and caps the initial effective balance", () => {
    for (const {bytes, threshold} of [
      {bytes: [0, 0] as [number, number], threshold: MAX_EFFECTIVE_BALANCE_ELECTRA},
      {bytes: [40, 0] as [number, number], threshold: 40 * ETH},
    ]) {
      const state = buildState(ForkName.heze);
      addValidatorToRegistry(
        ForkSeq.heze,
        state,
        interopSecretKey(5).toPublicKey().toBytes(),
        credentials(COMPOUNDING_WITHDRAWAL_PREFIX, bytes),
        64 * ETH
      );

      const added = state.validators.getReadonly(state.validators.length - 1);
      expect(getSweepThreshold(added.withdrawalCredentials)).toBe(threshold);
      expect([added.withdrawalCredentials[1], added.withdrawalCredentials[2]]).toEqual([
        (threshold / ETH) & 0xff,
        (threshold / ETH) >> 8,
      ]);
      expect(added.effectiveBalance).toBe(Math.min(64 * ETH, threshold));
    }
  });

  it("writes the default threshold when switching to compounding credentials", () => {
    const state = buildState(ForkName.heze);
    switchToCompoundingValidator(state, 1);
    const creds = state.validators.getReadonly(1).withdrawalCredentials;
    expect([creds[0], creds[1], creds[2]]).toEqual([COMPOUNDING_WITHDRAWAL_PREFIX, 0x00, 0x08]);
  });

  it("writes the default threshold into every compounding validator at the Heze upgrade", () => {
    const stateGloas = buildState(ForkName.gloas, {slot: 2 * SLOTS_PER_EPOCH});
    stateGloas.validators.get(0).withdrawalCredentials = credentials(COMPOUNDING_WITHDRAWAL_PREFIX, [40, 0]);
    stateGloas.commit();

    const stateHeze = upgradeStateToHeze(stateGloas);
    expect(getSweepThreshold(stateHeze.validators.getReadonly(0).withdrawalCredentials)).toBe(
      MAX_EFFECTIVE_BALANCE_ELECTRA
    );
    expect(stateHeze.validators.getReadonly(0).withdrawalCredentials[1]).toBe(0x00);
    expect(stateHeze.validators.getReadonly(1).withdrawalCredentials).toEqual(
      credentials(ETH1_ADDRESS_WITHDRAWAL_PREFIX)
    );
  });
});
