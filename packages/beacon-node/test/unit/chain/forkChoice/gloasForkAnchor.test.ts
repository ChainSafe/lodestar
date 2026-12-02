import {describe, expect, it, vi} from "vitest";
import {getConfig} from "@lodestar/config/test-utils";
import {PayloadStatus} from "@lodestar/fork-choice";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {
  BeaconStateGloas,
  BeaconStateView,
  computeAnchorCheckpoint,
  getEffectiveBalanceIncrementsZeroed,
} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {ChainEventEmitter, initializeForkChoice} from "../../../../src/chain/index.js";
import {createCachedBeaconStateTest} from "../../../utils/cachedBeaconState.js";
import {generateState} from "../../../utils/state.js";

vi.unmock("@lodestar/fork-choice");

describe("fork choice anchored at the Gloas fork over a pre-Gloas block", () => {
  const config = getConfig(ForkName.gloas, 1);
  const forkSlot = SLOTS_PER_EPOCH;
  const fuluPayload = new Uint8Array(32).fill(0x11);
  const fuluGasLimit = 36_000_000;

  /** The fork epoch's checkpoint state: the last Fulu block, upgraded to Gloas through empty slots */
  function initialize(isFinalizedState: boolean) {
    const latestBlockHeader = ssz.phase0.BeaconBlockHeader.defaultValue();
    latestBlockHeader.slot = forkSlot - 1;
    const latestExecutionPayloadBid = ssz.gloas.ExecutionPayloadBid.defaultValue();
    latestExecutionPayloadBid.blockHash = fuluPayload;
    latestExecutionPayloadBid.parentBlockHash = new Uint8Array(32).fill(0x10);
    latestExecutionPayloadBid.gasLimit = BigInt(fuluGasLimit);
    const state = generateState({slot: forkSlot, latestBlockHeader}, config) as BeaconStateGloas;
    state.latestBlockHash = fuluPayload;
    state.latestExecutionPayloadBid = ssz.gloas.ExecutionPayloadBid.toViewDU(latestExecutionPayloadBid);
    const cachedState = createCachedBeaconStateTest(state, config);
    const anchorRoot = computeAnchorCheckpoint(config, cachedState).checkpoint.root;
    const forkChoice = initializeForkChoice(
      config,
      new ChainEventEmitter(),
      forkSlot + 1,
      new BeaconStateView(cachedState),
      isFinalizedState,
      {},
      () => getEffectiveBalanceIncrementsZeroed(0),
      () => null,
      null
    );
    return {forkChoice, anchorRoot};
  }

  it.each([true, false])("gives a bid building on the anchor its payload, finalized state: %s", (isFinalizedState) => {
    const {forkChoice, anchorRoot} = initialize(isFinalizedState);

    expect(forkChoice.getBlockHexAndBlockHash(toRootHex(anchorRoot), toRootHex(fuluPayload))).toMatchObject({
      payloadStatus: PayloadStatus.FULL,
      executionPayloadGasLimit: fuluGasLimit,
    });
  });
});
