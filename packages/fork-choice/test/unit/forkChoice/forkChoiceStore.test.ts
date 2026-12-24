import {describe, expect, it, vi} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {Slot} from "@lodestar/types";
import {ForkChoiceStore} from "../../../src/forkChoice/store.js";

describe("ForkChoiceStore", () => {
  const genesisSlot = 0 as Slot;
  const root = "0x0000000000000000000000000000000000000000000000000000000000000000";
  const nextRoot = "0x1111111111111111111111111111111111111111111111111111111111111111";
  const checkpoint = {epoch: 0, root: fromHexString(root)};
  const justifiedBalances = {balances: new Uint16Array([32])};
  const justifiedBalancesGetter = () => justifiedBalances;
  const stateGetter = () => null;

  it("keeps the core of the anchor state with its balances", () => {
    const core = new Uint32Array([0]);
    const store = new ForkChoiceStore(
      genesisSlot,
      checkpoint,
      checkpoint,
      null,
      {...justifiedBalances, core},
      justifiedBalancesGetter,
      stateGetter
    );

    expect(store.justified.core).toBe(core);
    expect(store.unrealizedJustified.core).toBe(core);
  });

  describe("notifyFastConfirmation", () => {
    it("invokes onFastConfirmation when callback is provided", () => {
      const onFastConfirmation = vi.fn();
      const store = new ForkChoiceStore(
        genesisSlot,
        checkpoint,
        checkpoint,
        null,
        justifiedBalances,
        justifiedBalancesGetter,
        stateGetter,
        {
          onJustified: () => {},
          onFinalized: () => {},
          onFastConfirmation,
        }
      );

      store.notifyFastConfirmation({block: root, slot: 42 as Slot, currentSlot: 43 as Slot});

      expect(onFastConfirmation).toHaveBeenCalledTimes(1);
      expect(onFastConfirmation).toHaveBeenCalledWith({block: root, slot: 42, currentSlot: 43});
    });

    it("is a no-op when onFastConfirmation is not provided", () => {
      const store = new ForkChoiceStore(
        genesisSlot,
        checkpoint,
        checkpoint,
        null,
        justifiedBalances,
        justifiedBalancesGetter,
        stateGetter,
        {
          onJustified: () => {},
          onFinalized: () => {},
        }
      );

      expect(() => store.notifyFastConfirmation({block: root, slot: 1 as Slot, currentSlot: 2 as Slot})).not.toThrow();
    });

    it("is a no-op when events object is not provided", () => {
      const store = new ForkChoiceStore(
        genesisSlot,
        checkpoint,
        checkpoint,
        null,
        justifiedBalances,
        justifiedBalancesGetter,
        stateGetter
      );

      expect(() => store.notifyFastConfirmation({block: root, slot: 1 as Slot, currentSlot: 2 as Slot})).not.toThrow();
    });
  });

  describe("finalizedCheckpoint setter", () => {
    it("invokes onFinalized when finalized checkpoint is assigned", () => {
      const onFinalized = vi.fn();
      const finalizedCheckpoint = {epoch: 1, root: fromHexString(nextRoot), rootHex: nextRoot};
      const store = new ForkChoiceStore(
        genesisSlot,
        checkpoint,
        checkpoint,
        null,
        justifiedBalances,
        justifiedBalancesGetter,
        stateGetter,
        {
          onJustified: () => {},
          onFinalized,
        }
      );

      store.finalizedCheckpoint = finalizedCheckpoint;

      expect(onFinalized).toHaveBeenCalledTimes(1);
      expect(onFinalized).toHaveBeenCalledWith(finalizedCheckpoint);
    });

    it("is a no-op when events object is not provided", () => {
      const store = new ForkChoiceStore(
        genesisSlot,
        checkpoint,
        checkpoint,
        null,
        justifiedBalances,
        justifiedBalancesGetter,
        stateGetter
      );

      expect(() => {
        store.finalizedCheckpoint = {epoch: 1, root: fromHexString(nextRoot), rootHex: nextRoot};
      }).not.toThrow();
    });
  });

  describe("notifyPtcQuorum", () => {
    const event = {blockRoot: root, slot: 42 as Slot, verdict: true, payloadPresent: true, blobDataAvailable: true};

    it("invokes onPtcQuorum when callback is provided", () => {
      const onPtcQuorum = vi.fn();
      const store = new ForkChoiceStore(
        genesisSlot,
        checkpoint,
        checkpoint,
        null,
        justifiedBalances,
        justifiedBalancesGetter,
        stateGetter,
        {
          onJustified: () => {},
          onFinalized: () => {},
          onPtcQuorum,
        }
      );

      store.notifyPtcQuorum(event);

      expect(onPtcQuorum).toHaveBeenCalledTimes(1);
      expect(onPtcQuorum).toHaveBeenCalledWith(event);
    });

    it("is a no-op when onPtcQuorum is not provided", () => {
      const store = new ForkChoiceStore(
        genesisSlot,
        checkpoint,
        checkpoint,
        null,
        justifiedBalances,
        justifiedBalancesGetter,
        stateGetter,
        {
          onJustified: () => {},
          onFinalized: () => {},
        }
      );

      expect(() => store.notifyPtcQuorum(event)).not.toThrow();
    });
  });
});
