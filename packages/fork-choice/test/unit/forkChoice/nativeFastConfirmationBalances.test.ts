import {Mock, describe, expect, it, vi} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {config} from "@lodestar/config/default";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {RootHex, Slot, phase0, ssz} from "@lodestar/types";
import {Logger, toRootHex} from "@lodestar/utils";
import {ExecutionStatus, NativeForkChoice} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {BALANCE_INCREMENT, VALIDATOR_COUNT, genesisSlot, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe("NativeForkChoice fast confirmation balances", () => {
  const genesisRoot = fromHexString(getBlockRoot(genesisSlot));
  const genesisCheckpoint = {epoch: 0, root: genesisRoot};
  const activeIndices = Uint32Array.from(Array.from({length: VALIDATOR_COUNT}, (_, i) => i));
  const balances = new Uint16Array(VALIDATOR_COUNT).fill(BALANCE_INCREMENT);

  /** Serves block states by state root only: every checkpoint state is evicted */
  const blockState = {
    forkName: ForkName.phase0,
    epoch: Number.MAX_SAFE_INTEGER,
    effectiveBalanceIncrements: balances,
    getEffectiveBalanceIncrementsZeroInactive: () => balances,
    getCurrentShuffling: () => ({activeIndices}),
    getBeaconCommitteeCountPerSlot: () => 1,
    getBeaconCommittee: () => activeIndices,
  } as unknown as IBeaconStateView;

  function importState(justified: phase0.Checkpoint): IBeaconStateView {
    return {
      currentJustifiedCheckpoint: justified,
      finalizedCheckpoint: genesisCheckpoint,
      computeUnrealizedCheckpoints: () => ({justifiedCheckpoint: justified, finalizedCheckpoint: genesisCheckpoint}),
      getBlockRootAtSlot: () => genesisRoot,
      validatorCount: VALIDATOR_COUNT,
    } as unknown as IBeaconStateView;
  }

  function importBlock(forkChoice: NativeForkChoice, slot: Slot, parentRoot: RootHex, justified = genesisCheckpoint) {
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

  function vote(
    forkChoice: NativeForkChoice,
    slot: Slot,
    blockRoot: RootHex,
    target: phase0.Checkpoint,
    attestingIndices = Array.from(activeIndices)
  ): void {
    forkChoice.onAttestation(
      {
        attestingIndices,
        data: {slot, index: 0, beaconBlockRoot: fromHexString(blockRoot), source: genesisCheckpoint, target},
        signature: new Uint8Array(96),
      },
      "",
      true
    );
  }

  function createForkChoice(izarState?: IBeaconStateView): {
    forkChoice: NativeForkChoice;
    checkpointLookups: string[];
    warn: Mock;
  } {
    const fcStore = makeStore();
    fcStore.currentSlot = genesisSlot;
    const checkpointLookups: string[] = [];
    fcStore.stateGetter = (opts) => {
      if (izarState) return izarState;
      if ("stateRoot" in opts) return blockState;
      checkpointLookups.push(`${opts.checkpoint.epoch}:${opts.checkpoint.rootHex}`);
      return null;
    };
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
    return {forkChoice, checkpointLookups, warn};
  }

  it("falls back to the observed checkpoints' balances when their states are evicted", () => {
    const {forkChoice, checkpointLookups, warn} = createForkChoice();
    const genesisKey = `0:${getBlockRoot(genesisSlot)}`;

    // Justification moves past genesis while genesis is still the observed checkpoint this epoch
    const b1 = importBlock(forkChoice, SLOTS_PER_EPOCH, getBlockRoot(genesisSlot));
    const j1 = {epoch: 1, root: fromHexString(b1)};
    const b2 = importBlock(forkChoice, SLOTS_PER_EPOCH + 1, b1, j1);
    vote(forkChoice, SLOTS_PER_EPOCH + 1, b2, j1);
    forkChoice.updateTime(SLOTS_PER_EPOCH + 2);
    expect(forkChoice.getJustifiedCheckpoint().rootHex).toBe(b1);
    expect(checkpointLookups).toContain(genesisKey);
    expect(warn).not.toHaveBeenCalled();

    // The next epoch observes j1, and justification moves past it too
    forkChoice.updateTime(2 * SLOTS_PER_EPOCH);
    const j2 = {epoch: 2, root: fromHexString(b2)};
    const b3 = importBlock(forkChoice, 2 * SLOTS_PER_EPOCH + 1, b2, j2);
    vote(forkChoice, 2 * SLOTS_PER_EPOCH + 1, b3, j2);
    forkChoice.updateTime(2 * SLOTS_PER_EPOCH + 2);
    const fcr = forkChoice.getFastConfirmationStore();
    expect(fcr.currentEpochObservedJustifiedCheckpoint.rootHex).toBe(b1);
    expect(forkChoice.getJustifiedCheckpoint().rootHex).toBe(b2);
    expect(checkpointLookups).toContain(`1:${b1}`);
    expect(warn).not.toHaveBeenCalled();
    expect(fcr.confirmedRoot).not.toBe(getBlockRoot(genesisSlot));
  });

  it("does not count the orbit in izar", () => {
    const core = activeIndices.subarray(0, VALIDATOR_COUNT / 4);
    const orbit = activeIndices.subarray(VALIDATOR_COUNT / 4);
    const {forkChoice, warn} = createForkChoice({
      ...blockState,
      forkName: ForkName.izar,
      getEffectiveBalanceIncrementsZeroInactive: () => balances.map((balance, i) => (i < core.length ? balance : 0)),
      getAttestingSet: () => ({core, orbit}),
      getBeaconCommittee: (slot: Slot) => (slot === 1 ? activeIndices : new Uint32Array(0)),
    } as IBeaconStateView);

    const b1 = importBlock(forkChoice, 1, getBlockRoot(genesisSlot));
    vote(forkChoice, 1, b1, genesisCheckpoint, Array.from(core));
    forkChoice.updateTime(2);
    expect(warn).not.toHaveBeenCalled();
    expect(forkChoice.getFastConfirmationStore().confirmedRoot).toBe(b1);
  });

  it("keeps the current and the last slot's observed checkpoints when justification moves in the last slot", () => {
    const {forkChoice, checkpointLookups, warn} = createForkChoice();
    const epochCheckpoints: phase0.Checkpoint[] = [genesisCheckpoint];
    let justified = genesisCheckpoint;
    let head = getBlockRoot(genesisSlot);
    const addBlock = (slot: Slot): void => {
      head = importBlock(forkChoice, slot, head, justified);
      const epoch = Math.floor(slot / SLOTS_PER_EPOCH);
      if (slot % SLOTS_PER_EPOCH === 0) epochCheckpoints[epoch] = {epoch, root: fromHexString(head)};
      vote(forkChoice, slot, head, epochCheckpoints[epoch]);
    };
    const key = (epoch: number): string => `${epoch}:${toRootHex(epochCheckpoints[epoch].root)}`;
    // The epoch each epoch's second block justifies; epoch 3 justifies nothing new
    const justifiedByEpoch = new Map([
      [1, 1],
      [2, 2],
      [4, 3],
      [5, 4],
    ]);
    for (let epoch = 1; epoch <= 5; epoch++) {
      addBlock(epoch * SLOTS_PER_EPOCH);
      const justifiedEpoch = justifiedByEpoch.get(epoch);
      if (justifiedEpoch !== undefined) justified = epochCheckpoints[justifiedEpoch];
      addBlock(epoch * SLOTS_PER_EPOCH + 1);
    }

    // The last slot of epoch 5 records 4 as the greatest unrealized checkpoint, then a block in
    // that slot justifies 5: the observed 3, the recorded 4 and the unrealized 5 all differ
    const lastSlot = 6 * SLOTS_PER_EPOCH - 1;
    forkChoice.updateTime(lastSlot);
    const fcr = forkChoice.getFastConfirmationStore();
    expect(checkpointKey(fcr.previousEpochObservedJustifiedCheckpoint)).toBe(key(2));
    expect(checkpointKey(fcr.currentEpochObservedJustifiedCheckpoint)).toBe(key(3));
    expect(checkpointKey(fcr.previousEpochGreatestUnrealizedCheckpoint)).toBe(key(4));
    justified = epochCheckpoints[5];
    addBlock(lastSlot);
    expect(checkpointKey(forkChoice.getUnrealizedJustifiedCheckpoint())).toBe(key(5));

    // The next epoch start reads 3 as the previous source and 4 as the current one
    checkpointLookups.length = 0;
    forkChoice.updateTime(6 * SLOTS_PER_EPOCH);
    expect(checkpointLookups).toContain(key(3));
    expect(checkpointLookups).toContain(key(4));
    expect(warn).not.toHaveBeenCalled();
  });
});

function checkpointKey(checkpoint: {epoch: number; rootHex: RootHex}): string {
  return `${checkpoint.epoch}:${checkpoint.rootHex}`;
}
