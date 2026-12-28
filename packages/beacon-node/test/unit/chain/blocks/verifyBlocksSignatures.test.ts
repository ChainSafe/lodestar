import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {BitArray} from "@chainsafe/ssz";
import {BeaconConfig, createBeaconConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {EpochShuffling, G2_POINT_AT_INFINITY, IBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {verifyBlocksSignatures} from "../../../../src/chain/blocks/verifyBlocksSignatures.js";
import {IBlsVerifier} from "../../../../src/chain/bls/index.js";
import {BlockErrorCode} from "../../../../src/chain/errors/index.js";
import {ShufflingCache} from "../../../../src/chain/shufflingCache.js";
import {getMockedLogger} from "../../../mocks/loggerMock.js";

vi.mock("@lodestar/state-transition", async (importActual) => ({
  ...(await importActual<typeof import("@lodestar/state-transition")>()),
  getBlockSignatureSets: () => [],
}));

function getChain(
  config: BeaconConfig,
  verifySignatureSets: IBlsVerifier["verifySignatureSets"] = () => Promise.resolve(true)
): Parameters<typeof verifyBlocksSignatures>[0] {
  return {
    config,
    bls: {verifySignatureSets} as Partial<IBlsVerifier> as IBlsVerifier,
    logger: getMockedLogger(),
    metrics: null,
    shufflingCache: {getSync: () => null} as Partial<ShufflingCache> as ShufflingCache,
  };
}

const unhandled = vi.fn();
beforeEach(() => {
  process.on("unhandledRejection", unhandled);
});
afterEach(() => {
  process.off("unhandledRejection", unhandled);
  unhandled.mockReset();
});

it("handles a verification that rejects while later blocks are still being submitted", async () => {
  const failure = new Error("verifier closed");
  let calls = 0;
  // Not a vi.fn: mocks observe the promises they return, which would mark the rejection as handled
  const verifySignatureSets: IBlsVerifier["verifySignatureSets"] = () => {
    calls++;
    return Promise.reject(failure);
  };
  // More than 8 blocks, so the submission loop yields to the event loop before attaching handlers
  const blocks = Array.from({length: 9}, () => ssz.phase0.SignedBeaconBlock.defaultValue());
  await expect(
    verifyBlocksSignatures(
      getChain(createBeaconConfig(defaultConfig, new Uint8Array(32)), verifySignatureSets),
      {forkName: "phase0"} as IBeaconStateView,
      blocks,
      {}
    )
  ).rejects.toBe(failure);
  // unhandledRejection is emitted after the microtask queue drains
  await new Promise((resolve) => setImmediate(resolve));
  expect(calls).toBe(9);
  expect(unhandled).not.toHaveBeenCalled();
});

it.each([
  {name: "accepts an empty sync aggregate with an infinity signature", signature: G2_POINT_AT_INFINITY, isValid: true},
  {name: "rejects an empty sync aggregate with another signature", signature: Buffer.alloc(96, 1), isValid: false},
])("$name", async ({signature, isValid}) => {
  const block = ssz.altair.SignedBeaconBlock.defaultValue();
  block.message.body.syncAggregate.syncCommitteeSignature = signature;
  const promise = verifyBlocksSignatures(
    getChain(createBeaconConfig({...defaultConfig, ALTAIR_FORK_EPOCH: 0}, new Uint8Array(32))),
    {forkName: "altair"} as IBeaconStateView,
    [block],
    {}
  );
  if (isValid) {
    await expect(promise).resolves.toBeDefined();
  } else {
    await expect(promise).rejects.toMatchObject({type: {code: BlockErrorCode.INVALID_SIGNATURE}});
  }
});

it.each([{validSignatures: false}, {validSignatures: true}])(
  "returns the indexed attestations in committee order with validSignatures=$validSignatures",
  async (opts) => {
    const block = ssz.electra.SignedBeaconBlock.defaultValue();
    block.message.body.syncAggregate.syncCommitteeSignature = G2_POINT_AT_INFINITY;
    const attestation = ssz.electra.Attestation.defaultValue();
    attestation.committeeBits.set(0, true);
    attestation.aggregationBits = BitArray.fromBoolArray([true, false, true]);
    block.message.body.attestations = [attestation];
    const {indexedAttestationsByBlock} = await verifyBlocksSignatures(
      getChain(createBeaconConfig({...defaultConfig, ALTAIR_FORK_EPOCH: 0, ELECTRA_FORK_EPOCH: 0}, new Uint8Array(32))),
      {
        forkName: "electra",
        getShufflingDecisionRoot: () => "0x",
        getShufflingAtEpoch: () =>
          ({committees: [[Uint32Array.from([30, 20, 10])]], committeesPerSlot: 1}) as Partial<EpochShuffling>,
      } as Partial<IBeaconStateView> as IBeaconStateView,
      [block],
      opts
    );
    expect(indexedAttestationsByBlock).toEqual([
      [{data: attestation.data, signature: attestation.signature, attestingIndices: [30, 10]}],
    ]);
  }
);
