import {beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {config as configDef} from "@lodestar/config/default";
import {FAR_FUTURE_EPOCH, ForkName, PAYLOAD_BUILDER_VERSION, SLOTS_PER_EPOCH} from "@lodestar/params";
import {ETH_TO_GWEI, IBeaconStateView, IBeaconStateViewGloas} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {ExecutionPayloadBidErrorCode} from "../../../../src/chain/errors/index.js";
import {validateGossipExecutionPayloadBid} from "../../../../src/chain/validation/executionPayloadBid.js";
import {MockedBeaconChain, getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";
import {generateProtoBlock} from "../../../utils/typeGenerator.js";

describe("validateGossipExecutionPayloadBid", () => {
  const config = createBeaconConfig(
    createChainForkConfig({
      ...configDef,
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
    }),
    Buffer.alloc(32, 0)
  );
  const randaoMix = Buffer.alloc(32, 1);
  const parentBlockRoot = Buffer.alloc(32, 5);
  const parentBlockHash = Buffer.alloc(32, 6);
  const dependentRoot = toRootHex(Buffer.alloc(32, 7));
  const proposerIndex = 11;
  let chain: MockedBeaconChain;
  let signedBid: ReturnType<typeof ssz.gloas.SignedExecutionPayloadBid.defaultValue>;

  function activeBuilder(balance: number): ReturnType<typeof ssz.gloas.Builder.defaultValue> {
    const builder = ssz.gloas.Builder.defaultValue();
    builder.depositEpoch = 0;
    builder.withdrawableEpoch = FAR_FUTURE_EPOCH;
    builder.balance = balance;
    return builder;
  }

  function mockState(
    overrides: Partial<{
      builder: ReturnType<typeof ssz.gloas.Builder.defaultValue>;
      canBuilderCoverBid: IBeaconStateViewGloas["canBuilderCoverBid"];
      latestExecutionPayloadBid: Partial<IBeaconStateViewGloas["latestExecutionPayloadBid"]>;
    }> = {}
  ) {
    const builder = overrides.builder ?? ssz.gloas.Builder.defaultValue();
    return {
      forkName: ForkName.gloas,
      slot: 2,
      finalizedCheckpoint: {epoch: 1},
      getBuildersLength: () => 1,
      getBuilder: () => builder,
      getRandaoMix: () => randaoMix,
      canBuilderCoverBid: overrides.canBuilderCoverBid ?? (() => true),
      getBuilderBidLimit: () => Math.floor(builder.balance / ETH_TO_GWEI),
      latestExecutionPayloadBid: overrides.latestExecutionPayloadBid ?? {blockHash: Buffer.alloc(32, 0)},
    } as unknown as IBeaconStateView;
  }

  beforeEach(() => {
    chain = getMockedBeaconChain({config});
    const parentBlock = generateProtoBlock({
      slot: 1,
      blockRoot: toRootHex(parentBlockRoot),
      executionPayloadBlockHash: toRootHex(parentBlockHash),
      executionPayloadGasLimit: 0,
    });
    chain.forkChoice.getHead.mockReturnValue(parentBlock);
    chain.forkChoice.getBlockHexDefaultStatus.mockReturnValue(parentBlock);
    chain.forkChoice.getBlockHexAndBlockHash.mockReturnValue(parentBlock);
    chain.forkChoice.shouldBuildOnFull.mockReturnValue(true);
    chain.forkChoice.getDependentRoot.mockReturnValue(dependentRoot);
    const proposerPreferences = ssz.gloas.SignedProposerPreferences.defaultValue();
    proposerPreferences.message.validatorIndex = proposerIndex;
    vi.mocked(chain.proposerPreferencesPool.get).mockReturnValue(proposerPreferences);
    chain.regen.getBlockSlotState.mockResolvedValue(mockState({builder: activeBuilder(ETH_TO_GWEI)}));
    signedBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    signedBid.message.slot = 2;
    signedBid.message.parentBlockRoot = parentBlockRoot;
    signedBid.message.parentBlockHash = parentBlockHash;
    signedBid.message.prevRandao = randaoMix;
    signedBid.message.blockHash = Buffer.alloc(32, 9);
    vi.mocked(chain.clock.isCurrentSlotGivenGossipDisparity).mockReturnValue(true);
  });

  it("accepts a valid bid", async () => {
    expect(await validateGossipExecutionPayloadBid(chain, signedBid)).toEqual({proposerIndex});
    expect(chain.bls.verifySignatureSets).toHaveBeenCalledOnce();
    expect(
      chain.seenExecutionPayloadBids.get(
        signedBid.message.slot,
        signedBid.message.builderIndex,
        toRootHex(parentBlockHash),
        toRootHex(parentBlockRoot)
      )
    ).toEqual({count: 1, limit: 1});
  });

  it("rejects a bid whose block hash equals its parent block hash", async () => {
    signedBid.message.blockHash = signedBid.message.parentBlockHash;
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.BLOCK_HASH_EQUALS_PARENT_BLOCK_HASH},
    });
  });

  it("rejects a bid outside the slot window", async () => {
    vi.mocked(chain.clock.isCurrentSlotGivenGossipDisparity).mockReturnValue(false);
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.INVALID_SLOT},
    });

    expect(chain.bls.verifySignatureSets).not.toHaveBeenCalled();
  });

  it("ignores a bid incompatible with the head branch", async () => {
    chain.forkChoice.getHead.mockReturnValue(generateProtoBlock({slot: 1, blockRoot: toRootHex(Buffer.alloc(32, 8))}));
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.INCOMPATIBLE_WITH_HEAD},
    });
  });

  it("accepts one bid per ETH of builder balance for the same slot and parent", async () => {
    chain.regen.getBlockSlotState.mockResolvedValue(mockState({builder: activeBuilder(2 * ETH_TO_GWEI)}));
    for (const value of [1, 2]) {
      signedBid.message.value = value;
      await validateGossipExecutionPayloadBid(chain, signedBid);
    }
    signedBid.message.value = 3;
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.BID_LIMIT_REACHED, bidLimit: 2},
    });
    // the bid past the limit is dropped before state regen
    expect(chain.regen.getBlockSlotState).toHaveBeenCalledTimes(2);
  });

  it("ignores a bid from a builder with less than 1 ETH of balance", async () => {
    chain.regen.getBlockSlotState.mockResolvedValue(mockState({builder: activeBuilder(ETH_TO_GWEI - 1)}));
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.BID_LIMIT_REACHED, bidLimit: 0},
    });
  });

  it("does not exceed the bid limit with concurrent bids", async () => {
    const higherBid = ssz.gloas.SignedExecutionPayloadBid.clone(signedBid);
    higherBid.message.value = signedBid.message.value + 1;
    const results = await Promise.allSettled([
      validateGossipExecutionPayloadBid(chain, signedBid),
      validateGossipExecutionPayloadBid(chain, higherBid),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((result) => result.status === "rejected")?.reason).toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.BID_LIMIT_REACHED},
    });
  });

  it("rejects if the parent block is unknown", async () => {
    chain.forkChoice.getBlockHexDefaultStatus.mockReturnValue(null);
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.UNKNOWN_BLOCK_ROOT},
    });

    expect(chain.bls.verifySignatureSets).not.toHaveBeenCalled();
  });

  it("rejects if the parent state cannot be regenerated", async () => {
    chain.regen.getBlockSlotState.mockRejectedValue(Error("no state"));
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.UNKNOWN_BLOCK_ROOT},
    });

    expect(chain.bls.verifySignatureSets).not.toHaveBeenCalled();
  });

  it("rejects a bid not later than its parent", async () => {
    const parentBlock = generateProtoBlock({
      slot: 2,
      blockRoot: toRootHex(parentBlockRoot),
      executionPayloadBlockHash: toRootHex(parentBlockHash),
    });
    chain.forkChoice.getHead.mockReturnValue(parentBlock);
    chain.forkChoice.getBlockHexDefaultStatus.mockReturnValue(parentBlock);
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.NOT_LATER_THAN_PARENT},
    });
  });

  it("ignores a bid without matching proposer preferences", async () => {
    vi.mocked(chain.proposerPreferencesPool.get).mockReturnValue(null);
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.NO_MATCHING_PROPOSER_PREFERENCES},
    });
  });

  it("rejects a non-zero execution payment", async () => {
    signedBid.message.executionPayment = 1n;
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.NON_ZERO_EXECUTION_PAYMENT},
    });
  });

  it("rejects an inactive builder", async () => {
    chain.regen.getBlockSlotState.mockResolvedValue(mockState());
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.BUILDER_NOT_ELIGIBLE},
    });
  });

  it("ignores a bid from a banned builder before checking it against the best bid", async () => {
    chain.builderCircuitBreaker.isBuilderBanned.mockReturnValue(true);
    chain.seenExecutionPayloadBids.add(2, 1, toRootHex(parentBlockHash), toRootHex(parentBlockRoot), 1, 100);
    signedBid.message.value = 100;
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.BUILDER_BANNED},
    });
    expect(chain.builderCircuitBreaker.isBuilderBanned).toHaveBeenCalledWith(signedBid.message.builderIndex, 2);
    expect(chain.regen.getBlockSlotState).not.toHaveBeenCalled();
  });

  it("ignores a bid whose builder got banned during validation", async () => {
    chain.builderCircuitBreaker.isBuilderBanned.mockReturnValueOnce(false).mockReturnValue(true);
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.BUILDER_BANNED},
    });
    expect(chain.bls.verifySignatureSets).toHaveBeenCalledOnce();
    expect(
      chain.seenExecutionPayloadBids.getHighestValue(2, toRootHex(parentBlockHash), toRootHex(parentBlockRoot))
    ).toBeUndefined();
  });

  it("ignores a bid that does not exceed the current best bid", async () => {
    chain.seenExecutionPayloadBids.add(2, 1, toRootHex(parentBlockHash), toRootHex(parentBlockRoot), 1, 100);
    signedBid.message.value = 100;
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.BID_TOO_LOW},
    });

    expect(chain.regen.getBlockSlotState).not.toHaveBeenCalled();
  });

  it("accepts a bid 1 gwei above the current best bid", async () => {
    chain.seenExecutionPayloadBids.add(2, 1, toRootHex(parentBlockHash), toRootHex(parentBlockRoot), 1, 100);
    signedBid.message.value = 101;
    expect(await validateGossipExecutionPayloadBid(chain, signedBid)).toEqual({proposerIndex});
    expect(
      chain.seenExecutionPayloadBids.getHighestValue(2, toRootHex(parentBlockHash), toRootHex(parentBlockRoot))
    ).toBe(101);
  });

  it("ignores a concurrent bid that is not higher than a bid validated before it", async () => {
    chain.regen.getBlockSlotState.mockResolvedValue(mockState({builder: activeBuilder(3 * ETH_TO_GWEI)}));
    const lowerBid = ssz.gloas.SignedExecutionPayloadBid.clone(signedBid);
    const equalBid = ssz.gloas.SignedExecutionPayloadBid.clone(signedBid);
    signedBid.message.value = 2;
    lowerBid.message.value = 1;
    equalBid.message.value = 2;
    const [higher, lower, equal] = await Promise.allSettled([
      validateGossipExecutionPayloadBid(chain, signedBid),
      validateGossipExecutionPayloadBid(chain, lowerBid),
      validateGossipExecutionPayloadBid(chain, equalBid),
    ]);
    expect(higher.status).toBe("fulfilled");
    const tooLow = {
      status: "rejected",
      reason: {type: {code: ExecutionPayloadBidErrorCode.BID_TOO_LOW, currentHighestBid: 2}},
    };
    expect(lower).toMatchObject(tooLow);
    expect(equal).toMatchObject(tooLow);
    expect(chain.bls.verifySignatureSets).toHaveBeenCalledTimes(3);
  });

  it("rejects a wrong randao mix", async () => {
    signedBid.message.prevRandao = Buffer.alloc(32, 2);
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.INVALID_PREV_RANDAO},
    });
  });

  it("rejects an invalid signature", async () => {
    vi.mocked(chain.bls.verifySignatureSets).mockResolvedValue(false);
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.INVALID_SIGNATURE},
    });
  });

  it("rejects a bid with too many blob KZG commitments", async () => {
    const commitmentLimit = config.getMaxBlobsPerBlock(0);
    signedBid.message.blobKzgCommitments = Array.from({length: commitmentLimit + 1}, () => new Uint8Array(48));
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.TOO_MANY_KZG_COMMITMENTS},
    });

    expect(chain.bls.verifySignatureSets).not.toHaveBeenCalled();
  });

  it("rejects a builder index out of bounds", async () => {
    // Exercises the explicit length guard (bid.builderIndex >= state.getBuildersLength()), which is a
    // separate branch from the "rejects an inactive builder" isActiveBuilder path. mockState() has one builder.
    signedBid.message.builderIndex = 1;
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.BUILDER_NOT_ELIGIBLE},
    });
  });

  it("rejects an invalid builder version", async () => {
    const builder = ssz.gloas.Builder.defaultValue();
    builder.depositEpoch = 0;
    builder.withdrawableEpoch = FAR_FUTURE_EPOCH;
    builder.version = PAYLOAD_BUILDER_VERSION + 1;
    chain.regen.getBlockSlotState.mockResolvedValue(mockState({builder}));
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.INVALID_BUILDER_VERSION},
    });
  });

  it("rejects on insufficient builder balance", async () => {
    chain.regen.getBlockSlotState.mockResolvedValue(
      mockState({builder: activeBuilder(ETH_TO_GWEI), canBuilderCoverBid: () => false})
    );
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.BID_TOO_HIGH},
    });
  });

  it("ignores on insufficient builder balance for the payment of an older parent", async () => {
    chain.regen.getBlockSlotState.mockResolvedValue(
      mockState({
        builder: activeBuilder(ETH_TO_GWEI),
        latestExecutionPayloadBid: {blockHash: parentBlockHash, builderIndex: 0, value: 1},
        canBuilderCoverBid: (_, amount) => amount <= signedBid.message.value,
      })
    );
    vi.mocked(chain.getParentExecutionRequests).mockResolvedValue(ssz.gloas.ExecutionRequests.defaultValue());

    // parent is in the previous epoch, its payment is not counted
    signedBid.message.slot = 2 * SLOTS_PER_EPOCH - 1;
    expect(await validateGossipExecutionPayloadBid(chain, signedBid)).toEqual({proposerIndex});

    signedBid.message.slot = 2 * SLOTS_PER_EPOCH;
    await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
      type: {code: ExecutionPayloadBidErrorCode.BID_TOO_HIGH_WITH_PARENT_PAYMENT},
    });
  });

  it("does not count the payment of an older parent from another builder", async () => {
    chain.regen.getBlockSlotState.mockResolvedValue(
      mockState({
        builder: activeBuilder(ETH_TO_GWEI),
        latestExecutionPayloadBid: {blockHash: parentBlockHash, builderIndex: 1, value: 1},
        canBuilderCoverBid: (_, amount) => amount <= signedBid.message.value,
      })
    );
    vi.mocked(chain.getParentExecutionRequests).mockResolvedValue(ssz.gloas.ExecutionRequests.defaultValue());

    signedBid.message.slot = 2 * SLOTS_PER_EPOCH;
    expect(await validateGossipExecutionPayloadBid(chain, signedBid)).toEqual({proposerIndex});
  });

  it("does not count the payment of an older parent that is empty", async () => {
    chain.regen.getBlockSlotState.mockResolvedValue(
      mockState({
        builder: activeBuilder(ETH_TO_GWEI),
        latestExecutionPayloadBid: {blockHash: Buffer.alloc(32, 0), builderIndex: 0, value: 1},
        canBuilderCoverBid: (_, amount) => amount <= signedBid.message.value,
      })
    );

    signedBid.message.slot = 2 * SLOTS_PER_EPOCH;
    expect(await validateGossipExecutionPayloadBid(chain, signedBid)).toEqual({proposerIndex});
  });

  describe("epoch-boundary parent-branch compatibility", () => {
    it("uses getPredictedEpochBoundaryProposerHeadRoot for late-head parent bids at epoch boundaries", async () => {
      const boundarySlot = SLOTS_PER_EPOCH;
      const headRootHex = toRootHex(Buffer.alloc(32, 0xaa));
      const parentRootHex = toRootHex(parentBlockRoot);
      const parentHashHex = toRootHex(parentBlockHash);
      const parentBlock = generateProtoBlock({
        slot: boundarySlot - 2,
        blockRoot: parentRootHex,
        executionPayloadBlockHash: parentHashHex,
        executionPayloadGasLimit: 0,
      });
      const lateHead = generateProtoBlock({
        slot: boundarySlot - 1,
        blockRoot: headRootHex,
        parentRoot: parentRootHex,
        parentBlockHash: parentHashHex,
        executionPayloadBlockHash: toRootHex(Buffer.alloc(32, 0xbb)),
        timeliness: false,
      });
      chain.forkChoice.getHead.mockReturnValue(lateHead);
      chain.forkChoice.getBlockHexDefaultStatus.mockReturnValue(parentBlock);
      chain.forkChoice.getBlockHexAndBlockHash.mockReturnValue(parentBlock);
      signedBid.message.slot = boundarySlot;

      // Prediction keeps head -> parent-branch bid is ignored
      chain.getPredictedEpochBoundaryProposerHeadRoot.mockReturnValue(headRootHex);
      await expect(validateGossipExecutionPayloadBid(chain, signedBid)).rejects.toMatchObject({
        type: {code: ExecutionPayloadBidErrorCode.INCOMPATIBLE_WITH_HEAD},
      });
      expect(chain.getPredictedEpochBoundaryProposerHeadRoot).toHaveBeenCalledExactlyOnceWith(
        boundarySlot,
        headRootHex,
        false
      );
      expect(chain.predictProposerHead).not.toHaveBeenCalled();

      // Prediction reorgs onto parent -> parent-branch bid is accepted
      chain.getPredictedEpochBoundaryProposerHeadRoot.mockReturnValue(parentRootHex);
      expect(await validateGossipExecutionPayloadBid(chain, signedBid)).toEqual({proposerIndex});
    });
  });
});
