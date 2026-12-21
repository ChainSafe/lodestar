import {describe, expect, it} from "vitest";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName} from "@lodestar/params";
import {
  AttestationSignatureStats,
  DataAvailabilityStatus,
  IBeaconStateView,
  StateTransitionOpts,
} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {verifyBlocksStateTransitionOnly} from "../../../../src/chain/blocks/verifyBlocksStateTransitionOnly.js";
import {BlockError, BlockErrorCode} from "../../../../src/chain/errors/index.js";
import {SerializedCache} from "../../../../src/util/serializedCache.js";
import {MockBlockInput} from "../../../utils/blockInput.js";

describe("chain / blocks / verifyBlocksStateTransitionOnly", () => {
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

  it("returns the attestation signature stats only of an Izar block whose signatures it verifies", async () => {
    const filled: AttestationSignatureStats = {
      inputSignatures: 3,
      freshVerifications: 3,
      started: {wallNs: 1n, monotonicNs: 2n},
      finished: {wallNs: 3n, monotonicNs: 4n},
    };
    // Only the fork of the input selects the stats
    const block = ssz.deneb.SignedBeaconBlock.defaultValue();
    const postState = {hashTreeRoot: () => block.message.stateRoot, getBalance: () => 0} as unknown as IBeaconStateView;
    const preState = {
      getBalance: () => 0,
      stateTransition: (_input: unknown, options: StateTransitionOpts) => {
        if (options.attestationSignatureStats) Object.assign(options.attestationSignatureStats, filled);
        return postState;
      },
    } as unknown as IBeaconStateView;

    for (const [forkName, opts, expected] of [
      [ForkName.izar, {validSignatures: false}, filled],
      [ForkName.izar, {validSignatures: true}, null],
      [ForkName.heze, {validSignatures: false}, null],
      [ForkName.heze, {validSignatures: false, disableBlsBatchVerify: true}, null],
    ] as const) {
      const blockInput = new MockBlockInput({forkName, slot: 1});
      blockInput.block = block;
      const {attestationSignatureStats} = await verifyBlocksStateTransitionOnly(
        preState,
        [blockInput],
        [DataAvailabilityStatus.Available],
        new SerializedCache(),
        testLogger(),
        null,
        null,
        new AbortController().signal,
        opts
      );
      expect(attestationSignatureStats, `${forkName} ${JSON.stringify(opts)}`).toEqual([expected]);
    }
  });
});
