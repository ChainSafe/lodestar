import {describe, expect, it, vi} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {DataAvailabilityStatus} from "@lodestar/state-transition";
import {Logger} from "@lodestar/utils";
import {ExecutionStatus, ForkChoice, LVHInvalidJudged, ProtoArray} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {makeState} from "./fastConfirmationTestUtils.js";
import {
  BALANCE_INCREMENT,
  VALIDATOR_COUNT,
  genesisSlot,
  getPayloadBlockHash,
  gloasConfig,
  makeStore,
  toProtoBlock,
} from "./proposerHeadTestUtils.js";

describe("fast confirmation with an invalidated payload", () => {
  const genesisRoot = getBlockRoot(genesisSlot);
  const blockSlot = genesisSlot + 1;
  const blockRoot = getBlockRoot(blockSlot);

  it.each([
    {votes: "FULL", index: 1, invalidated: false, confirmedRoot: blockRoot},
    {votes: "FULL", index: 1, invalidated: true, confirmedRoot: genesisRoot},
    {votes: "EMPTY", index: 0, invalidated: true, confirmedRoot: blockRoot},
  ])("$votes votes, payload invalidated: $invalidated", ({index, invalidated, confirmedRoot}) => {
    const protoArray = ProtoArray.initialize(toProtoBlock(genesisSlot, genesisRoot, false), genesisSlot);
    protoArray.onBlock(
      toProtoBlock(blockSlot, genesisRoot, true, {
        executionPayloadBlockHash: getPayloadBlockHash(genesisSlot),
        targetRoot: genesisRoot,
      }),
      blockSlot,
      null
    );
    protoArray.onExecutionPayload(
      blockRoot,
      blockSlot,
      getPayloadBlockHash(blockSlot),
      blockSlot,
      1,
      null,
      ExecutionStatus.Syncing,
      DataAvailabilityStatus.Available
    );
    const fcStore = makeStore({state: makeState(VALIDATOR_COUNT, BALANCE_INCREMENT, [])});
    fcStore.currentSlot = blockSlot + 2;
    const warn = vi.fn();
    const logger = {warn, info: vi.fn(), verbose: vi.fn(), debug: vi.fn()} as unknown as Logger;
    const forkChoice = new ForkChoice(
      gloasConfig,
      fcStore,
      protoArray,
      VALIDATOR_COUNT,
      null,
      {fastConfirmation: true},
      logger
    );

    const checkpoint = {epoch: 0, root: fromHexString(genesisRoot)};
    forkChoice.onAttestation(
      {
        attestingIndices: Array.from({length: VALIDATOR_COUNT}, (_, i) => i),
        data: {
          slot: blockSlot + 1,
          index,
          beaconBlockRoot: fromHexString(blockRoot),
          source: checkpoint,
          target: checkpoint,
        },
        signature: new Uint8Array(96),
      },
      "",
      true
    );
    if (invalidated) {
      const verdict = forkChoice.validateLatestHash({
        executionStatus: ExecutionStatus.Invalid,
        latestValidExecHash: getPayloadBlockHash(genesisSlot),
        invalidateFromBlockRoot: blockRoot,
        invalidateFromBlockHash: getPayloadBlockHash(blockSlot),
        judged: LVHInvalidJudged.FromBlock,
      });
      expect(verdict).toEqual({applied: true});
    }

    forkChoice.updateTime(blockSlot + 3);

    expect(warn).not.toHaveBeenCalled();
    expect(fcStore.confirmedRoot).toBe(confirmedRoot);
  });
});
