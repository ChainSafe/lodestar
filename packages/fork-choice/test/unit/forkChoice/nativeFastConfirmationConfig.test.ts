import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {toRootHex} from "@lodestar/utils";
import {ExecutionStatus, NativeForkChoice, PayloadStatus} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {genesisSlot, gloasConfig, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe("NativeForkChoice fast confirmation config", () => {
  const genesisCheckpoint = {epoch: 0, root: fromHexString(getBlockRoot(genesisSlot))};
  const anchorParentPayload = new Uint8Array(32).fill(0x33);

  function newForkChoice(threshold: number): NativeForkChoice {
    return new NativeForkChoice(
      createChainForkConfig({...gloasConfig, CONFIRMATION_BYZANTINE_THRESHOLD: threshold}),
      makeStore(),
      {
        block: toProtoBlock(genesisSlot, toRootHex(new Uint8Array(32)), true, {
          parentBlockHash: toRootHex(anchorParentPayload),
          executionPayloadBlockHash: toRootHex(anchorParentPayload),
          executionStatus: ExecutionStatus.Syncing,
          payloadStatus: PayloadStatus.PENDING,
        }),
        stateSlot: genesisSlot,
        genesisTime: 0,
        genesisValidatorsRoot: new Uint8Array(32),
        justifiedCheckpoint: genesisCheckpoint,
        finalizedCheckpoint: genesisCheckpoint,
        payloadBlockHash: new Uint8Array(32).fill(0x22),
        bidParentBlockHash: anchorParentPayload,
      },
      null,
      {fastConfirmation: true}
    );
  }

  it.each([0, 101])("rejects CONFIRMATION_BYZANTINE_THRESHOLD %i", (threshold) => {
    expect(() => newForkChoice(threshold)).toThrow("InvalidConfirmationByzantineThreshold");
  });

  it.each([1, 100])("accepts CONFIRMATION_BYZANTINE_THRESHOLD %i", (threshold) => {
    expect(() => newForkChoice(threshold)).not.toThrow();
  });
});
