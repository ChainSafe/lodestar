import {describe, expect, it} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {SecretKey} from "@lodestar/native/blst";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {
  FAR_FUTURE_EPOCH,
  ForkName,
  ForkSeq,
  MAX_EFFECTIVE_BALANCE,
  MIN_DEPOSIT_AMOUNT,
  PAYLOAD_BUILDER_VERSION,
  SLOTS_PER_EPOCH,
} from "@lodestar/params";
import {gloas, ssz} from "@lodestar/types";
import {processAttesterSlashing} from "../../../src/block/processAttesterSlashing.js";
import {applyParentExecutionPayload} from "../../../src/block/processParentExecutionPayload.js";
import {createCachedBeaconState} from "../../../src/index.js";
import {CachedBeaconStateGloas} from "../../../src/types.js";
import {getPendingBalanceToWithdrawForBuilder, isActiveBuilder} from "../../../src/util/gloas.js";

const builderIndex = 0;
const bidValue = 100_000_000;

/**
 * State at the start of epoch 2 whose latest block is a slot 3 builder block. The payment for
 * that block was evicted from builderPendingPayments by the two epoch transitions in between.
 */
function buildStateWithEvictedPayment(value: number): CachedBeaconStateGloas {
  const config = getConfig(ForkName.gloas);
  const view = ssz.gloas.BeaconState.defaultViewDU();
  view.slot = 2 * SLOTS_PER_EPOCH;
  view.fork = ssz.phase0.Fork.toViewDU({
    previousVersion: config.GENESIS_FORK_VERSION,
    currentVersion: config.GLOAS_FORK_VERSION,
    epoch: 0,
  });
  view.finalizedCheckpoint = ssz.phase0.Checkpoint.toViewDU({epoch: 1, root: new Uint8Array(32)});
  view.latestBlockHeader = ssz.phase0.BeaconBlockHeader.toViewDU({
    ...ssz.phase0.BeaconBlockHeader.defaultValue(),
    slot: 3,
  });
  view.validators.push(
    ssz.phase0.Validator.toViewDU({
      ...ssz.phase0.Validator.defaultValue(),
      pubkey: SecretKey.fromBytes(Buffer.alloc(32, 1)).toPublicKey().toBytes(),
      activationEpoch: 0,
      effectiveBalance: MAX_EFFECTIVE_BALANCE,
      exitEpoch: FAR_FUTURE_EPOCH,
      withdrawableEpoch: FAR_FUTURE_EPOCH,
    })
  );
  view.balances.push(MAX_EFFECTIVE_BALANCE);
  view.previousEpochParticipation.push(0);
  view.currentEpochParticipation.push(0);
  view.builders.push(
    ssz.gloas.Builder.toViewDU({
      pubkey: Buffer.alloc(48, 1),
      version: PAYLOAD_BUILDER_VERSION,
      executionAddress: Buffer.alloc(20, 2),
      balance: 2 * MIN_DEPOSIT_AMOUNT,
      depositEpoch: 0,
      withdrawableEpoch: FAR_FUTURE_EPOCH,
    })
  );
  view.latestExecutionPayloadBid = ssz.gloas.ExecutionPayloadBid.toViewDU({
    ...ssz.gloas.ExecutionPayloadBid.defaultValue(),
    parentBlockHash: Buffer.alloc(32, 3),
    blockHash: Buffer.alloc(32, 4),
    builderIndex,
    slot: 3,
    value,
    feeRecipient: Buffer.alloc(20, 5),
  });
  view.commit();
  return createCachedBeaconState(
    view,
    {config: createBeaconConfig(config, view.genesisValidatorsRoot), pubkeyCache},
    {skipSyncCommitteeCache: true}
  ) as CachedBeaconStateGloas;
}

function exitRequestFor(state: CachedBeaconStateGloas): gloas.ExecutionRequests {
  const builder = state.builders.getReadonly(builderIndex);
  return {
    ...ssz.gloas.ExecutionRequests.defaultValue(),
    builderExits: [{sourceAddress: builder.executionAddress, pubkey: builder.pubkey}],
  };
}

describe("applyParentExecutionPayload", () => {
  it("clears an unqueued builder payment on attester slashing without debiting the builder", () => {
    const state = buildStateWithEvictedPayment(bidValue);
    state.builderPendingPayments.set(
      SLOTS_PER_EPOCH,
      ssz.gloas.BuilderPendingPayment.toViewDU({
        proposerIndex: 0,
        weight: 1,
        withdrawal: {
          amount: bidValue,
          builderIndex,
          feeRecipient: state.latestExecutionPayloadBid.feeRecipient,
        },
      })
    );
    const builderBalance = state.builders.getReadonly(builderIndex).balance;

    const slashing = ssz.electra.AttesterSlashing.defaultValue();
    slashing.attestation1.attestingIndices = [0];
    slashing.attestation2.attestingIndices = [0];
    slashing.attestation2.data.beaconBlockRoot = Buffer.alloc(32, 1);
    processAttesterSlashing(ForkSeq.gloas, state, slashing, false);
    state.commit();

    expect(state.validators.getReadonly(0).slashed).toBe(true);
    expect(state.builderPendingPayments.getReadonly(SLOTS_PER_EPOCH).toValue()).toEqual(
      ssz.gloas.BuilderPendingPayment.defaultValue()
    );
    expect(state.builderPendingWithdrawals.length).toBe(0);
    expect(state.builders.getReadonly(builderIndex).balance).toBe(builderBalance);
  });

  it("rejects a builder exit request while the evicted payment is re-added", () => {
    const state = buildStateWithEvictedPayment(bidValue);
    expect(isActiveBuilder(state.builders.getReadonly(builderIndex), state.finalizedCheckpoint.epoch)).toBe(true);
    expect(getPendingBalanceToWithdrawForBuilder(state, builderIndex)).toBe(0);

    applyParentExecutionPayload(state, exitRequestFor(state));

    expect(state.builderPendingWithdrawals.length).toBe(1);
    expect(state.builderPendingWithdrawals.get(0).amount).toBe(bidValue);
    expect(state.builders.getReadonly(builderIndex).withdrawableEpoch).toBe(FAR_FUTURE_EPOCH);
  });

  it("accepts a builder exit request when the parent bid had no payment", () => {
    const state = buildStateWithEvictedPayment(0);

    applyParentExecutionPayload(state, exitRequestFor(state));

    expect(state.builderPendingWithdrawals.length).toBe(0);
    expect(state.builders.getReadonly(builderIndex).withdrawableEpoch).not.toBe(FAR_FUTURE_EPOCH);
  });
});
