import {describe, expect, it} from "vitest";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {verifyBlocksStateTransitionOnly} from "../../../../src/chain/blocks/verifyBlocksStateTransitionOnly.js";
import {BlockError, BlockErrorCode} from "../../../../src/chain/errors/index.js";
import {SerializedCache} from "../../../../src/util/serializedCache.js";
import {MockBlockInput} from "../../../utils/blockInput.js";

describe("chain / blocks / verifyBlocksStateTransitionOnly", () => {
  const blockRootHex = "0x1234";

  function runWithStateTransitionError(error: Error): Promise<unknown> {
    const preState = {
      stateTransition: () => {
        throw error;
      },
    } as unknown as IBeaconStateView;
    const blockInput = new MockBlockInput({forkName: ForkName.deneb, slot: 1, blockRootHex});
    blockInput.block = ssz.deneb.SignedBeaconBlock.defaultValue();

    return verifyBlocksStateTransitionOnly(
      preState,
      [blockInput],
      [DataAvailabilityStatus.Available],
      new SerializedCache(),
      testLogger(),
      null,
      null,
      new AbortController().signal,
      {}
    ).then(
      () => null,
      (e) => e
    );
  }

  // A block with an invalid deposit/attestation/operation makes preState.stateTransition() throw a
  // plain Error. It must surface as a specific, peer-attributable PER_BLOCK_PROCESSING_ERROR (carrying
  // the block root) rather than a generic BEACON_CHAIN_ERROR — otherwise range sync never blames the
  // peer that served the invalid block.
  it("wraps a state-transition failure as PER_BLOCK_PROCESSING_ERROR with the block root", async () => {
    const err = await runWithStateTransitionError(new Error("invalid attestation"));

    expect(err).toBeInstanceOf(BlockError);
    const {type} = err as BlockError;
    expect(type.code).toBe(BlockErrorCode.PER_BLOCK_PROCESSING_ERROR);
    if (type.code === BlockErrorCode.PER_BLOCK_PROCESSING_ERROR) {
      expect(type.blockRoot).toBe(blockRootHex);
      expect(type.error.message).toBe("invalid attestation");
    }
  });

  it.each(["PoolExhausted", "OutOfMemory"])("does not blame the block for a native %s error", async (code) => {
    const error = Object.assign(new Error(`${code} operation=processSlots`), {code});
    expect(await runWithStateTransitionError(error)).toBe(error);
  });
});
