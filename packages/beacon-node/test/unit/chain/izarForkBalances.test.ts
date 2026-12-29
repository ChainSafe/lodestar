import {describe, expect, it, vi} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateView, computeEpochAtSlot, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Epoch, RootHex, Slot} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {BeaconChain} from "../../../src/chain/chain.js";
import {getMockedLogger} from "../../mocks/loggerMock.js";

describe("chain / prepareIzarForkBalances", () => {
  const forkEpoch = 10;
  const forkSlot = computeStartSlotAtEpoch(forkEpoch);

  function checkpoint(epoch: Epoch, rootByte = epoch) {
    const root = new Uint8Array(32).fill(rootByte);
    return {epoch, root, rootHex: toRootHex(root)};
  }

  /** A state whose balances tell the slot it was advanced to */
  function stateAt(slot: Slot): IBeaconStateView {
    const epoch = computeEpochAtSlot(slot);
    return {
      slot,
      epoch,
      forkName: epoch < forkEpoch ? ForkName.heze : ForkName.izar,
      processSlots: stateAt,
      getEffectiveBalanceIncrementsZeroInactive: () => Uint16Array.of(slot),
      getAttestingSet: () => ({core: Uint32Array.of(0)}),
    } as unknown as IBeaconStateView;
  }
  const forkBalances = {balances: Uint16Array.of(forkSlot), core: Uint32Array.of(0)};

  type SetupOpts = {currentSlot: Slot; headSlot?: Slot; izarForkEpoch?: Epoch};
  function setup({currentSlot, headSlot = currentSlot, izarForkEpoch = forkEpoch}: SetupOpts) {
    const clock = {currentSlot};
    const forkChoice = {
      getHead: () => ({slot: headSlot}),
      getUnrealizedJustifiedCheckpoint: vi.fn(() => checkpoint(forkEpoch - 1)),
      getJustifiedCheckpoint: vi.fn(() => checkpoint(forkEpoch - 2)),
      getBlockHexDefaultStatus: (blockRoot: RootHex) => ({blockRoot}),
      setIzarForkBalances: vi.fn(),
    };
    const regen = {getBlockSlotState: vi.fn(async (_block: {blockRoot: RootHex}, slot: Slot) => stateAt(slot))};
    const logger = getMockedLogger();
    const recomputeForkChoiceHead = vi.fn();
    const chain: BeaconChain = Object.assign(Object.create(BeaconChain.prototype), {
      config: createChainForkConfig({IZAR_FORK_EPOCH: izarForkEpoch}),
      clock,
      forkChoice,
      regen,
      logger,
      recomputeForkChoiceHead,
      izarForkBalancesRoot: null,
    });
    return {chain, clock, forkChoice, regen, logger, recomputeForkChoiceHead};
  }

  it("advances the unrealized justified block to the fork ahead of it, once", async () => {
    const {chain, forkChoice, regen, recomputeForkChoiceHead} = setup({currentSlot: forkSlot - SLOTS_PER_EPOCH / 4});
    await chain.prepareIzarForkBalances();
    await chain.prepareIzarForkBalances();

    const {rootHex} = checkpoint(forkEpoch - 1);
    expect(regen.getBlockSlotState).toHaveBeenCalledOnce();
    expect(regen.getBlockSlotState.mock.calls[0].slice(0, 2)).toEqual([
      {blockRoot: rootHex},
      forkSlot - SLOTS_PER_EPOCH,
    ]);
    expect(forkChoice.setIzarForkBalances).toHaveBeenCalledExactlyOnceWith(rootHex, forkBalances);
    expect(recomputeForkChoiceHead).not.toHaveBeenCalled();
  });

  it("advances the justified block over several epochs during the fork and recomputes the head", async () => {
    const {chain, forkChoice, recomputeForkChoiceHead} = setup({currentSlot: forkSlot + 2 * SLOTS_PER_EPOCH});
    recomputeForkChoiceHead.mockImplementation(() =>
      expect(forkChoice.setIzarForkBalances).toHaveBeenCalledExactlyOnceWith(
        checkpoint(forkEpoch - 2).rootHex,
        forkBalances
      )
    );
    await chain.prepareIzarForkBalances();
    expect(recomputeForkChoiceHead).toHaveBeenCalledOnce();
  });

  it("follows a checkpoint justified while the previous one is advanced", async () => {
    const {chain, forkChoice} = setup({currentSlot: forkSlot - 1});
    forkChoice.getUnrealizedJustifiedCheckpoint.mockReturnValueOnce(checkpoint(forkEpoch - 5));
    await Promise.all([chain.prepareIzarForkBalances(), chain.prepareIzarForkBalances()]);
    const {rootHex} = checkpoint(forkEpoch - 1);
    expect(forkChoice.setIzarForkBalances).toHaveBeenCalledExactlyOnceWith(rootHex, forkBalances);
  });

  it("follows a checkpoint a late block justifies during the fork", async () => {
    const {chain, forkChoice} = setup({currentSlot: forkSlot});
    await chain.prepareIzarForkBalances();
    const late = checkpoint(forkEpoch - 1);
    forkChoice.getJustifiedCheckpoint.mockReturnValue(late);
    chain["onForkChoiceJustified"](late);
    await vi.waitFor(() => expect(forkChoice.setIzarForkBalances).toHaveBeenLastCalledWith(late.rootHex, forkBalances));
  });

  it("retries after a failure", async () => {
    const {chain, forkChoice, regen, logger} = setup({currentSlot: forkSlot});
    regen.getBlockSlotState.mockRejectedValueOnce(Error("No state"));
    await chain.prepareIzarForkBalances();
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(forkChoice.setIzarForkBalances).not.toHaveBeenCalled();
    await chain.prepareIzarForkBalances();
    expect(forkChoice.setIzarForkBalances).toHaveBeenCalledOnce();
  });

  it.each([
    {name: "long before the fork", currentSlot: forkSlot - SLOTS_PER_EPOCH / 4 - 1},
    {name: "while syncing", currentSlot: forkSlot + 1, headSlot: forkSlot - SLOTS_PER_EPOCH},
    {name: "without the fork", currentSlot: forkSlot, izarForkEpoch: Infinity},
    {name: "with the fork at genesis", currentSlot: forkSlot, izarForkEpoch: 0},
    {name: "once an epoch of the fork is justified", currentSlot: forkSlot, izarForkEpoch: forkEpoch - 2},
  ])("does nothing $name", async ({name: _, ...params}) => {
    const {chain, forkChoice, regen} = setup(params);
    await chain.prepareIzarForkBalances();
    expect(regen.getBlockSlotState).not.toHaveBeenCalled();
    expect(forkChoice.setIzarForkBalances).not.toHaveBeenCalled();
  });
});
