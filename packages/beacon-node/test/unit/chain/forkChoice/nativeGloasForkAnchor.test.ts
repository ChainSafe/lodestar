import {describe, expect, it, vi} from "vitest";
import {getConfig} from "@lodestar/config/test-utils";
import {ExecutionStatus, PayloadStatus} from "@lodestar/fork-choice";
import {configureNativeChain} from "@lodestar/native/test-utils";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {
  BeaconStateGloas,
  BeaconStateView,
  DataAvailabilityStatus,
  IBeaconStateView,
  computeAnchorCheckpoint,
  getEffectiveBalanceIncrementsZeroed,
} from "@lodestar/state-transition";
import {Slot, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {ChainEventEmitter, initializeForkChoice} from "../../../../src/chain/index.js";
import {createCachedBeaconStateTest} from "../../../utils/cachedBeaconState.js";
import {generateState} from "../../../utils/state.js";

vi.unmock("@lodestar/fork-choice");

describe("native fork choice anchor around the Gloas fork", () => {
  const config = getConfig(ForkName.gloas, 1);
  const forkSlot = SLOTS_PER_EPOCH;
  const fuluPayload = new Uint8Array(32).fill(0x11);
  const fuluGasLimit = 36_000_000;

  /** The fork epoch's checkpoint state: a pre-Gloas block at `blockSlot`, upgraded to Gloas through empty slots */
  function initialize(blockSlot: Slot, currentSlot: Slot) {
    const latestBlockHeader = ssz.phase0.BeaconBlockHeader.defaultValue();
    latestBlockHeader.slot = blockSlot;
    const latestExecutionPayloadBid = ssz.gloas.ExecutionPayloadBid.defaultValue();
    latestExecutionPayloadBid.blockHash = fuluPayload;
    latestExecutionPayloadBid.parentBlockHash = new Uint8Array(32).fill(0x10);
    latestExecutionPayloadBid.gasLimit = BigInt(fuluGasLimit);
    const state = generateState({slot: forkSlot, latestBlockHeader}, config) as BeaconStateGloas;
    state.latestBlockHash = fuluPayload;
    state.latestExecutionPayloadBid = ssz.gloas.ExecutionPayloadBid.toViewDU(latestExecutionPayloadBid);
    const cachedState = createCachedBeaconStateTest(state, config);
    const anchorRoot = computeAnchorCheckpoint(config, cachedState).checkpoint.root;
    configureNativeChain(config);
    const forkChoice = initializeForkChoice(
      config,
      new ChainEventEmitter(),
      currentSlot,
      new BeaconStateView(cachedState),
      true,
      {nativeForkChoice: true},
      () => getEffectiveBalanceIncrementsZeroed(0),
      () => null,
      null
    );
    return {forkChoice, state, anchorRoot};
  }

  it("imports a Gloas block building on the Fulu anchor's payload", () => {
    const childSlot = forkSlot + 1;
    const {forkChoice, state, anchorRoot} = initialize(forkSlot - 1, childSlot);

    const child = ssz.gloas.BeaconBlock.defaultValue();
    child.slot = childSlot;
    child.parentRoot = anchorRoot;
    child.body.signedExecutionPayloadBid.message.parentBlockHash = fuluPayload;
    child.body.signedExecutionPayloadBid.message.blockHash = new Uint8Array(32).fill(0x12);
    const childState = {
      currentJustifiedCheckpoint: state.currentJustifiedCheckpoint,
      finalizedCheckpoint: state.finalizedCheckpoint,
      computeUnrealizedCheckpoints: () => ({
        justifiedCheckpoint: state.currentJustifiedCheckpoint,
        finalizedCheckpoint: state.finalizedCheckpoint,
      }),
      getBlockRootAtSlot: () => anchorRoot,
      validatorCount: state.validators.length,
    } as unknown as IBeaconStateView;
    forkChoice.onBlock(child, childState, 0, 0, childSlot, ExecutionStatus.Syncing, DataAvailabilityStatus.Available);

    expect(forkChoice.getBlockHexDefaultStatus(toRootHex(anchorRoot))).toMatchObject({
      payloadStatus: PayloadStatus.FULL,
      executionPayloadBlockHash: toRootHex(fuluPayload),
      executionPayloadGasLimit: fuluGasLimit,
    });
  });

  it("starts a pre-Gloas genesis anchor's payload as valid", () => {
    const {forkChoice, anchorRoot} = initialize(0, forkSlot);

    expect(forkChoice.getBlockHexDefaultStatus(toRootHex(anchorRoot))).toMatchObject({
      payloadStatus: PayloadStatus.FULL,
      executionStatus: ExecutionStatus.Valid,
    });
  });

  it("starts a Gloas genesis anchor with a head that is not optimistic", () => {
    const genesisConfig = getConfig(ForkName.gloas, 0);
    const state = generateState({slot: 0}, genesisConfig) as BeaconStateGloas;
    state.latestBlockHash = new Uint8Array(32).fill(0x10);
    const cachedState = createCachedBeaconStateTest(state, genesisConfig);
    const anchorRoot = computeAnchorCheckpoint(genesisConfig, cachedState).checkpoint.root;
    configureNativeChain(genesisConfig);
    const forkChoice = initializeForkChoice(
      genesisConfig,
      new ChainEventEmitter(),
      0,
      new BeaconStateView(cachedState),
      true,
      {nativeForkChoice: true},
      () => getEffectiveBalanceIncrementsZeroed(0),
      () => null,
      null
    );

    expect(forkChoice.getHead()).toMatchObject({
      blockRoot: toRootHex(anchorRoot),
      payloadStatus: PayloadStatus.EMPTY,
      executionStatus: ExecutionStatus.Valid,
    });
  });
});
