import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {G2_POINT_AT_INFINITY, IBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {verifyBlocksSignatures} from "../../../../src/chain/blocks/verifyBlocksSignatures.js";
import {IBlsVerifier} from "../../../../src/chain/bls/index.js";
import {BlockErrorCode} from "../../../../src/chain/errors/index.js";
import {getMockedLogger} from "../../../mocks/loggerMock.js";

vi.mock("@lodestar/state-transition", async (importActual) => ({
  ...(await importActual<typeof import("@lodestar/state-transition")>()),
  getBlockSignatureSets: () => [],
}));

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
      createBeaconConfig(defaultConfig, new Uint8Array(32)),
      {verifySignatureSets} as Partial<IBlsVerifier> as IBlsVerifier,
      getMockedLogger(),
      null,
      {forkName: "phase0"} as IBeaconStateView,
      blocks,
      blocks.map(() => []),
      blocks.map(() => []),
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
    createBeaconConfig({...defaultConfig, ALTAIR_FORK_EPOCH: 0}, new Uint8Array(32)),
    {verifySignatureSets: () => Promise.resolve(true)} as Partial<IBlsVerifier> as IBlsVerifier,
    getMockedLogger(),
    null,
    {forkName: "altair"} as IBeaconStateView,
    [block],
    [[]],
    [[]],
    {}
  );
  if (isValid) {
    await expect(promise).resolves.toBeDefined();
  } else {
    await expect(promise).rejects.toMatchObject({type: {code: BlockErrorCode.INVALID_SIGNATURE}});
  }
});
