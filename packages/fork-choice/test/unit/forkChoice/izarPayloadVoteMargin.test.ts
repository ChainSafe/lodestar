import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {PTC_SIZE, SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {BeaconBlock, Slot, ssz} from "@lodestar/types";
import {ExecutionStatus, ForkChoice, ProtoArray} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {VALIDATOR_COUNT, genesisSlot, gloasConfig, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe("Forkchoice / payload vote margin of the last block before izar", () => {
  const config = createChainForkConfig({...gloasConfig, HEZE_FORK_EPOCH: 0, IZAR_FORK_EPOCH: 1});
  const hezeSlot = SLOTS_PER_EPOCH - 1;
  const izarSlot = SLOTS_PER_EPOCH;
  const genesisRoot = getBlockRoot(genesisSlot);
  const genesisPayloadHash = getBlockRoot(100);
  const hezePayloadHash = getBlockRoot(101);
  const genesisCheckpoint = {epoch: 0, root: fromHexString(genesisRoot)};
  const state = {
    currentJustifiedCheckpoint: genesisCheckpoint,
    finalizedCheckpoint: genesisCheckpoint,
    computeUnrealizedCheckpoints: () => ({
      justifiedCheckpoint: genesisCheckpoint,
      finalizedCheckpoint: genesisCheckpoint,
    }),
    getBlockRootAtSlot: () => fromHexString(genesisRoot),
  } as unknown as IBeaconStateView;

  function importBlock(forkChoice: ForkChoice, block: BeaconBlock, slot: Slot): string {
    forkChoice.updateTime(slot);
    return forkChoice.onBlock(block, state, 0, 0, slot, ExecutionStatus.Valid, DataAvailabilityStatus.Available)
      .blockRoot;
  }

  // The proposer of the first izar slot builds on the empty payload of the last heze block
  it.each([
    {yes: PTC_SIZE / 2 + 1, extendsPayload: false},
    {yes: PTC_SIZE, extendsPayload: true},
  ])("$yes PTC votes overrule the proposer: $extendsPayload", ({yes, extendsPayload}) => {
    const protoArray = ProtoArray.initialize(
      toProtoBlock(genesisSlot, "0x00", false, {executionPayloadBlockHash: genesisPayloadHash}),
      genesisSlot
    );
    const forkChoice = new ForkChoice(config, makeStore(), protoArray, VALIDATOR_COUNT, null, {proposerBoost: true});

    const hezeBlock = ssz.heze.BeaconBlock.defaultValue();
    hezeBlock.slot = hezeSlot;
    hezeBlock.parentRoot = fromHexString(genesisRoot);
    hezeBlock.body.signedExecutionPayloadBid.message.parentBlockHash = fromHexString(genesisPayloadHash);
    hezeBlock.body.signedExecutionPayloadBid.message.blockHash = fromHexString(hezePayloadHash);
    const hezeRoot = importBlock(forkChoice, hezeBlock, hezeSlot);
    forkChoice.onExecutionPayload(
      hezeRoot,
      hezePayloadHash,
      hezeSlot,
      30_000_000,
      ExecutionStatus.Valid,
      DataAvailabilityStatus.Available
    );
    const ptcIndices = Array.from({length: PTC_SIZE}, (_, i) => i);
    forkChoice.notifyPtcMessages(hezeRoot, hezeSlot, ptcIndices.slice(0, yes), true, true);
    forkChoice.notifyPtcMessages(hezeRoot, hezeSlot, ptcIndices.slice(yes), false, false);

    const izarBlock = ssz.izar.BeaconBlock.defaultValue();
    izarBlock.slot = izarSlot;
    izarBlock.parentRoot = fromHexString(hezeRoot);
    izarBlock.body.signedExecutionPayloadBid.message.parentBlockHash = fromHexString(genesisPayloadHash);
    const izarRoot = importBlock(forkChoice, izarBlock as unknown as BeaconBlock, izarSlot);

    expect(forkChoice.getProposerBoostRoot()).toBe(izarRoot);
    expect(forkChoice.updateHead().blockRoot).toBe(extendsPayload ? hezeRoot : izarRoot);
  });
});
