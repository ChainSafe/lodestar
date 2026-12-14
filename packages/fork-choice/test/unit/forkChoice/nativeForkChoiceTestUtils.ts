import {fromHexString} from "@chainsafe/ssz";
import {configureNativeChain} from "@lodestar/native/test-utils";
import {Slot} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {
  ExecutionStatus,
  ForkChoiceOpts,
  IForkChoiceStore,
  NativeForkChoice,
  PayloadStatus,
} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {genesisEpoch, genesisSlot, gloasConfig, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

/**
 * Native fork choice on `gloasConfig` anchored at the Gloas block of `anchorSlot`, which is both the justified and
 * finalized checkpoint. Its bid builds on `anchorParentPayload` and its revealed payload is `anchorPayload`.
 */
export function createGloasNativeForkChoice({
  store = makeStore(),
  anchorSlot = genesisSlot,
  anchorPayload,
  anchorParentPayload,
  opts,
}: {
  store?: IForkChoiceStore;
  anchorSlot?: Slot;
  anchorPayload: Uint8Array;
  anchorParentPayload: Uint8Array;
  opts?: ForkChoiceOpts;
}): NativeForkChoice {
  const anchorCheckpoint = {epoch: genesisEpoch, root: fromHexString(getBlockRoot(anchorSlot))};
  configureNativeChain(gloasConfig);
  return new NativeForkChoice(
    gloasConfig,
    store,
    {
      block: toProtoBlock(anchorSlot, toRootHex(new Uint8Array(32)), true, {
        parentBlockHash: toRootHex(anchorParentPayload),
        executionPayloadBlockHash: toRootHex(anchorParentPayload),
        executionStatus: ExecutionStatus.Syncing,
        payloadStatus: PayloadStatus.PENDING,
      }),
      stateSlot: anchorSlot,
      genesisTime: 0,
      justifiedCheckpoint: anchorCheckpoint,
      finalizedCheckpoint: anchorCheckpoint,
      payloadBlockHash: anchorPayload,
      bidParentBlockHash: anchorParentPayload,
    },
    null,
    opts
  );
}
