import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {configureNativeChain} from "@lodestar/native/test-utils";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {RootHex, Slot, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {
  ExecutionStatus,
  ForkChoiceError,
  ForkChoiceErrorCode,
  InvalidBlockCode,
  LVHInvalidJudged,
  NativeForkChoice,
} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {VALIDATOR_COUNT, genesisSlot, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe("NativeForkChoice / onBlock payload errors", () => {
  const electraConfig = createChainForkConfig({
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
  });
  const genesisRoot = fromHexString(getBlockRoot(genesisSlot));
  const genesisCheckpoint = {epoch: 0, root: genesisRoot};
  const anchorPayload = new Uint8Array(32).fill(0x22);
  const state = {
    forkName: "electra",
    isExecutionStateType: true,
    isExecutionEnabled: () => true,
    currentJustifiedCheckpoint: genesisCheckpoint,
    finalizedCheckpoint: genesisCheckpoint,
    computeUnrealizedCheckpoints: () => ({
      justifiedCheckpoint: genesisCheckpoint,
      finalizedCheckpoint: genesisCheckpoint,
    }),
    getBlockRootAtSlot: () => genesisRoot,
    validatorCount: VALIDATOR_COUNT,
  } as unknown as IBeaconStateView;

  function newForkChoice(): NativeForkChoice {
    const store = makeStore();
    store.currentSlot = SLOTS_PER_EPOCH;
    configureNativeChain(electraConfig);
    return new NativeForkChoice(
      electraConfig,
      store,
      {
        block: toProtoBlock(genesisSlot, toRootHex(new Uint8Array(32)), false, {
          executionPayloadBlockHash: toRootHex(anchorPayload),
          executionStatus: ExecutionStatus.Valid,
        }),
        stateSlot: genesisSlot,
        genesisTime: 0,
        justifiedCheckpoint: genesisCheckpoint,
        finalizedCheckpoint: genesisCheckpoint,
        payloadBlockHash: anchorPayload,
        bidParentBlockHash: null,
      },
      null
    );
  }

  function importBlock(forkChoice: NativeForkChoice, slot: Slot, parentRoot: RootHex, payload: number): RootHex {
    const block = ssz.electra.BeaconBlock.defaultValue();
    block.slot = slot;
    block.parentRoot = fromHexString(parentRoot);
    block.body.executionPayload.blockHash = new Uint8Array(32).fill(payload);
    return forkChoice.onBlock(block, state, 0, 0, slot, ExecutionStatus.Syncing, DataAvailabilityStatus.Available)
      .blockRoot;
  }

  function importError(forkChoice: NativeForkChoice, slot: Slot, parentRoot: RootHex, payload: number): unknown {
    try {
      importBlock(forkChoice, slot, parentRoot, payload);
    } catch (e) {
      return e;
    }
    return undefined;
  }

  it("rejects a block delivering an invalidated payload with EXECUTION_INVALID", () => {
    const forkChoice = newForkChoice();
    const anchorRoot = getBlockRoot(genesisSlot);
    const blockRoot = importBlock(forkChoice, 1, anchorRoot, 0x30);
    expect(
      forkChoice.validateLatestHash({
        executionStatus: ExecutionStatus.Invalid,
        latestValidExecHash: null,
        invalidateFromBlockRoot: blockRoot,
        invalidateFromBlockHash: toRootHex(new Uint8Array(32).fill(0x30)),
        judged: LVHInvalidJudged.FromBlock,
      })
    ).toEqual({applied: true});

    const error = importError(forkChoice, 2, anchorRoot, 0x30);
    expect(error).toBeInstanceOf(ForkChoiceError);
    expect((error as ForkChoiceError).type).toMatchObject({
      code: ForkChoiceErrorCode.INVALID_BLOCK,
      err: {code: InvalidBlockCode.EXECUTION_INVALID, hash: toRootHex(new Uint8Array(32).fill(0x30))},
    });
  });

  it("rejects a block delivering a payload on another parent payload with PAYLOAD_PARENT_MISMATCH", () => {
    const forkChoice = newForkChoice();
    const anchorRoot = getBlockRoot(genesisSlot);
    const left = importBlock(forkChoice, 1, anchorRoot, 0x20);
    const right = importBlock(forkChoice, 1, anchorRoot, 0x21);
    importBlock(forkChoice, 2, left, 0x30);

    const error = importError(forkChoice, 2, right, 0x30);
    expect(error).toBeInstanceOf(ForkChoiceError);
    expect((error as ForkChoiceError).type).toMatchObject({
      code: ForkChoiceErrorCode.INVALID_BLOCK,
      err: {code: InvalidBlockCode.PAYLOAD_PARENT_MISMATCH, hash: toRootHex(new Uint8Array(32).fill(0x30))},
    });
  });
});
