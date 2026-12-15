import {describe, expect, it} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {
  BLS_WITHDRAWAL_PREFIX,
  COMPOUNDING_WITHDRAWAL_PREFIX,
  ETH1_ADDRESS_WITHDRAWAL_PREFIX,
  FAR_FUTURE_EPOCH,
  ForkName,
  ForkSeq,
  MAX_VALIDATOR_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD,
  MIN_DEPOSIT_AMOUNT,
  PAYLOAD_BUILDER_VERSION,
  SLOTS_PER_EPOCH,
} from "@lodestar/params";
import {heze, ssz} from "@lodestar/types";
import {IndexedBuilderState} from "../../../src/block/indexedBuilderState.js";
import {initiateValidatorExit} from "../../../src/block/initiateValidatorExit.js";
import {PendingConsolidationTargets} from "../../../src/block/pendingConsolidationTargets.js";
import {processBuilderPqRegistrationRequest} from "../../../src/block/processBuilderPqRegistrationRequest.js";
import {
  applyParentExecutionPayload,
  processParentExecutionPayload,
} from "../../../src/block/processParentExecutionPayload.js";
import {processValidatorPqRegistrationRequest} from "../../../src/block/processValidatorPqRegistrationRequest.js";
import {pqPubkeyRegistrants} from "../../../src/cache/pqRegistrationCache.js";
import {createCachedBeaconState} from "../../../src/index.js";
import {CachedBeaconStateHeze} from "../../../src/types.js";
import {initiateBuilderExit} from "../../../src/util/gloas.js";
import {removeValidatorPqRegistration} from "../../../src/util/heze.js";
import {interopSecretKey} from "../../../src/util/interop.js";

function makeWithdrawalCredentials(prefix: number, address: Uint8Array): Uint8Array {
  const creds = new Uint8Array(32);
  creds[0] = prefix;
  creds.set(address, 12);
  return creds;
}

function buildHezeState(opts?: {hezeForkEpoch?: number; slot?: number; parentBidSlot?: number}): CachedBeaconStateHeze {
  const hezeForkEpoch = opts?.hezeForkEpoch ?? 0;
  const baseConfig = getConfig(ForkName.heze);
  const chainConfig = {...baseConfig, HEZE_FORK_EPOCH: hezeForkEpoch};
  const view = ssz.heze.BeaconState.defaultViewDU();
  view.slot = opts?.slot ?? hezeForkEpoch * SLOTS_PER_EPOCH + 1;
  view.fork = ssz.phase0.Fork.toViewDU({
    previousVersion: chainConfig.GLOAS_FORK_VERSION,
    currentVersion: chainConfig.HEZE_FORK_VERSION,
    epoch: hezeForkEpoch,
  });
  view.finalizedCheckpoint = ssz.phase0.Checkpoint.toViewDU({epoch: 1, root: new Uint8Array(32)});
  view.latestBlockHeader = ssz.phase0.BeaconBlockHeader.toViewDU({
    ...ssz.phase0.BeaconBlockHeader.defaultValue(),
    slot: opts?.parentBidSlot ?? view.slot - 1,
  });

  const addr0 = new Uint8Array(20).fill(0x11);
  const addr1 = new Uint8Array(20).fill(0x22);
  const addr2 = new Uint8Array(20).fill(0x33);

  pubkeyCache.reset();
  for (let i = 0; i < 3; i++) {
    const pubkey = interopSecretKey(i).toPublicKey().toBytes();
    const creds = [
      makeWithdrawalCredentials(COMPOUNDING_WITHDRAWAL_PREFIX, addr0),
      makeWithdrawalCredentials(ETH1_ADDRESS_WITHDRAWAL_PREFIX, addr1),
      makeWithdrawalCredentials(BLS_WITHDRAWAL_PREFIX, addr2),
    ][i];
    view.validators.push(
      ssz.phase0.Validator.toViewDU({
        pubkey,
        withdrawalCredentials: creds,
        effectiveBalance: 32_000_000_000,
        slashed: false,
        activationEligibilityEpoch: 0,
        activationEpoch: 0,
        exitEpoch: FAR_FUTURE_EPOCH,
        withdrawableEpoch: FAR_FUTURE_EPOCH,
      })
    );
    view.balances.push(32_000_000_000);
    view.previousEpochParticipation.push(0);
    view.currentEpochParticipation.push(0);
    view.inactivityScores.push(0);
  }

  for (let i = 0; i < 2; i++) {
    view.builders.push(
      ssz.gloas.Builder.toViewDU({
        pubkey: new Uint8Array(48).fill(0xa0 + i),
        version: PAYLOAD_BUILDER_VERSION,
        executionAddress: new Uint8Array(20).fill(0xb0 + i),
        balance: 2 * MIN_DEPOSIT_AMOUNT,
        depositEpoch: 0,
        withdrawableEpoch: FAR_FUTURE_EPOCH,
      })
    );
  }

  view.latestExecutionPayloadBid = ssz.gloas.ExecutionPayloadBid.toViewDU({
    ...ssz.gloas.ExecutionPayloadBid.defaultValue(),
    parentBlockHash: new Uint8Array(32).fill(0x01),
    blockHash: new Uint8Array(32).fill(0x02),
    builderIndex: 0,
    slot: opts?.parentBidSlot ?? view.slot - 1,
    value: 0,
  });

  view.commit();
  return createCachedBeaconState(
    view,
    {config: createBeaconConfig(chainConfig, view.genesisValidatorsRoot), pubkeyCache},
    {skipSyncCommitteeCache: true}
  ) as CachedBeaconStateHeze;
}

function registrationRequest(
  state: CachedBeaconStateHeze,
  validatorIndex: number,
  targetIndex: number,
  pqData: Uint8Array,
  sweepThreshold = 32
): heze.ValidatorPQRegistrationRequest {
  const validator = state.validators.getReadonly(validatorIndex);
  return {
    sourceAddress: validator.withdrawalCredentials.subarray(12),
    validatorPubkey: validator.pubkey,
    pqData,
    targetPubkey: state.validators.getReadonly(targetIndex).pubkey,
    sweepThreshold,
  };
}

describe("Heze EIP-8483 PQ registration requests", () => {
  it("registers, overwrites, and releases validator PQ pubkeys through applyParentExecutionPayload", () => {
    const state = buildHezeState();
    const pqA = new Uint8Array(80).fill(0xaa);
    const pqB = new Uint8Array(80).fill(0xbb);
    const pqASamePrefix = new Uint8Array(80);
    pqASamePrefix.set(pqA.subarray(0, 40), 0);
    pqASamePrefix.fill(0xcc, 40);
    const pqAOtherSuffix = new Uint8Array(80);
    pqAOtherSuffix.set(pqA.subarray(0, 40), 0);
    pqAOtherSuffix.fill(0xee, 40);
    const pqAOtherKeyTail = pqA.slice();
    pqAOtherKeyTail.fill(0xdd, 36, 40);

    const requests = ssz.heze.ExecutionRequests.defaultValue();
    requests.validatorPqRegistrations.push(
      // Valid registration for v0
      registrationRequest(state, 0, 0, pqA),
      // Rejected: 0x00 withdrawal credential
      registrationRequest(state, 2, 2, new Uint8Array(80).fill(0xdd)),
      // Rejected: same 40-byte prefix already registered by v0
      registrationRequest(state, 1, 1, pqASamePrefix),
      // Overwrite v0 with pqB, releasing pqA's prefix
      registrationRequest(state, 0, 0, pqB),
      // Now v1 can claim pqA
      registrationRequest(state, 1, 1, pqA),
      // v1 keeps its public key and only changes the second half
      registrationRequest(state, 1, 1, pqAOtherSuffix),
      // A public key that differs from v1's only in its last 4 bytes is not taken
      registrationRequest(state, 0, 0, pqAOtherKeyTail)
    );

    applyParentExecutionPayload(state, requests);

    expect(state.validatorPqRegistrations.length).toBe(2);
    expect(state.validatorPqRegistrations.getReadonly(0).validatorIndex).toBe(0);
    expect(state.validatorPqRegistrations.getReadonly(0).pqData).toEqual(pqAOtherKeyTail);
    expect(state.validatorPqRegistrations.getReadonly(1).validatorIndex).toBe(1);
    expect(state.validatorPqRegistrations.getReadonly(1).pqData).toEqual(pqAOtherSuffix);
  });

  it("removes validator PQ registration on initiateValidatorExit", () => {
    const state = buildHezeState();
    const pendingConsolidationTargets = new PendingConsolidationTargets(state);
    processValidatorPqRegistrationRequest(
      state,
      registrationRequest(state, 0, 0, new Uint8Array(80).fill(0x11)),
      pendingConsolidationTargets
    );
    processValidatorPqRegistrationRequest(
      state,
      registrationRequest(state, 1, 1, new Uint8Array(80).fill(0x22)),
      pendingConsolidationTargets
    );

    initiateValidatorExit(ForkSeq.heze, state, state.validators.get(0), 0);

    expect(state.validatorPqRegistrations.length).toBe(1);
    expect(state.validatorPqRegistrations.getReadonly(0).validatorIndex).toBe(1);
  });

  describe("validator PQ registration positions", () => {
    function pqData(pqPubkeyByte: number, suffixByte: number): Uint8Array {
      const data = new Uint8Array(80).fill(suffixByte);
      data.fill(pqPubkeyByte, 0, 40);
      return data;
    }

    function register(state: CachedBeaconStateHeze, validatorIndex: number, data: Uint8Array): void {
      processValidatorPqRegistrationRequest(
        state,
        registrationRequest(state, validatorIndex, validatorIndex, data),
        new PendingConsolidationTargets(state)
      );
    }

    function consolidate(state: CachedBeaconStateHeze, sourceIndex: number, targetIndex: number): void {
      processValidatorPqRegistrationRequest(
        state,
        registrationRequest(state, sourceIndex, targetIndex, new Uint8Array(80), 0),
        new PendingConsolidationTargets(state)
      );
    }

    function expectRegistrations(
      state: CachedBeaconStateHeze,
      expected: {validatorIndex: number; targetIndex?: number; pqData: Uint8Array}[]
    ): void {
      state.validatorPqRegistrations.commit();
      const registrations = state.validatorPqRegistrations.getAllReadonlyValues();
      expect(registrations.map(({slot: _, ...registration}) => registration)).toEqual(
        expected.map(({validatorIndex, targetIndex, pqData}) => ({
          validatorIndex,
          pqData,
          targetIndex: targetIndex ?? validatorIndex,
          sweepThreshold: targetIndex === undefined ? 32 : 0,
        }))
      );
      for (let position = 0; position < expected.length; position++) {
        expect(state.pqRegistrationPositions?.get(expected[position].validatorIndex)).toBe(position);
      }
    }

    it("moves the last registration into the slot of a removed one", () => {
      const state = buildHezeState();
      state.validators.get(2).withdrawalCredentials = makeWithdrawalCredentials(
        ETH1_ADDRESS_WITHDRAWAL_PREFIX,
        new Uint8Array(20).fill(0x33)
      );
      register(state, 0, pqData(0xa0, 1));
      register(state, 1, pqData(0xa1, 1));
      register(state, 2, pqData(0xa2, 1));

      removeValidatorPqRegistration(state, 0);
      expectRegistrations(state, [
        {validatorIndex: 2, pqData: pqData(0xa2, 1)},
        {validatorIndex: 1, pqData: pqData(0xa1, 1)},
      ]);

      removeValidatorPqRegistration(state, 1);
      removeValidatorPqRegistration(state, 2);
      expectRegistrations(state, []);

      register(state, 0, pqData(0xa0, 2));
      expectRegistrations(state, [{validatorIndex: 0, pqData: pqData(0xa0, 2)}]);
    });

    it("copies positions on write between cloned states", () => {
      const parent = buildHezeState();
      register(parent, 0, pqData(0xa0, 1));
      parent.commit();
      const child = parent.clone();
      expect(child.pqRegistrationPositions).toBe(parent.pqRegistrationPositions);

      register(child, 1, pqData(0xa1, 1));
      removeValidatorPqRegistration(child, 0);

      expect(child.pqRegistrationPositions).not.toBe(parent.pqRegistrationPositions);
      expectRegistrations(parent, [{validatorIndex: 0, pqData: pqData(0xa0, 1)}]);
      expect(parent.pqRegistrationPositions?.get(1)).toBeNull();
      expectRegistrations(child, [{validatorIndex: 1, pqData: pqData(0xa1, 1)}]);
      expect(child.pqRegistrationPositions?.get(0)).toBeNull();
    });

    it("rebuilds positions that describe another list than the state holds", () => {
      const state = buildHezeState();
      register(state, 0, pqData(0xa0, 1));
      // Replace the list without going through the positions, like a clone that dropped uncommitted changes
      state.validatorPqRegistrations = ssz.heze.ValidatorPQRegistrations.toViewDU([]);

      register(state, 1, pqData(0xa0, 2));
      removeValidatorPqRegistration(state, 0);

      expectRegistrations(state, [{validatorIndex: 1, pqData: pqData(0xa0, 2)}]);
    });

    it("leaves the registrations untouched on exit of a validator without one", () => {
      const state = buildHezeState();
      register(state, 0, pqData(0xa0, 1));
      state.commit();
      const rootBefore = state.hashTreeRoot();
      const positionsBefore = state.pqRegistrationPositions;

      removeValidatorPqRegistration(state, 1);

      state.commit();
      expect(state.hashTreeRoot()).toEqual(rootBefore);
      expect(state.pqRegistrationPositions).toBe(positionsBefore);
    });

    it("only blocks a PQ public key while another validator holds it", () => {
      const state = buildHezeState();
      // Validator 0 moves from key 0xa0 to 0xb0, so validator 1 can take 0xa0 but not 0xb0
      register(state, 0, pqData(0xa0, 1));
      register(state, 0, pqData(0xb0, 1));
      register(state, 1, pqData(0xb0, 2));
      register(state, 1, pqData(0xa0, 2));
      expectRegistrations(state, [
        {validatorIndex: 0, pqData: pqData(0xb0, 1)},
        {validatorIndex: 1, pqData: pqData(0xa0, 2)},
      ]);

      // Validator 1's key becomes available once its registration is removed
      removeValidatorPqRegistration(state, 1);
      register(state, 0, pqData(0xa0, 3));
      expectRegistrations(state, [{validatorIndex: 0, pqData: pqData(0xa0, 3)}]);
    });

    it("clears the shared registrants once overwrites outgrow the registrations", () => {
      const parent = buildHezeState();
      parent.validators.get(2).withdrawalCredentials = makeWithdrawalCredentials(
        ETH1_ADDRESS_WITHDRAWAL_PREFIX,
        new Uint8Array(20).fill(0x33)
      );
      register(parent, 1, pqData(0xa0, 1));
      parent.commit();
      const child = parent.clone();
      // Only the parent keeps key 0xa0
      register(child, 1, pqData(0xc0, 1));

      const maxCount = 2 * parent.validators.length + MAX_VALIDATOR_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD + 1;
      const generation = pqPubkeyRegistrants.generation;
      const keys: Uint8Array[] = [];
      for (let i = 0; i < maxCount; i++) {
        const data = pqData(0xb0, 1);
        new DataView(data.buffer).setUint32(0, i, true);
        keys.push(data);
        register(child, 0, data);
        expect(pqPubkeyRegistrants.count).toBeLessThanOrEqual(maxCount);
      }
      expect(pqPubkeyRegistrants.generation).not.toBe(generation);

      // Each state still sees validator 1's key after the clear
      register(child, 0, pqData(0xc0, 2));
      register(parent, 2, pqData(0xa0, 2));
      expectRegistrations(parent, [{validatorIndex: 1, pqData: pqData(0xa0, 1)}]);
      // A key validator 0 replaced is free again
      register(child, 1, keys[0]);
      expectRegistrations(child, [
        {validatorIndex: 1, pqData: keys[0]},
        {validatorIndex: 0, pqData: keys[maxCount - 1]},
      ]);
    });

    it("does not hold the zeroed PQ public key for a consolidation", () => {
      const state = buildHezeState();
      state.validators.get(2).withdrawalCredentials = makeWithdrawalCredentials(
        ETH1_ADDRESS_WITHDRAWAL_PREFIX,
        new Uint8Array(20).fill(0x33)
      );
      const zeroed = new Uint8Array(80);

      // Validator 0 registers the zeroed key for itself and then a consolidation, which releases the key
      register(state, 0, zeroed);
      register(state, 1, pqData(0xa1, 1));
      consolidate(state, 0, 1);
      register(state, 2, zeroed);
      expectRegistrations(state, [
        {validatorIndex: 0, targetIndex: 1, pqData: zeroed},
        {validatorIndex: 1, pqData: pqData(0xa1, 1)},
        {validatorIndex: 2, pqData: zeroed},
      ]);

      // The state adds validators 1 and 2 to the cleared registrants but not the consolidation
      pqPubkeyRegistrants.clear();
      register(state, 1, pqData(0xa1, 2));
      consolidate(state, 0, 1);
      expect(pqPubkeyRegistrants.count).toBe(2);
    });

    it("ignores a consolidation for the target of a pending consolidation", () => {
      const state = buildHezeState();
      state.validators.get(2).withdrawalCredentials = makeWithdrawalCredentials(
        ETH1_ADDRESS_WITHDRAWAL_PREFIX,
        new Uint8Array(20).fill(0x33)
      );
      register(state, 1, pqData(0xa1, 1));
      // Not committed, like a consolidation request earlier in the same payload
      state.pendingConsolidations.push(ssz.electra.PendingConsolidation.toViewDU({sourceIndex: 1, targetIndex: 0}));

      consolidate(state, 0, 1);
      consolidate(state, 2, 1);
      expectRegistrations(state, [
        {validatorIndex: 1, pqData: pqData(0xa1, 1)},
        {validatorIndex: 2, targetIndex: 1, pqData: new Uint8Array(80)},
      ]);
    });
  });

  it("registers, overwrites, and removes builder PQ registrations", () => {
    const state = buildHezeState();
    const b0 = state.builders.getReadonly(0);
    const b1 = state.builders.getReadonly(1);
    const pq0 = new Uint8Array(40).fill(0x41);
    const pq1 = new Uint8Array(40).fill(0x42);
    const indexed = new IndexedBuilderState(state);

    processBuilderPqRegistrationRequest(indexed, {
      sourceAddress: b0.executionAddress,
      builderPubkey: b0.pubkey,
      pqData: pq0,
    });
    processBuilderPqRegistrationRequest(indexed, {
      sourceAddress: b1.executionAddress,
      builderPubkey: b1.pubkey,
      pqData: pq0,
    });
    processBuilderPqRegistrationRequest(indexed, {
      sourceAddress: b1.executionAddress,
      builderPubkey: b1.pubkey,
      pqData: pq1,
    });

    expect(state.builderPqRegistrations.length).toBe(2);

    initiateBuilderExit(state, 0);

    expect(state.builderPqRegistrations.length).toBe(1);
    expect(state.builderPqRegistrations.getReadonly(0).builderPubkey).toEqual(b1.pubkey);
    expect(state.builderPqRegistrations.getReadonly(0).pqData).toEqual(pq1);
  });

  it("verifies a pre-Heze full parent against gloas.ExecutionRequests and rejects PQ requests", () => {
    const hezeForkEpoch = 2;
    const parentBidSlot = hezeForkEpoch * SLOTS_PER_EPOCH - 1;
    const state = buildHezeState({hezeForkEpoch, slot: hezeForkEpoch * SLOTS_PER_EPOCH, parentBidSlot});
    const gloasRequests = ssz.gloas.ExecutionRequests.defaultValue();
    state.latestExecutionPayloadBid.executionRequestsRoot = ssz.gloas.ExecutionRequests.hashTreeRoot(gloasRequests);

    const block = ssz.heze.BeaconBlock.defaultValue();
    block.slot = state.slot;
    block.body.signedExecutionPayloadBid.message.parentBlockHash = state.latestExecutionPayloadBid.blockHash;

    // Succeeds when PQ lists are empty and root matches gloas.ExecutionRequests
    processParentExecutionPayload(state, block);
    expect(state.latestBlockHash).toEqual(state.latestExecutionPayloadBid.blockHash);

    // Rejects when a pre-Heze parent carries PQ registration requests
    const state2 = buildHezeState({hezeForkEpoch, slot: hezeForkEpoch * SLOTS_PER_EPOCH, parentBidSlot});
    state2.latestExecutionPayloadBid.executionRequestsRoot = ssz.gloas.ExecutionRequests.hashTreeRoot(gloasRequests);
    block.body.parentExecutionRequests.validatorPqRegistrations.push(
      ssz.heze.ValidatorPQRegistrationRequest.defaultValue()
    );
    expect(() => processParentExecutionPayload(state2, block)).toThrow(
      "Pre-Heze parent execution requests cannot include PQ registration requests"
    );
  });
});
