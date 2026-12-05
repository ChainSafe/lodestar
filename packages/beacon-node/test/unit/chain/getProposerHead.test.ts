import {describe, expect, it, vi} from "vitest";
import {UpdateHeadOpt} from "@lodestar/fork-choice";
import {fromHex} from "@lodestar/utils";
import {BeaconChain} from "../../../src/chain/chain.js";
import {generateProtoBlock} from "../../utils/typeGenerator.js";

describe("BeaconChain.getProposerHead", () => {
  it("notifies the light client once when proposer selection changes the canonical head", () => {
    const previousHead = generateProtoBlock({slot: 1, blockRoot: `0x${"01".repeat(32)}`});
    const canonicalHead = generateProtoBlock({slot: 2, blockRoot: `0x${"02".repeat(32)}`});
    const proposerHead = generateProtoBlock({slot: 1, blockRoot: `0x${"03".repeat(32)}`});
    const finalizedCheckpoint = {epoch: 0, root: new Uint8Array(32)};
    let cachedHead = previousHead;
    const updateAndGetHead = vi.fn(() => {
      cachedHead = canonicalHead;
      return {head: proposerHead};
    });
    const updateHead = vi.fn(async () => {});
    const emit = vi.fn();
    const chain = Object.assign(Object.create(BeaconChain.prototype) as BeaconChain, {
      clock: {msFromSlot: () => 0},
      emitter: {emit},
      forkChoice: {
        getHead: () => cachedHead,
        updateAndGetHead,
        getFinalizedCheckpoint: () => finalizedCheckpoint,
      },
      lightClientServer: {updateHead},
    });

    expect(chain.getProposerHead(3)).toBe(proposerHead);
    expect(updateAndGetHead).toHaveBeenCalledWith({mode: UpdateHeadOpt.GetProposerHead, msFromSlot: 0, slot: 3});
    expect(updateHead).toHaveBeenCalledExactlyOnceWith(fromHex(canonicalHead.blockRoot), finalizedCheckpoint);

    expect(chain.getProposerHead(3)).toBe(proposerHead);
    expect(updateHead).toHaveBeenCalledTimes(1);
    expect(emit).not.toHaveBeenCalled();
  });
});
