import {describe, expect, it} from "vitest";
import {createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateView, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Slot} from "@lodestar/types";
import {BeaconProposerCache} from "../../../src/chain/beaconProposerCache.js";
import {BeaconChain} from "../../../src/chain/chain.js";
import {ChainEvent, ChainEventEmitter} from "../../../src/chain/emitter.js";
import {ProposerTracker} from "../../../src/chain/proposerTracker.js";
import {getMockedLogger} from "../../mocks/loggerMock.js";

describe("chain / refreshLocalProposals across the Izar fork", () => {
  const izarForkEpoch = 4;
  const config = createChainForkConfig({
    ...defaultChainConfig,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
    GLOAS_FORK_EPOCH: 0,
    HEZE_FORK_EPOCH: 0,
    IZAR_FORK_EPOCH: izarForkEpoch,
  });
  const localIndex = 7;
  const otherIndex = 1;

  function proposersWithLocalAt(offset: number | null): number[] {
    return Array.from({length: SLOTS_PER_EPOCH}, (_, i) => (i === offset ? localIndex : otherIndex));
  }

  async function refreshFromHead(
    headSlot: Slot,
    currentOffset: number | null,
    nextOffset: number | null
  ): Promise<{tracker: ProposerTracker; emitted: Slot[]}> {
    const epoch = Math.floor(headSlot / SLOTS_PER_EPOCH);
    const headState = {
      slot: headSlot,
      epoch,
      currentProposers: proposersWithLocalAt(currentOffset),
      nextProposers: proposersWithLocalAt(nextOffset),
      getBlockRootAtSlot: () => new Uint8Array(32),
    } as unknown as IBeaconStateView;
    const tracker = new ProposerTracker();
    const emitter = new ChainEventEmitter();
    const emitted: Slot[] = [];
    emitter.on(ChainEvent.localProposalSlots, (slots) => emitted.push(...slots));
    const chain: BeaconChain = Object.assign(Object.create(BeaconChain.prototype), {
      config,
      clock: {currentSlot: headSlot},
      logger: getMockedLogger(),
      emitter,
      proposerTracker: tracker,
      beaconProposerCache: new BeaconProposerCache({suggestedFeeRecipient: "0x"}),
      custodyConfig: {targetCustodyGroupCount: config.NUMBER_OF_CUSTODY_GROUPS},
      forkChoice: {getFinalizedCheckpoint: () => ({epoch: 0, root: new Uint8Array(32), rootHex: "0x"})},
      getHeadState: () => headState,
    });

    await chain.updateAttachedValidators(epoch, [localIndex]);
    return {tracker, emitted};
  }

  it("does not track a proposal of the upgrade epoch from a head state before it", async () => {
    // The Heze proposer lookahead names the local validator, the upgrade redraws the proposers of its epoch
    const headSlot = computeStartSlotAtEpoch(izarForkEpoch - 1) + 1;
    const {tracker, emitted} = await refreshFromHead(headSlot, null, 2);

    expect(emitted).toEqual([]);
    for (let slot = computeStartSlotAtEpoch(izarForkEpoch - 1); slot < computeStartSlotAtEpoch(izarForkEpoch); slot++) {
      expect(tracker.shouldCollect(slot), `slot ${slot}`).toBe(false);
    }
  });

  it("still tracks a proposal of the epoch before the upgrade", async () => {
    const headSlot = computeStartSlotAtEpoch(izarForkEpoch - 1) + 1;
    const proposalSlot = computeStartSlotAtEpoch(izarForkEpoch - 1) + 5;
    const {tracker, emitted} = await refreshFromHead(headSlot, 5, 2);

    expect(emitted).toEqual([proposalSlot]);
    expect(tracker.shouldCollect(computeStartSlotAtEpoch(izarForkEpoch - 2))).toBe(true);
    expect(tracker.shouldCollect(proposalSlot - 1)).toBe(true);
    expect(tracker.shouldCollect(proposalSlot)).toBe(false);
  });

  it("does not track proposals of an Izar head state", async () => {
    const headSlot = computeStartSlotAtEpoch(izarForkEpoch);
    const {tracker, emitted} = await refreshFromHead(headSlot, 3, 3);

    expect(emitted).toEqual([]);
    expect(tracker.shouldCollect(computeStartSlotAtEpoch(izarForkEpoch - 1))).toBe(false);
  });
});
