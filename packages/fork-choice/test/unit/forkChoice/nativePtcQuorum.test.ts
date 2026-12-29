import {describe, expect, it, vi} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {PTC_SIZE, PTC_SIZE_IZAR} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {gloas, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {ExecutionStatus, NativeForkChoice, PayloadStatus, PtcQuorumEvent} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {VALIDATOR_COUNT, genesisSlot, gloasConfig, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe("NativeForkChoice PTC quorum", () => {
  const izarConfig = createChainForkConfig({...gloasConfig, HEZE_FORK_EPOCH: 0, IZAR_FORK_EPOCH: 0});
  const genesisRoot = fromHexString(getBlockRoot(genesisSlot));
  const genesisCheckpoint = {epoch: 0, root: genesisRoot};
  const slot = genesisSlot + 1;

  it.each([
    {config: gloasConfig, type: ssz.gloas.BeaconBlock, ptcSize: PTC_SIZE},
    {config: izarConfig, type: ssz.izar.BeaconBlock, ptcSize: PTC_SIZE_IZAR},
  ])("needs a majority of the PTC size of the block's fork, $ptcSize", ({config, type, ptcSize}) => {
    const notifyPtcQuorum = vi.fn<(data: PtcQuorumEvent) => void>();
    const parentPayload = new Uint8Array(32).fill(0x33);
    const forkChoice = new NativeForkChoice(
      config,
      {...makeStore(), currentSlot: slot, notifyPtcQuorum},
      {
        block: toProtoBlock(genesisSlot, toRootHex(new Uint8Array(32)), true, {
          parentBlockHash: toRootHex(parentPayload),
          executionPayloadBlockHash: toRootHex(parentPayload),
          executionStatus: ExecutionStatus.Syncing,
          payloadStatus: PayloadStatus.PENDING,
        }),
        stateSlot: genesisSlot,
        genesisTime: 0,
        genesisValidatorsRoot: new Uint8Array(32),
        justifiedCheckpoint: genesisCheckpoint,
        finalizedCheckpoint: genesisCheckpoint,
        payloadBlockHash: new Uint8Array(32).fill(0x22),
        bidParentBlockHash: parentPayload,
      },
      null
    );
    const block = type.defaultValue() as gloas.BeaconBlock;
    block.slot = slot;
    block.parentRoot = genesisRoot;
    block.body.signedExecutionPayloadBid.message.parentBlockHash = parentPayload;
    const {blockRoot} = forkChoice.onBlock(
      block,
      {
        currentJustifiedCheckpoint: genesisCheckpoint,
        finalizedCheckpoint: genesisCheckpoint,
        computeUnrealizedCheckpoints: () => ({
          justifiedCheckpoint: genesisCheckpoint,
          finalizedCheckpoint: genesisCheckpoint,
        }),
        getBlockRootAtSlot: () => genesisRoot,
        validatorCount: VALIDATOR_COUNT,
      } as unknown as IBeaconStateView,
      0,
      0,
      slot,
      ExecutionStatus.Syncing,
      DataAvailabilityStatus.Available
    );
    expect(forkChoice.getPayloadTimelinessVotes(blockRoot)).toHaveLength(ptcSize);

    const half = Array.from({length: ptcSize / 2}, (_, i) => i);
    forkChoice.notifyPtcMessages(blockRoot, slot, half, true, true);
    expect(notifyPtcQuorum).not.toHaveBeenCalled();
    forkChoice.notifyPtcMessages(blockRoot, slot, [half.length], true, true);
    expect(forkChoice.getPtcQuorum(blockRoot)).toEqual({payloadPresent: true, blobDataAvailable: true});
    expect(notifyPtcQuorum).toHaveBeenCalledOnce();
  });
});
