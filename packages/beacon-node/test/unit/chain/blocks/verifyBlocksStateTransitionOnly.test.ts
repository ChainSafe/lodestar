import {describe, expect, it, vi} from "vitest";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName} from "@lodestar/params";
import {BeaconStateView, DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {verifyBlocksStateTransitionOnly} from "../../../../src/chain/blocks/verifyBlocksStateTransitionOnly.js";
import {BlockError, BlockErrorCode} from "../../../../src/chain/errors/index.js";
import {SerializedCache} from "../../../../src/util/serializedCache.js";
import {MockBlockInput} from "../../../utils/blockInput.js";
import {generateCachedState} from "../../../utils/state.js";

describe("chain / blocks / verifyBlocksStateTransitionOnly", () => {
  it("refuses two attester proofs slashing 513 distinct validators before state transition", async () => {
    const state = new BeaconStateView(generateCachedState());
    vi.spyOn(state, "validatorCount", "get").mockReturnValue(513);
    vi.spyOn(state, "getValidator").mockReturnValue(state.getValidator(0));
    const transition = vi.spyOn(state, "stateTransition");
    const blockInput = new MockBlockInput({forkName: ForkName.deneb, slot: 1});
    const block = ssz.deneb.SignedBeaconBlock.defaultValue();
    block.message.slot = 1;
    const slashing = ssz.phase0.AttesterSlashing.defaultValue();
    slashing.attestation1.attestingIndices = Array.from({length: 512}, (_, i) => i + 1);
    slashing.attestation2.attestingIndices = slashing.attestation1.attestingIndices;
    const second = ssz.phase0.AttesterSlashing.defaultValue();
    second.attestation1.attestingIndices = [0];
    second.attestation2.attestingIndices = [0];
    block.message.body.attesterSlashings = [slashing, second];
    blockInput.block = block;

    await expect(
      verifyBlocksStateTransitionOnly(
        state,
        [blockInput],
        [DataAvailabilityStatus.Available],
        new SerializedCache(),
        testLogger(),
        null,
        null,
        new AbortController().signal,
        {validSignatures: true},
        true
      )
    ).rejects.toMatchObject({type: {code: BlockErrorCode.SLASHING_LIMIT_EXCEEDED}});
    expect(transition).not.toHaveBeenCalled();
  });

  // A block with an invalid deposit/attestation/operation makes preState.stateTransition() throw a
  // plain Error. It must surface as a specific, peer-attributable PER_BLOCK_PROCESSING_ERROR (carrying
  // the block root) rather than a generic BEACON_CHAIN_ERROR — otherwise range sync never blames the
  // peer that served the invalid block.
  it("wraps a state-transition failure as PER_BLOCK_PROCESSING_ERROR with the block root", async () => {
    const blockRootHex = "0x1234";
    const preState = {
      stateTransition: () => {
        throw new Error("invalid attestation");
      },
    } as unknown as IBeaconStateView;
    const serializedCache = new SerializedCache();

    const blockInput = new MockBlockInput({forkName: ForkName.deneb, slot: 1, blockRootHex});
    blockInput.block = ssz.deneb.SignedBeaconBlock.defaultValue();

    const err = await verifyBlocksStateTransitionOnly(
      preState,
      [blockInput],
      [DataAvailabilityStatus.Available],
      serializedCache,
      testLogger(),
      null,
      null,
      new AbortController().signal,
      {}
    ).then(
      () => null,
      (e) => e
    );

    expect(err).toBeInstanceOf(BlockError);
    const {type} = err as BlockError;
    expect(type.code).toBe(BlockErrorCode.PER_BLOCK_PROCESSING_ERROR);
    if (type.code === BlockErrorCode.PER_BLOCK_PROCESSING_ERROR) {
      expect(type.blockRoot).toBe(blockRootHex);
      expect(type.error.message).toBe("invalid attestation");
    }
  });
});
