import {describe, expect, it, vi} from "vitest";
import {ProtoBlock} from "@lodestar/fork-choice";
import {IBeaconStateView} from "@lodestar/state-transition";
import {BeaconChain} from "../../../src/chain/chain.js";

describe("BeaconChain head state across the Izar fork", () => {
  const izarForkEpoch = 5;
  const head = {blockRoot: "0xaa", stateRoot: "0xbb", slot: izarForkEpoch * 32 - 1} as ProtoBlock;
  const headState = {} as IBeaconStateView;

  function getHeadState(currentEpoch: number): {getClosestHeadState: ReturnType<typeof vi.fn>} {
    const regen = {getClosestHeadState: vi.fn(() => headState)};
    const chain = {
      forkChoice: {getHead: () => head},
      clock: {currentEpoch},
      config: {IZAR_FORK_EPOCH: izarForkEpoch},
      regen,
    } as unknown as BeaconChain;
    expect(BeaconChain.prototype.getHeadState.call(chain)).toBe(headState);
    return regen;
  }

  it("is the latest state before the fork until the clock reaches it", () => {
    // prepareNextSlot dials the head into the upgrade epoch in the last slot before it
    expect(getHeadState(izarForkEpoch - 1).getClosestHeadState).toHaveBeenCalledWith(head, izarForkEpoch - 1);
  });

  it("is the latest state of the head from the fork on", () => {
    expect(getHeadState(izarForkEpoch).getClosestHeadState).toHaveBeenCalledWith(head, Infinity);
  });
});
