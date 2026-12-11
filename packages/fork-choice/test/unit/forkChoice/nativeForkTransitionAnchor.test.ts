import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {configureNativeChain} from "@lodestar/native/test-utils";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {ExecutionStatus, NativeForkChoice, PayloadStatus} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {VALIDATOR_COUNT, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe("NativeForkChoice anchored on a Fulu block with a Gloas state", () => {
  const config = createChainForkConfig({
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
    GLOAS_FORK_EPOCH: 1,
  });
  const anchorSlot = SLOTS_PER_EPOCH - 1;
  const gloasSlot = SLOTS_PER_EPOCH;
  const anchorRoot = fromHexString(getBlockRoot(anchorSlot));
  const anchorCheckpoint = {epoch: 1, root: anchorRoot};
  const anchorPayload = new Uint8Array(32).fill(0x44);

  it("imports the first Gloas block extending the anchor's payload", () => {
    configureNativeChain(config);
    const forkChoice = new NativeForkChoice(
      config,
      makeStore(),
      {
        block: toProtoBlock(anchorSlot, toRootHex(new Uint8Array(32)), false, {
          justifiedEpoch: 1,
          justifiedRoot: toRootHex(anchorRoot),
          finalizedEpoch: 1,
          finalizedRoot: toRootHex(anchorRoot),
          executionPayloadBlockHash: toRootHex(anchorPayload),
          executionStatus: ExecutionStatus.Syncing,
          payloadStatus: PayloadStatus.FULL,
        }),
        stateSlot: gloasSlot,
        genesisTime: 0,
        justifiedCheckpoint: anchorCheckpoint,
        finalizedCheckpoint: anchorCheckpoint,
        payloadBlockHash: anchorPayload,
        bidParentBlockHash: null,
      },
      null
    );
    const state = {
      currentJustifiedCheckpoint: anchorCheckpoint,
      finalizedCheckpoint: anchorCheckpoint,
      computeUnrealizedCheckpoints: () => ({
        justifiedCheckpoint: anchorCheckpoint,
        finalizedCheckpoint: anchorCheckpoint,
      }),
      getBlockRootAtSlot: () => anchorRoot,
      validatorCount: VALIDATOR_COUNT,
    } as unknown as IBeaconStateView;

    const block = ssz.gloas.BeaconBlock.defaultValue();
    block.slot = gloasSlot + 1;
    block.parentRoot = anchorRoot;
    block.body.signedExecutionPayloadBid.message.parentBlockHash = anchorPayload;
    block.body.signedExecutionPayloadBid.message.blockHash = new Uint8Array(32).fill(0x55);
    forkChoice.updateTime(block.slot);
    const {blockRoot} = forkChoice.onBlock(
      block,
      state,
      0,
      0,
      block.slot,
      ExecutionStatus.Syncing,
      DataAvailabilityStatus.Available
    );

    expect(forkChoice.getBlockHexDefaultStatus(blockRoot)?.parentBlockHash).toBe(toRootHex(anchorPayload));
    expect(forkChoice.updateHead().blockRoot).toBe(blockRoot);
  });
});
