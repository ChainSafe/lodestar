import {beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {BUILDER_INDEX_SELF_BUILD, ForkName} from "@lodestar/params";
import {IBeaconStateView, computeStartSlotAtEpoch, computeTimeAtSlot} from "@lodestar/state-transition";
import {gloas, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {
  PayloadEnvelopeInput,
  PayloadEnvelopeInputSource,
} from "../../../../src/chain/blocks/payloadEnvelopeInput/index.js";
import {ExecutionPayloadEnvelopeErrorCode} from "../../../../src/chain/errors/index.js";
import {
  validateApiExecutionPayloadEnvelope,
  validateGossipExecutionPayloadEnvelope,
  validateSyncExecutionPayloadEnvelope,
} from "../../../../src/chain/validation/executionPayloadEnvelope.js";
import {computeExecutionBlockHash} from "../../../../src/execution/engine/blockHash.js";
import {MockedBeaconChain, getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";
import {generateProtoBlock} from "../../../utils/typeGenerator.js";

describe("execution payload envelope of a finalized block before the start of the finalized epoch", () => {
  const finalizedEpoch = 2;
  const slot = computeStartSlotAtEpoch(finalizedEpoch) - 1;
  const config = createBeaconConfig(
    createChainForkConfig({...defaultConfig, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 0, HEZE_FORK_EPOCH: finalizedEpoch}),
    new Uint8Array(32)
  );
  const blockRoot = Buffer.alloc(32, 1);
  const protoBlock = generateProtoBlock({slot, blockRoot: toRootHex(blockRoot)});
  /** Only has the fields used by the validation */
  const state = {
    forkName: ForkName.gloas,
    genesisTime: 0,
    latestBlockHash: Buffer.alloc(32, 2),
    payloadExpectedWithdrawals: [],
  } as unknown as IBeaconStateView;

  let chain: MockedBeaconChain;
  let envelope: gloas.SignedExecutionPayloadEnvelope;

  beforeEach(() => {
    envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
    const {message} = envelope;
    message.beaconBlockRoot = blockRoot;
    message.builderIndex = BUILDER_INDEX_SELF_BUILD;
    message.payload.slotNumber = slot;
    message.payload.parentHash = Buffer.alloc(32, 2);
    message.payload.timestamp = computeTimeAtSlot(config, slot, 0);
    message.payload.blockHash = computeExecutionBlockHash(
      ForkName.gloas,
      message.payload,
      message.parentBeaconBlockRoot,
      message.executionRequests
    );
    const bid = ssz.gloas.ExecutionPayloadBid.defaultValue();
    bid.builderIndex = BUILDER_INDEX_SELF_BUILD;
    bid.blockHash = message.payload.blockHash;
    bid.executionRequestsRoot = ssz.gloas.ExecutionRequests.hashTreeRoot(message.executionRequests);

    chain = getMockedBeaconChain({config});
    vi.mocked(chain.forkChoice.getBlockDefaultStatus).mockReturnValue(protoBlock);
    vi.mocked(chain.forkChoice.getFinalizedBlock).mockReturnValue(protoBlock);
    vi.mocked(chain.forkChoice.getFinalizedCheckpoint).mockReturnValue({
      epoch: finalizedEpoch,
      root: blockRoot,
      rootHex: protoBlock.blockRoot,
    });
    vi.mocked(chain.seenPayloadEnvelopeInputCache.get).mockReturnValue(
      PayloadEnvelopeInput.createFromBid({
        blockRootHex: protoBlock.blockRoot,
        slot,
        forkName: ForkName.gloas,
        proposerIndex: 0,
        bid,
        sampledColumns: [],
        custodyColumns: [],
        seenTimestampSec: 0,
        daOutOfRange: false,
        source: PayloadEnvelopeInputSource.anchorState,
      })
    );
    vi.mocked(chain.bls.verifySignatureSets).mockResolvedValue(true);
    // The anchor state is not cached by the state root of its block
    vi.mocked(chain.regen.getState).mockRejectedValue(Error("no seed state"));
    vi.mocked(chain.regen.getClosestHeadState).mockReturnValue(state);
  });

  it.each([
    {source: "gossip", validate: validateGossipExecutionPayloadEnvelope},
    {source: "the API", validate: validateApiExecutionPayloadEnvelope},
  ])("is ignored from $source", async ({validate}) => {
    await expect(validate(chain, envelope)).rejects.toMatchObject({
      type: {code: ExecutionPayloadEnvelopeErrorCode.BELONG_TO_FINALIZED_BLOCK},
    });
  });

  it.each([ForkName.gloas, ForkName.heze])(
    "is validated against a %s anchor state when requested by root",
    async (forkName) => {
      vi.mocked(chain.regen.getClosestHeadState).mockReturnValue({...state, forkName} as IBeaconStateView);
      await expect(validateSyncExecutionPayloadEnvelope(chain, envelope)).resolves.toBeUndefined();
      expect(chain.bls.verifySignatureSets).toHaveBeenCalledOnce();
    }
  );

  it("is refused when requested by root once a later block is finalized", async () => {
    vi.mocked(chain.forkChoice.getFinalizedBlock).mockReturnValue({...protoBlock, slot: slot + 1});
    await expect(validateSyncExecutionPayloadEnvelope(chain, envelope)).rejects.toMatchObject({
      type: {code: ExecutionPayloadEnvelopeErrorCode.BELONG_TO_FINALIZED_BLOCK},
    });
  });

  it("is refused without a state", async () => {
    vi.mocked(chain.regen.getClosestHeadState).mockReturnValue(null);
    await expect(validateSyncExecutionPayloadEnvelope(chain, envelope)).rejects.toMatchObject({
      type: {code: ExecutionPayloadEnvelopeErrorCode.UNKNOWN_BLOCK_STATE},
    });
  });
});
