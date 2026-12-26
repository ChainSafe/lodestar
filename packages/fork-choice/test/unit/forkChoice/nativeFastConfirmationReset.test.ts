import {describe, expect, it, vi} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {config} from "@lodestar/config/default";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {RootHex, Slot, phase0, ssz} from "@lodestar/types";
import {Logger, toRootHex} from "@lodestar/utils";
import {ExecutionStatus, NativeForkChoice} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {BALANCE_INCREMENT, VALIDATOR_COUNT, genesisSlot, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe("NativeForkChoice fast confirmation reset", () => {
  const genesisRoot = getBlockRoot(genesisSlot);
  const genesisCheckpoint = {epoch: 0, root: fromHexString(genesisRoot)};
  const activeIndices = Uint32Array.from(Array.from({length: VALIDATOR_COUNT}, (_, i) => i));
  const balances = new Uint16Array(VALIDATOR_COUNT).fill(BALANCE_INCREMENT);
  const blockState = {
    epoch: Number.MAX_SAFE_INTEGER,
    effectiveBalanceIncrements: balances,
    getEffectiveBalanceIncrementsZeroInactive: () => balances,
    getCurrentShuffling: () => ({activeIndices}),
    getBeaconCommitteeCountPerSlot: () => 1,
    getShufflingDecisionRoot: () => "0x00",
    getBeaconCommittee: () => activeIndices,
  } as unknown as IBeaconStateView;

  function importState(justified: phase0.Checkpoint): IBeaconStateView {
    return {
      currentJustifiedCheckpoint: justified,
      finalizedCheckpoint: genesisCheckpoint,
      computeUnrealizedCheckpoints: () => ({justifiedCheckpoint: justified, finalizedCheckpoint: genesisCheckpoint}),
      getBlockRootAtSlot: () => genesisCheckpoint.root,
      validatorCount: VALIDATOR_COUNT,
    } as unknown as IBeaconStateView;
  }

  function importBlock(forkChoice: NativeForkChoice, slot: Slot, parentRoot: RootHex, justified: phase0.Checkpoint) {
    const block = ssz.phase0.BeaconBlock.defaultValue();
    block.slot = slot;
    block.parentRoot = fromHexString(parentRoot);
    forkChoice.updateTime(slot);
    return forkChoice.onBlock(
      block,
      importState(justified),
      0,
      0,
      slot,
      ExecutionStatus.PreMerge,
      DataAvailabilityStatus.PreData
    ).blockRoot;
  }

  function vote(forkChoice: NativeForkChoice, slot: Slot, blockRoot: RootHex, target: phase0.Checkpoint): void {
    forkChoice.onAttestation(
      {
        attestingIndices: Array.from(activeIndices),
        data: {slot, index: 0, beaconBlockRoot: fromHexString(blockRoot), source: genesisCheckpoint, target},
        signature: new Uint8Array(96),
      },
      "",
      true
    );
  }

  /** Confirms a block in epoch 2 while finalized stays at genesis, so a restart from finalized stays there */
  function confirmPastFinalized(): {forkChoice: NativeForkChoice; warn: ReturnType<typeof vi.fn>} {
    const fcStore = makeStore();
    fcStore.currentSlot = genesisSlot;
    fcStore.stateGetter = () => blockState;
    const warn = vi.fn();
    const logger = {warn, info: vi.fn(), verbose: vi.fn(), debug: vi.fn()} as unknown as Logger;
    const forkChoice = new NativeForkChoice(
      config,
      fcStore,
      {
        block: toProtoBlock(genesisSlot, toRootHex(new Uint8Array(32)), false, {
          executionPayloadBlockHash: null,
          executionStatus: ExecutionStatus.PreMerge,
          dataAvailabilityStatus: DataAvailabilityStatus.PreData,
        }),
        stateSlot: genesisSlot,
        genesisTime: 0,
        genesisValidatorsRoot: new Uint8Array(32),
        justifiedCheckpoint: genesisCheckpoint,
        finalizedCheckpoint: genesisCheckpoint,
        payloadBlockHash: null,
        bidParentBlockHash: null,
      },
      null,
      {fastConfirmation: true},
      logger
    );

    const b1 = importBlock(forkChoice, SLOTS_PER_EPOCH, genesisRoot, genesisCheckpoint);
    const j1 = {epoch: 1, root: fromHexString(b1)};
    const b2 = importBlock(forkChoice, SLOTS_PER_EPOCH + 1, b1, j1);
    vote(forkChoice, SLOTS_PER_EPOCH + 1, b2, j1);
    forkChoice.updateTime(2 * SLOTS_PER_EPOCH);
    const j2 = {epoch: 2, root: fromHexString(b2)};
    const b3 = importBlock(forkChoice, 2 * SLOTS_PER_EPOCH + 1, b2, j2);
    vote(forkChoice, 2 * SLOTS_PER_EPOCH + 1, b3, j2);
    forkChoice.updateTime(2 * SLOTS_PER_EPOCH + 2);

    expect(forkChoice.getFinalizedCheckpoint().rootHex).toBe(genesisRoot);
    expect(forkChoice.getConfirmedRoot()).not.toBe(genesisRoot);
    return {forkChoice, warn};
  }

  it("restarts from the finalized root after a pause", () => {
    const {forkChoice} = confirmPastFinalized();
    forkChoice.pauseFastConfirmation();
    forkChoice.updateTime(2 * SLOTS_PER_EPOCH + 3);
    expect(forkChoice.getConfirmedRoot()).toBe(genesisRoot);

    forkChoice.resumeFastConfirmation();
    forkChoice.updateTime(2 * SLOTS_PER_EPOCH + 4);
    expect(forkChoice.getConfirmedRoot()).toBe(genesisRoot);
  });

  it("restarts from the finalized root after the head update before the rule throws", () => {
    const {forkChoice, warn} = confirmPastFinalized();
    vi.spyOn(forkChoice, "updateHead").mockImplementationOnce(() => {
      throw Error("head");
    });
    forkChoice.updateTime(2 * SLOTS_PER_EPOCH + 3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(forkChoice.getConfirmedRoot()).toBe(genesisRoot);

    forkChoice.updateTime(2 * SLOTS_PER_EPOCH + 4);
    expect(forkChoice.getConfirmedRoot()).toBe(genesisRoot);
  });
});
