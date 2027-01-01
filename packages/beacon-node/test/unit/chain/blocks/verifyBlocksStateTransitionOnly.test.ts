import {describe, expect, it, vi} from "vitest";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName} from "@lodestar/params";
import {
  AttestationSignatureStats,
  DataAvailabilityStatus,
  IBeaconStateView,
  StateTransitionOpts,
} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {IBlockInput} from "../../../../src/chain/blocks/blockInput/index.js";
import {verifyBlocksStateTransitionOnly} from "../../../../src/chain/blocks/verifyBlocksStateTransitionOnly.js";
import {BlockError, BlockErrorCode} from "../../../../src/chain/errors/index.js";
import {OrbitVerification} from "../../../../src/chain/pq/telemetry/index.js";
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

  it("collects the attestation signature stats only of an Izar block that orbit telemetry records", async () => {
    const filled: AttestationSignatureStats = {
      inputSignatures: 3,
      freshVerifications: 3,
      started: {wallNs: 1n, monotonicNs: 2n},
      finished: {wallNs: 3n, monotonicNs: 4n},
    };
    // Only the fork of the input selects the stats
    const block = ssz.deneb.SignedBeaconBlock.defaultValue();
    const postState = {hashTreeRoot: () => block.message.stateRoot, getBalance: () => 0} as unknown as IBeaconStateView;
    let passedStats: AttestationSignatureStats | undefined;
    const preState = {
      getBalance: () => 0,
      stateTransition: (_input: unknown, options: StateTransitionOpts) => {
        passedStats = options.attestationSignatureStats;
        if (options.attestationSignatureStats) Object.assign(options.attestationSignatureStats, filled);
        return postState;
      },
    } as unknown as IBeaconStateView;

    for (const [forkName, opts, recorded, expected] of [
      [ForkName.izar, {validSignatures: false}, true, filled],
      [ForkName.izar, {validSignatures: false}, false, null],
      [ForkName.izar, {validSignatures: true}, true, null],
      [ForkName.heze, {validSignatures: false}, true, null],
      [ForkName.heze, {validSignatures: false, disableBlsBatchVerify: true}, true, null],
    ] as const) {
      const label = `${forkName} ${JSON.stringify(opts)} recorded=${recorded}`;
      const blockInput = new MockBlockInput({forkName, slot: 1});
      blockInput.block = block;
      const close = vi.fn();
      const verifications = recorded
        ? new Map<IBlockInput, OrbitVerification>([
            [blockInput, {close, discard: vi.fn()} as unknown as OrbitVerification],
          ])
        : undefined;
      passedStats = undefined;
      await verifyBlocksStateTransitionOnly(
        preState,
        [blockInput],
        [DataAvailabilityStatus.Available],
        new SerializedCache(),
        testLogger(),
        null,
        null,
        new AbortController().signal,
        opts,
        verifications
      );
      expect(passedStats ?? null, label).toEqual(expected);
      if (recorded) expect(close, label).toHaveBeenCalledWith("valid", expected);
    }
  });

  it.each(["PoolExhausted", "OutOfMemory"])("does not blame the block for a native %s error", async (code) => {
    const error = Object.assign(new Error(`${code} operation=processSlots`), {code});
    expect(await runWithStateTransitionError(error)).toBe(error);
  });
});
