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
  MIN_DEPOSIT_AMOUNT,
  PAYLOAD_BUILDER_VERSION,
  SLOTS_PER_EPOCH,
} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {IndexedBuilderState} from "../../../src/block/indexedBuilderState.js";
import {initiateValidatorExit} from "../../../src/block/initiateValidatorExit.js";
import {
  IndexedBuilderPqRegistrations,
  processBuilderPqRegistrationRequest,
} from "../../../src/block/processBuilderPqRegistrationRequest.js";
import {
  applyParentExecutionPayload,
  processParentExecutionPayload,
} from "../../../src/block/processParentExecutionPayload.js";
import {
  IndexedValidatorPqRegistrations,
  processValidatorPqRegistrationRequest,
} from "../../../src/block/processValidatorPqRegistrationRequest.js";
import {createCachedBeaconState} from "../../../src/index.js";
import {CachedBeaconStateHeze} from "../../../src/types.js";
import {initiateBuilderExit} from "../../../src/util/gloas.js";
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

describe("Heze EIP-8483 PQ registration requests", () => {
  it("registers, overwrites, and releases validator PQ pubkeys through applyParentExecutionPayload", () => {
    const state = buildHezeState();
    const v0 = state.validators.getReadonly(0);
    const v1 = state.validators.getReadonly(1);
    const v2 = state.validators.getReadonly(2);
    const pqA = new Uint8Array(64).fill(0xaa);
    const pqB = new Uint8Array(64).fill(0xbb);
    const pqASamePrefix = new Uint8Array(64);
    pqASamePrefix.set(pqA.subarray(0, 32), 0);
    pqASamePrefix.fill(0xcc, 32);
    const pqAOtherSuffix = new Uint8Array(64);
    pqAOtherSuffix.set(pqA.subarray(0, 32), 0);
    pqAOtherSuffix.fill(0xee, 32);

    const requests = ssz.heze.ExecutionRequests.defaultValue();
    requests.validatorPqRegistrations.push(
      // Valid registration for v0
      {sourceAddress: v0.withdrawalCredentials.subarray(12), validatorPubkey: v0.pubkey, pqData: pqA},
      // Rejected: 0x00 withdrawal credential
      {
        sourceAddress: v2.withdrawalCredentials.subarray(12),
        validatorPubkey: v2.pubkey,
        pqData: new Uint8Array(64).fill(0xdd),
      },
      // Rejected: same 32-byte prefix already registered by v0
      {sourceAddress: v1.withdrawalCredentials.subarray(12), validatorPubkey: v1.pubkey, pqData: pqASamePrefix},
      // Overwrite v0 with pqB, releasing pqA's prefix
      {sourceAddress: v0.withdrawalCredentials.subarray(12), validatorPubkey: v0.pubkey, pqData: pqB},
      // Now v1 can claim pqA
      {sourceAddress: v1.withdrawalCredentials.subarray(12), validatorPubkey: v1.pubkey, pqData: pqA},
      // v1 keeps its public key and only changes the second half
      {sourceAddress: v1.withdrawalCredentials.subarray(12), validatorPubkey: v1.pubkey, pqData: pqAOtherSuffix}
    );

    applyParentExecutionPayload(state, requests);

    expect(state.validatorPqRegistrations.length).toBe(2);
    expect(state.validatorPqRegistrations.getReadonly(0).validatorIndex).toBe(0);
    expect(state.validatorPqRegistrations.getReadonly(0).pqData).toEqual(pqB);
    expect(state.validatorPqRegistrations.getReadonly(1).validatorIndex).toBe(1);
    expect(state.validatorPqRegistrations.getReadonly(1).pqData).toEqual(pqAOtherSuffix);
  });

  it("removes validator PQ registration on initiateValidatorExit preserving order", () => {
    const state = buildHezeState();
    const v0 = state.validators.getReadonly(0);
    const v1 = state.validators.getReadonly(1);
    const indexed = new IndexedValidatorPqRegistrations(state);
    processValidatorPqRegistrationRequest(
      state,
      {
        sourceAddress: v0.withdrawalCredentials.subarray(12),
        validatorPubkey: v0.pubkey,
        pqData: new Uint8Array(64).fill(0x11),
      },
      indexed
    );
    processValidatorPqRegistrationRequest(
      state,
      {
        sourceAddress: v1.withdrawalCredentials.subarray(12),
        validatorPubkey: v1.pubkey,
        pqData: new Uint8Array(64).fill(0x22),
      },
      indexed
    );

    initiateValidatorExit(ForkSeq.heze, state, state.validators.get(0), 0);

    expect(state.validatorPqRegistrations.length).toBe(1);
    expect(state.validatorPqRegistrations.getReadonly(0).validatorIndex).toBe(1);
  });

  it("registers, overwrites, and removes builder PQ registrations", () => {
    const state = buildHezeState();
    const b0 = state.builders.getReadonly(0);
    const b1 = state.builders.getReadonly(1);
    const pq0 = new Uint8Array(32).fill(0x41);
    const pq1 = new Uint8Array(32).fill(0x42);
    const indexed = new IndexedBuilderState(state);
    const pqIndexed = new IndexedBuilderPqRegistrations(state);

    processBuilderPqRegistrationRequest(
      indexed,
      {
        sourceAddress: b0.executionAddress,
        builderPubkey: b0.pubkey,
        pqData: pq0,
      },
      pqIndexed
    );
    processBuilderPqRegistrationRequest(
      indexed,
      {
        sourceAddress: b1.executionAddress,
        builderPubkey: b1.pubkey,
        pqData: pq0,
      },
      pqIndexed
    );
    processBuilderPqRegistrationRequest(
      indexed,
      {
        sourceAddress: b1.executionAddress,
        builderPubkey: b1.pubkey,
        pqData: pq1,
      },
      pqIndexed
    );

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
