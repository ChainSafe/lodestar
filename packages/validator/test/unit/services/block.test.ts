import {Mocked, afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {toHexString} from "@chainsafe/ssz";
import {routes} from "@lodestar/api";
import {ChainForkConfig, createChainForkConfig} from "@lodestar/config";
import {config as mainnetConfig} from "@lodestar/config/default";
import {SecretKey} from "@lodestar/native/blst";
import {BUILDER_INDEX_SELF_BUILD, ForkName} from "@lodestar/params";
import {ProducedBlockSource, SignedBeaconBlock, ssz} from "@lodestar/types";
import {fromHex, sleep} from "@lodestar/utils";
import {BlockProposingService} from "../../../src/services/block.js";
import {BlockDutiesService} from "../../../src/services/blockDuties.js";
import {ChainHeaderTracker} from "../../../src/services/chainHeaderTracker.js";
import {ValidatorStore} from "../../../src/services/validatorStore.js";
import {getApiClientStub, mockApiResponse} from "../../utils/apiStub.js";
import {ClockMock} from "../../utils/clock.js";
import {loggerVc} from "../../utils/logger.js";
import {ZERO_HASH_HEX} from "../../utils/types.js";

vi.mock("../../../src/services/validatorStore.js");
vi.mock("../../../src/services/chainHeaderTracker.js");

describe("BlockDutiesService", () => {
  const api = getApiClientStub();
  // @ts-expect-error - Mocked class don't need parameters
  const validatorStore = vi.mocked(new ValidatorStore({}, {defaultConfig: {}}));
  let pubkeys: Uint8Array[]; // Initialize pubkeys in before() so bls is already initialized

  const config = createChainForkConfig(mainnetConfig);
  // @ts-expect-error - Mocked class don't need parameters
  const chainHeaderTracker = new ChainHeaderTracker() as Mocked<ChainHeaderTracker>;

  let controller: AbortController; // To stop clock
  beforeEach(() => {
    controller = new AbortController();
    const secretKeys = Array.from({length: 2}, (_, i) => SecretKey.fromBytes(Buffer.alloc(32, i + 1)));
    pubkeys = secretKeys.map((sk) => sk.toPublicKey().toBytes());

    vi.spyOn(validatorStore, "votingPubkeys");
    vi.spyOn(validatorStore, "signRandao");
    vi.spyOn(validatorStore, "signBlock");
    vi.spyOn(validatorStore, "signBlockForEquivocation");
    vi.spyOn(validatorStore, "signExecutionPayloadEnvelope");
    vi.spyOn(validatorStore, "getBuilderSelectionParams");
    vi.spyOn(validatorStore, "getBuilderMinBid");
    vi.spyOn(validatorStore, "getResolvedBuilderEntries");
    vi.spyOn(validatorStore, "getGraffiti");
    vi.spyOn(validatorStore, "getFeeRecipient");
    vi.spyOn(validatorStore, "strictFeeRecipientCheck");
    vi.spyOn(validatorStore, "shouldCheckFeeRecipient");

    validatorStore.votingPubkeys.mockReturnValue(pubkeys.map(toHexString));
  });
  afterEach(() => controller.abort());

  function setupGloasSelfBuild(opts: {
    adversarialWithholdExecutionPayload?: boolean;
    adversarialDelayExecutionPayload?: boolean;
    adversarialDelayExecutionPayloadBps?: number;
  }): {
    blockService: BlockProposingService;
    clock: ClockMock;
    block: ReturnType<typeof ssz.gloas.BeaconBlock.defaultValue>;
  } {
    const slot = 1;
    const gloasConfig = createChainForkConfig({
      ...mainnetConfig,
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
    });
    const clock = new ClockMock();
    const dutiesService = new BlockDutiesService(
      gloasConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      null
    );
    const blockService = new BlockProposingService(
      gloasConfig,
      loggerVc,
      api,
      clock,
      validatorStore,
      dutiesService,
      null,
      {
        broadcastValidation: routes.beacon.BroadcastValidation.gossip,
        blindedLocal: false,
        payloadLocal: true,
        ...opts,
      }
    );

    const block = ssz.gloas.BeaconBlock.defaultValue();
    block.slot = slot;
    block.body.signedExecutionPayloadBid.message.builderIndex = BUILDER_INDEX_SELF_BUILD;
    const envelope = ssz.gloas.ExecutionPayloadEnvelope.defaultValue();
    const {signature} = ssz.gloas.SignedBeaconBlock.defaultValue();

    validatorStore.signRandao.mockResolvedValue(block.body.randaoReveal);
    validatorStore.signBlock.mockImplementation(
      async (_pubkey, signableBlock) => ({message: signableBlock, signature}) as SignedBeaconBlock
    );
    validatorStore.signExecutionPayloadEnvelope.mockResolvedValue({message: envelope, signature});
    validatorStore.getBuilderSelectionParams.mockReturnValue({
      selection: routes.validator.BuilderSelection.ExecutionOnly,
      boostFactor: BigInt(0),
    });
    validatorStore.getBuilderMinBid.mockReturnValue(0n);
    validatorStore.getResolvedBuilderEntries.mockReturnValue([]);
    validatorStore.getGraffiti.mockReturnValue("deathstar");
    validatorStore.getFeeRecipient.mockReturnValue("0x00");
    api.validator.produceBlockV4.mockResolvedValue(
      mockApiResponse({
        data: block,
        meta: {
          version: ForkName.gloas,
          executionPayloadValue: BigInt(0),
          consensusBlockValue: BigInt(0),
          executionPayloadIncluded: false,
        },
      })
    );
    api.validator.getExecutionPayloadEnvelope.mockResolvedValue(
      mockApiResponse({data: envelope, meta: {version: ForkName.gloas}})
    );
    api.beacon.publishBlockV2.mockResolvedValue(mockApiResponse({}));
    api.beacon.publishExecutionPayloadEnvelope.mockResolvedValue(mockApiResponse({}));

    return {blockService, clock, block};
  }

  it("Should produce, sign, and publish a block", async () => {
    // Reply with some duties
    const slot = 0; // genesisTime is right now, so test with slot = currentSlot
    api.validator.getProposerDuties.mockResolvedValue(
      mockApiResponse({
        data: [{slot, validatorIndex: 0, pubkey: pubkeys[0]}],
        meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false},
      })
    );

    const clock = new ClockMock();
    const dutiesService = new BlockDutiesService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      null
    );
    const blockService = new BlockProposingService(config, loggerVc, api, clock, validatorStore, dutiesService, null, {
      broadcastValidation: routes.beacon.BroadcastValidation.consensus,
      blindedLocal: false,
      payloadLocal: false,
    });

    const signedBlock = ssz.phase0.SignedBeaconBlock.defaultValue();
    validatorStore.signRandao.mockResolvedValue(signedBlock.message.body.randaoReveal);
    validatorStore.signBlock.mockResolvedValue(signedBlock);
    validatorStore.getBuilderSelectionParams.mockReturnValue({
      selection: routes.validator.BuilderSelection.MaxProfit,
      boostFactor: BigInt(100),
    });
    validatorStore.getGraffiti.mockReturnValue("aaaa");
    validatorStore.getFeeRecipient.mockReturnValue("0x00");
    validatorStore.strictFeeRecipientCheck.mockReturnValue(false);

    api.validator.produceBlockV3.mockResolvedValue(
      mockApiResponse({
        data: {block: signedBlock.message},
        meta: {
          version: ForkName.bellatrix,
          executionPayloadValue: BigInt(1),
          consensusBlockValue: BigInt(1),
          executionPayloadBlinded: false,
          executionPayloadSource: ProducedBlockSource.engine,
        },
      })
    );
    api.beacon.publishBlockV2.mockResolvedValue(mockApiResponse({}));

    // Trigger block production for slot 1
    const notifyBlockProductionFn = blockService["dutiesService"]["notifyBlockProductionFn"];
    notifyBlockProductionFn(1, [pubkeys[0]]);

    // Resolve all promises
    await sleep(20, controller.signal);

    expect(validatorStore.signBlock).toHaveBeenCalledOnce();
    expect(validatorStore.signBlock.mock.calls[0][1]).toBe(signedBlock.message);
    // Must have submitted the block received on signBlock()
    expect(api.beacon.publishBlockV2).toHaveBeenCalledOnce();
    expect(api.beacon.publishBlockV2.mock.calls[0]).toEqual([
      {signedBlockContents: {signedBlock}, broadcastValidation: routes.beacon.BroadcastValidation.consensus},
    ]);

    // ProduceBlockV3 is called with all correct arguments
    expect(api.validator.produceBlockV3.mock.calls[0]).toEqual([
      {
        slot: 1,
        randaoReveal: signedBlock.message.body.randaoReveal,
        graffiti: "aaaa",
        skipRandaoVerification: false,
        feeRecipient: "0x00",
        builderSelection: routes.validator.BuilderSelection.MaxProfit,
        strictFeeRecipientCheck: false,
        blindedLocal: false,
        builderBoostFactor: BigInt(100),
      },
    ]);
  });

  it("Should produce, sign, and publish a blinded block", async () => {
    // Reply with some duties
    const slot = 0; // genesisTime is right now, so test with slot = currentSlot
    api.validator.getProposerDuties.mockResolvedValue(
      mockApiResponse({
        data: [{slot, validatorIndex: 0, pubkey: pubkeys[0]}],
        meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false},
      })
    );

    const clock = new ClockMock();
    const dutiesService = new BlockDutiesService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      null
    );
    const blockService = new BlockProposingService(config, loggerVc, api, clock, validatorStore, dutiesService, null, {
      broadcastValidation: routes.beacon.BroadcastValidation.consensus,
      blindedLocal: true,
      payloadLocal: false,
    });

    const signedBlock = ssz.bellatrix.SignedBlindedBeaconBlock.defaultValue();
    validatorStore.signRandao.mockResolvedValue(signedBlock.message.body.randaoReveal);
    validatorStore.signBlock.mockResolvedValue(signedBlock);
    api.validator.produceBlockV3.mockResolvedValue(
      mockApiResponse({
        data: signedBlock.message,
        meta: {
          version: ForkName.bellatrix,
          executionPayloadValue: BigInt(1),
          consensusBlockValue: BigInt(1),
          executionPayloadBlinded: true,
          executionPayloadSource: ProducedBlockSource.engine,
        },
      })
    );
    api.beacon.publishBlindedBlockV2.mockResolvedValue(mockApiResponse({}));

    // Trigger block production for slot 1
    const notifyBlockProductionFn = blockService["dutiesService"]["notifyBlockProductionFn"];
    notifyBlockProductionFn(1, [pubkeys[0]]);

    // Resolve all promises
    await sleep(20, controller.signal);

    expect(validatorStore.signBlock).toHaveBeenCalledOnce();
    expect(validatorStore.signBlock.mock.calls[0][1]).toBe(signedBlock.message);
    // Must have submitted the block received on signBlock()
    expect(api.beacon.publishBlindedBlockV2).toHaveBeenCalledOnce();
    expect(api.beacon.publishBlindedBlockV2.mock.calls[0]).toEqual([
      {signedBlindedBlock: signedBlock, broadcastValidation: routes.beacon.BroadcastValidation.consensus},
    ]);
  });

  it("Should split the network with a self-built canonical block and a builder-block minority", async () => {
    const slot = 1;
    const config = createChainForkConfig({
      ...mainnetConfig,
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
    });
    const clock = new ClockMock();
    const dutiesService = new BlockDutiesService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      null
    );
    const blockService = new BlockProposingService(config, loggerVc, api, clock, validatorStore, dutiesService, null, {
      broadcastValidation: routes.beacon.BroadcastValidation.gossip,
      blindedLocal: false,
      payloadLocal: true,
      adversarialEquivocateBlockProposal: true,
    });

    const builderBlock = ssz.gloas.BeaconBlock.defaultValue();
    builderBlock.slot = slot;
    builderBlock.body.signedExecutionPayloadBid.message.builderIndex = 42;
    const selfBuildBlock = ssz.gloas.BeaconBlock.clone(builderBlock);
    selfBuildBlock.body.signedExecutionPayloadBid.message.builderIndex = BUILDER_INDEX_SELF_BUILD;
    const {signature} = ssz.gloas.SignedBeaconBlock.defaultValue();

    validatorStore.signRandao.mockResolvedValue(builderBlock.body.randaoReveal);
    validatorStore.signBlock.mockImplementation(
      async (_pubkey, signableBlock) => ({message: signableBlock, signature}) as SignedBeaconBlock
    );
    validatorStore.signBlockForEquivocation.mockImplementation(
      async (_pubkey, conflictingBlock) => ({message: conflictingBlock, signature}) as SignedBeaconBlock
    );
    validatorStore.getBuilderSelectionParams.mockReturnValue({
      selection: routes.validator.BuilderSelection.MaxProfit,
      boostFactor: BigInt(100),
    });
    validatorStore.getBuilderMinBid.mockReturnValue(0n);
    validatorStore.getResolvedBuilderEntries.mockReturnValue([]);
    validatorStore.getGraffiti.mockReturnValue("deathstar");
    validatorStore.getFeeRecipient.mockReturnValue("0x00");
    validatorStore.strictFeeRecipientCheck.mockReturnValue(false);

    const envelope = ssz.gloas.ExecutionPayloadEnvelope.defaultValue();
    const signedEnvelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
    signedEnvelope.message = envelope;
    validatorStore.signExecutionPayloadEnvelope.mockResolvedValue(signedEnvelope);
    api.validator.getExecutionPayloadEnvelope.mockResolvedValue(
      mockApiResponse({data: envelope, meta: {version: ForkName.gloas}})
    );
    api.beacon.publishExecutionPayloadEnvelope.mockResolvedValue(mockApiResponse({}));

    api.validator.produceBlockV4
      .mockResolvedValueOnce(
        mockApiResponse({
          data: builderBlock,
          meta: {
            version: ForkName.gloas,
            executionPayloadValue: BigInt(1),
            consensusBlockValue: BigInt(0),
            executionPayloadIncluded: false,
          },
        })
      )
      .mockResolvedValueOnce(
        mockApiResponse({
          data: selfBuildBlock,
          meta: {
            version: ForkName.gloas,
            executionPayloadValue: BigInt(0),
            consensusBlockValue: BigInt(0),
            executionPayloadIncluded: false,
          },
        })
      );
    api.beacon.publishBlockV2.mockResolvedValue(mockApiResponse({}));
    api.lodestar.publishBlockEquivocation.mockResolvedValue(mockApiResponse({}));

    await blockService["createAndPublishBlockGloas"](pubkeys[0], slot);

    // Produced the builder block, then a self-built sibling on the same parent with a zero boost factor
    expect(api.validator.produceBlockV4).toHaveBeenCalledTimes(2);
    expect(api.validator.produceBlockV4).toHaveBeenNthCalledWith(2, {
      slot,
      randaoReveal: builderBlock.body.randaoReveal,
      graffiti: "deathstar",
      feeRecipient: "0x00",
      strictFeeRecipientCheck: false,
      includePayload: false,
      builderConfig: {minBid: 0n, builderBoostFactor: 0n, builders: []},
    });

    // The equivocation goes through the single split route, not the normal flood publish
    expect(api.beacon.publishBlockV2).not.toHaveBeenCalled();
    expect(api.lodestar.publishBlockEquivocation).toHaveBeenCalledOnce();
    expect(validatorStore.signBlock).toHaveBeenCalledWith(pubkeys[0], selfBuildBlock, slot, loggerVc);

    // The self-built block is the canonical (majority) block, the builder block the minority, signed without
    // slashing protection, sized by builderPeersBps
    const [equivocationArgs] = api.lodestar.publishBlockEquivocation.mock.calls[0];
    expect(equivocationArgs.selfBuiltBlock.message).toEqual(selfBuildBlock);
    expect(equivocationArgs.builderBlock.message).toEqual(builderBlock);
    expect(equivocationArgs.builderPeersBps).toBe(4000);
    expect(validatorStore.signBlockForEquivocation).toHaveBeenCalledWith(pubkeys[0], builderBlock, slot, loggerVc);
    expect(config.getForkTypes(slot).BeaconBlock.hashTreeRoot(equivocationArgs.selfBuiltBlock.message)).not.toEqual(
      config.getForkTypes(slot).BeaconBlock.hashTreeRoot(builderBlock)
    );

    // The canonical self-built block reveals its own execution payload envelope
    expect(api.beacon.publishExecutionPayloadEnvelope).toHaveBeenCalledOnce();

    // A self-build proposal does not equivocate: no sibling produced, normal flood publish, no split route
    api.validator.produceBlockV4.mockReset();
    api.beacon.publishBlockV2.mockClear();
    api.lodestar.publishBlockEquivocation.mockClear();
    validatorStore.signBlockForEquivocation.mockClear();
    api.beacon.publishExecutionPayloadEnvelope.mockClear();
    api.validator.produceBlockV4.mockResolvedValue(
      mockApiResponse({
        data: selfBuildBlock,
        meta: {
          version: ForkName.gloas,
          executionPayloadValue: BigInt(1),
          consensusBlockValue: BigInt(0),
          executionPayloadIncluded: false,
        },
      })
    );

    await blockService["createAndPublishBlockGloas"](pubkeys[0], slot);
    expect(api.validator.produceBlockV4).toHaveBeenCalledOnce();
    expect(api.beacon.publishBlockV2).toHaveBeenCalledOnce();
    expect(api.lodestar.publishBlockEquivocation).not.toHaveBeenCalled();
    expect(validatorStore.signBlockForEquivocation).not.toHaveBeenCalled();
    expect(api.beacon.publishExecutionPayloadEnvelope).toHaveBeenCalledOnce();
  });

  it.each([
    {revealSiblingPayloads: false, revealedPayloads: 1},
    {revealSiblingPayloads: true, revealedPayloads: 3},
  ])(
    "Should add self-built siblings with a distinct graffiti up to the equivocation block count, reveal sibling payloads $revealSiblingPayloads",
    async ({revealSiblingPayloads, revealedPayloads}) => {
      const slot = 1;
      const config = createChainForkConfig({
        ...mainnetConfig,
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
        GLOAS_FORK_EPOCH: 0,
      });
      const clock = new ClockMock();
      const dutiesService = new BlockDutiesService(
        config,
        loggerVc,
        api,
        clock,
        validatorStore,
        chainHeaderTracker,
        null
      );
      const blockService = new BlockProposingService(
        config,
        loggerVc,
        api,
        clock,
        validatorStore,
        dutiesService,
        null,
        {
          broadcastValidation: routes.beacon.BroadcastValidation.gossip,
          blindedLocal: false,
          payloadLocal: true,
          adversarialEquivocateBlockProposal: true,
          adversarialEquivocateBlockCount: 4,
          adversarialEquivocateRevealSiblingPayloads: revealSiblingPayloads,
        }
      );

      const builderBlock = ssz.gloas.BeaconBlock.defaultValue();
      builderBlock.slot = slot;
      builderBlock.body.signedExecutionPayloadBid.message.builderIndex = 42;
      const {signature} = ssz.gloas.SignedBeaconBlock.defaultValue();

      validatorStore.signRandao.mockResolvedValue(builderBlock.body.randaoReveal);
      validatorStore.signBlock.mockImplementation(
        async (_pubkey, signableBlock) => ({message: signableBlock, signature}) as SignedBeaconBlock
      );
      validatorStore.signBlockForEquivocation.mockImplementation(
        async (_pubkey, conflictingBlock) => ({message: conflictingBlock, signature}) as SignedBeaconBlock
      );
      validatorStore.getBuilderSelectionParams.mockReturnValue({
        selection: routes.validator.BuilderSelection.MaxProfit,
        boostFactor: BigInt(100),
      });
      validatorStore.getBuilderMinBid.mockReturnValue(0n);
      validatorStore.getResolvedBuilderEntries.mockReturnValue([]);
      validatorStore.getGraffiti.mockReturnValue("deathstar");
      validatorStore.getFeeRecipient.mockReturnValue("0x00");
      validatorStore.strictFeeRecipientCheck.mockReturnValue(false);

      const envelope = ssz.gloas.ExecutionPayloadEnvelope.defaultValue();
      validatorStore.signExecutionPayloadEnvelope.mockResolvedValue({message: envelope, signature});
      api.validator.getExecutionPayloadEnvelope.mockResolvedValue(
        mockApiResponse({data: envelope, meta: {version: ForkName.gloas}})
      );
      api.validator.getExecutionPayloadEnvelope.mockClear();
      api.beacon.publishExecutionPayloadEnvelope.mockClear();
      api.beacon.publishExecutionPayloadEnvelope.mockResolvedValue(mockApiResponse({}));
      api.lodestar.publishBlockEquivocation.mockClear();
      api.lodestar.publishBlockEquivocation.mockResolvedValue(mockApiResponse({}));
      validatorStore.signBlock.mockClear();
      validatorStore.signBlockForEquivocation.mockClear();

      // The first request selects the builder bid, every later one is a self-build that carries the requested graffiti
      api.validator.produceBlockV4.mockReset();
      api.validator.produceBlockV4.mockImplementation(async ({graffiti}) => {
        const block = ssz.gloas.BeaconBlock.clone(builderBlock);
        if (api.validator.produceBlockV4.mock.calls.length > 1) {
          block.body.signedExecutionPayloadBid.message.builderIndex = BUILDER_INDEX_SELF_BUILD;
          block.body.graffiti = Buffer.concat([Buffer.from(graffiti ?? ""), Buffer.alloc(32)], 32);
        }
        return mockApiResponse({
          data: block,
          meta: {
            version: ForkName.gloas,
            executionPayloadValue: BigInt(1),
            consensusBlockValue: BigInt(0),
            executionPayloadIncluded: false,
          },
        });
      });

      await blockService["createAndPublishBlockGloas"](pubkeys[0], slot);

      expect(api.validator.produceBlockV4.mock.calls.map(([args]) => args.graffiti)).toEqual([
        "deathstar",
        "deathstar",
        "#3 deathstar",
        "#4 deathstar",
      ]);

      // Only the canonical self-built block goes through slashing protection
      expect(validatorStore.signBlock).toHaveBeenCalledOnce();
      expect(validatorStore.signBlockForEquivocation).toHaveBeenCalledTimes(3);

      expect(api.lodestar.publishBlockEquivocation).toHaveBeenCalledOnce();
      const [{selfBuiltBlock, builderBlock: publishedBuilderBlock, extraBlocks, importExtraBlocks}] =
        api.lodestar.publishBlockEquivocation.mock.calls[0];
      expect(importExtraBlocks).toBe(revealSiblingPayloads);
      expect(ssz.gloas.BeaconBlock.equals(publishedBuilderBlock.message as typeof builderBlock, builderBlock)).toBe(
        true
      );
      const blockRoots = [selfBuiltBlock, publishedBuilderBlock, ...(extraBlocks ?? [])].map((signedBlock) =>
        toHexString(config.getForkTypes(slot).BeaconBlock.hashTreeRoot(signedBlock.message))
      );
      expect(new Set(blockRoots).size).toBe(4);

      // The self-built block reveals its payload first, the builder block never does
      const [selfBuiltBlockRoot, , ...siblingBlockRoots] = blockRoots;
      expect(
        api.validator.getExecutionPayloadEnvelope.mock.calls.map(([args]) => toHexString(args.beaconBlockRoot))
      ).toEqual(revealSiblingPayloads ? [selfBuiltBlockRoot, ...siblingBlockRoots] : [selfBuiltBlockRoot]);
      expect(api.beacon.publishExecutionPayloadEnvelope).toHaveBeenCalledTimes(revealedPayloads);
    }
  );

  it("Should publish a self-built beacon block without revealing its execution payload", async () => {
    const slot = 1;
    const {blockService} = setupGloasSelfBuild({adversarialWithholdExecutionPayload: true});

    await blockService["createAndPublishBlockGloas"](pubkeys[0], slot);

    expect(api.beacon.publishBlockV2).toHaveBeenCalledOnce();
    expect(api.validator.getExecutionPayloadEnvelope).not.toHaveBeenCalled();
    expect(validatorStore.signExecutionPayloadEnvelope).not.toHaveBeenCalled();
    expect(api.beacon.publishExecutionPayloadEnvelope).not.toHaveBeenCalled();
  });

  it("Should publish a self-built execution payload at the configured point in the slot", async () => {
    vi.useFakeTimers();
    try {
      const slot = 1;
      const delayBps = 8000;
      const {blockService, clock} = setupGloasSelfBuild({
        adversarialDelayExecutionPayload: true,
        adversarialDelayExecutionPayloadBps: delayBps,
      });
      const targetMs = config.getSlotComponentDurationMs(config.getForkName(slot), delayBps);
      vi.spyOn(clock, "msFromSlot").mockReturnValue(targetMs - 1000);

      const proposal = blockService["createAndPublishBlockGloas"](pubkeys[0], slot);
      await vi.advanceTimersByTimeAsync(999);

      expect(api.beacon.publishBlockV2).toHaveBeenCalledOnce();
      expect(api.beacon.publishExecutionPayloadEnvelope).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await proposal;

      expect(api.validator.getExecutionPayloadEnvelope).toHaveBeenCalledOnce();
      expect(api.beacon.publishExecutionPayloadEnvelope).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([ForkName.gloas, ForkName.heze] as const)("checks fee recipient for a %s block", async (fork) => {
    const config = createChainForkConfig({
      ...mainnetConfig,
      GLOAS_FORK_EPOCH: 0,
      HEZE_FORK_EPOCH: fork === ForkName.heze ? 0 : Infinity,
    });
    const slot = 0;
    api.validator.getProposerDuties.mockResolvedValue(
      mockApiResponse({
        data: [{slot, validatorIndex: 0, pubkey: pubkeys[0]}],
        meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false},
      })
    );

    const clock = new ClockMock();
    const dutiesService = new BlockDutiesService(
      config,
      loggerVc,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      null
    );
    const blockService = new BlockProposingService(config, loggerVc, api, clock, validatorStore, dutiesService, null, {
      broadcastValidation: routes.beacon.BroadcastValidation.consensus,
      blindedLocal: false,
      payloadLocal: false,
    });

    const signedBlock = ssz[fork].SignedBeaconBlock.defaultValue();
    signedBlock.message.body.signedExecutionPayloadBid.message.builderIndex = 1;
    const feeRecipient = "0xcccccccccccccccccccccccccccccccccccccccc";
    signedBlock.message.body.signedExecutionPayloadBid.message.feeRecipient = fromHex(feeRecipient);
    validatorStore.signRandao.mockResolvedValue(signedBlock.message.body.randaoReveal);
    validatorStore.signBlock.mockResolvedValue(signedBlock);
    validatorStore.getBuilderSelectionParams.mockReturnValue({
      selection: routes.validator.BuilderSelection.ExecutionAlways,
      boostFactor: BigInt(0),
    });
    validatorStore.getBuilderMinBid.mockReturnValue(0n);
    validatorStore.getResolvedBuilderEntries.mockReturnValue([]);
    validatorStore.getGraffiti.mockReturnValue("aaaa");
    validatorStore.getFeeRecipient.mockReturnValue(feeRecipient);
    validatorStore.strictFeeRecipientCheck.mockReturnValue(true);
    validatorStore.shouldCheckFeeRecipient.mockReturnValue(true);

    api.validator.produceBlockV4.mockResolvedValue(
      mockApiResponse({
        data: signedBlock.message,
        meta: {
          version: fork,
          executionPayloadValue: BigInt(1),
          consensusBlockValue: BigInt(1),
          executionPayloadIncluded: false,
        },
      })
    );
    api.beacon.publishBlockV2.mockResolvedValue(mockApiResponse({}));

    const notifyBlockProductionFn = blockService["dutiesService"]["notifyBlockProductionFn"];
    notifyBlockProductionFn(1, [pubkeys[0]]);
    await sleep(20, controller.signal);

    expect(validatorStore.signBlock).toHaveBeenCalledOnce();
    expect(validatorStore.signBlock.mock.calls[0][1]).toBe(signedBlock.message);
    expect(api.beacon.publishBlockV2).toHaveBeenCalledOnce();
    expect(api.beacon.publishBlockV2.mock.calls[0][0]).toMatchObject({signedBlockContents: {signedBlock}});
    expect(api.validator.produceBlockV4).toHaveBeenCalledWith({
      slot: 1,
      randaoReveal: signedBlock.message.body.randaoReveal,
      graffiti: "aaaa",
      feeRecipient,
      strictFeeRecipientCheck: true,
      includePayload: true,
      builderConfig: {minBid: 0n, builderBoostFactor: 0n, builders: []},
    });
  });

  it.each([
    {builderIndex: 1, published: false},
    {builderIndex: BUILDER_INDEX_SELF_BUILD, published: true},
  ])(
    "Should not use builder bids when producing a Gloas block with executiononly builderIndex=$builderIndex",
    async ({builderIndex, published}) => {
      const gloasConfig = createChainForkConfig({...mainnetConfig, GLOAS_FORK_EPOCH: 0});
      api.validator.getProposerDuties.mockResolvedValue(
        mockApiResponse({
          data: [{slot: 0, validatorIndex: 0, pubkey: pubkeys[0]}],
          meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false},
        })
      );

      const clock = new ClockMock();
      const dutiesService = new BlockDutiesService(
        gloasConfig,
        loggerVc,
        api,
        clock,
        validatorStore,
        chainHeaderTracker,
        null
      );
      const blockService = new BlockProposingService(
        gloasConfig,
        loggerVc,
        api,
        clock,
        validatorStore,
        dutiesService,
        null,
        {
          broadcastValidation: routes.beacon.BroadcastValidation.consensus,
          blindedLocal: false,
          payloadLocal: false,
        }
      );

      const signedBlock = ssz.gloas.SignedBeaconBlock.defaultValue();
      signedBlock.message.body.signedExecutionPayloadBid.message.builderIndex = builderIndex;
      const feeRecipient = "0xcccccccccccccccccccccccccccccccccccccccc";
      validatorStore.signRandao.mockResolvedValue(signedBlock.message.body.randaoReveal);
      validatorStore.signBlock.mockResolvedValue(signedBlock);
      validatorStore.getBuilderSelectionParams.mockReturnValue({
        selection: routes.validator.BuilderSelection.ExecutionOnly,
        boostFactor: BigInt(0),
      });
      validatorStore.getBuilderMinBid.mockReturnValue(0n);
      validatorStore.getGraffiti.mockReturnValue("aaaa");
      validatorStore.getFeeRecipient.mockReturnValue(feeRecipient);
      validatorStore.strictFeeRecipientCheck.mockReturnValue(true);

      api.validator.produceBlockV4.mockResolvedValue(
        mockApiResponse({
          data: signedBlock.message,
          meta: {
            version: ForkName.gloas,
            executionPayloadValue: BigInt(1),
            consensusBlockValue: BigInt(1),
            executionPayloadIncluded: false,
          },
        })
      );

      api.beacon.publishBlockV2.mockResolvedValue(mockApiResponse({}));

      const notifyBlockProductionFn = blockService["dutiesService"]["notifyBlockProductionFn"];
      notifyBlockProductionFn(1, [pubkeys[0]]);
      await sleep(20, controller.signal);

      expect(validatorStore.getResolvedBuilderEntries).not.toHaveBeenCalled();
      expect(api.validator.produceBlockV4).toHaveBeenCalledWith({
        slot: 1,
        randaoReveal: signedBlock.message.body.randaoReveal,
        graffiti: "aaaa",
        feeRecipient,
        strictFeeRecipientCheck: true,
        includePayload: true,
        builderConfig: {minBid: 2n ** 64n - 1n, builderBoostFactor: 0n, builders: []},
      });
      expect(validatorStore.signBlock).toHaveBeenCalledTimes(published ? 1 : 0);
      expect(api.beacon.publishBlockV2).toHaveBeenCalledTimes(published ? 1 : 0);
    }
  );

  describe("fee recipient check", () => {
    const feeRecipient = `0x${"CC".repeat(20)}`;
    const otherFeeRecipient = `0x${"dd".repeat(20)}`;
    const bellatrixConfig = createChainForkConfig({...mainnetConfig, ALTAIR_FORK_EPOCH: 0, BELLATRIX_FORK_EPOCH: 0});
    const gloasConfig = createChainForkConfig({...mainnetConfig, GLOAS_FORK_EPOCH: 0});
    const meta = {executionPayloadValue: 1n, consensusBlockValue: 1n};

    beforeEach(() => {
      validatorStore.signRandao.mockResolvedValue(ssz.phase0.BeaconBlockBody.defaultValue().randaoReveal);
      validatorStore.getBuilderSelectionParams.mockReturnValue({
        selection: routes.validator.BuilderSelection.MaxProfit,
        boostFactor: 100n,
      });
      validatorStore.getBuilderMinBid.mockReturnValue(0n);
      validatorStore.getResolvedBuilderEntries.mockReturnValue([]);
      validatorStore.getFeeRecipient.mockReturnValue(feeRecipient);
      validatorStore.strictFeeRecipientCheck.mockReturnValue(false);
      validatorStore.shouldCheckFeeRecipient.mockReturnValue(true);
      api.beacon.publishBlockV2.mockResolvedValue(mockApiResponse({}));
      api.beacon.publishBlindedBlockV2.mockResolvedValue(mockApiResponse({}));
      api.beacon.publishExecutionPayloadEnvelope.mockResolvedValue(mockApiResponse({}));
    });

    async function propose(forkConfig: ChainForkConfig, blindedLocal = false, payloadLocal = false): Promise<void> {
      const clock = new ClockMock();
      const duties = new BlockDutiesService(forkConfig, loggerVc, api, clock, validatorStore, chainHeaderTracker, null);
      const service = new BlockProposingService(forkConfig, loggerVc, api, clock, validatorStore, duties, null, {
        broadcastValidation: routes.beacon.BroadcastValidation.consensus,
        blindedLocal,
        payloadLocal,
      });
      service["dutiesService"]["notifyBlockProductionFn"](1, [pubkeys[0]]);
      await sleep(20, controller.signal);
    }

    it.each([
      {source: ProducedBlockSource.engine, blinded: false, recipient: otherFeeRecipient, signed: false},
      {source: ProducedBlockSource.engine, blinded: true, recipient: otherFeeRecipient, signed: false},
      {source: ProducedBlockSource.builder, blinded: true, recipient: otherFeeRecipient, signed: true},
      {source: ProducedBlockSource.engine, blinded: false, recipient: feeRecipient, signed: true},
      {source: ProducedBlockSource.engine, blinded: true, recipient: feeRecipient, signed: true},
    ])("pre-gloas source=$source blinded=$blinded signed=$signed", async ({source, blinded, recipient, signed}) => {
      const block = ssz.bellatrix.BeaconBlock.defaultValue();
      block.body.executionPayload.feeRecipient = fromHex(recipient);
      const blindedBlock = ssz.bellatrix.BlindedBeaconBlock.defaultValue();
      blindedBlock.body.executionPayloadHeader.feeRecipient = fromHex(recipient);
      validatorStore.signBlock.mockResolvedValue(ssz.bellatrix.SignedBeaconBlock.defaultValue());
      api.validator.produceBlockV3.mockResolvedValue(
        mockApiResponse({
          data: blinded ? blindedBlock : {block},
          meta: {
            ...meta,
            version: ForkName.bellatrix,
            executionPayloadBlinded: blinded,
            executionPayloadSource: source,
          },
        })
      );

      await propose(bellatrixConfig, blinded);

      expect(validatorStore.signBlock).toHaveBeenCalledTimes(signed ? 1 : 0);
    });

    it.each([
      {strict: false, check: false, signed: true},
      {strict: false, check: true, signed: false},
      {strict: true, check: true, signed: false},
    ])("pre-gloas mismatch strict=$strict check=$check signed=$signed", async ({strict, check, signed}) => {
      validatorStore.strictFeeRecipientCheck.mockReturnValue(strict);
      validatorStore.shouldCheckFeeRecipient.mockReturnValue(check);
      const block = ssz.bellatrix.BeaconBlock.defaultValue();
      block.body.executionPayload.feeRecipient = fromHex(otherFeeRecipient);
      validatorStore.signBlock.mockResolvedValue(ssz.bellatrix.SignedBeaconBlock.defaultValue());
      api.validator.produceBlockV3.mockResolvedValue(
        mockApiResponse({
          data: {block},
          meta: {
            ...meta,
            version: ForkName.bellatrix,
            executionPayloadBlinded: false,
            executionPayloadSource: ProducedBlockSource.engine,
          },
        })
      );

      await propose(bellatrixConfig);

      expect(api.validator.produceBlockV3.mock.calls[0][0].strictFeeRecipientCheck).toBe(strict);
      expect(validatorStore.signBlock).toHaveBeenCalledTimes(signed ? 1 : 0);
    });

    it.each([
      {check: true, signed: false},
      {check: false, signed: true},
    ])("gloas builder bid paying another recipient check=$check signed=$signed", async ({check, signed}) => {
      validatorStore.shouldCheckFeeRecipient.mockReturnValue(check);
      const block = ssz.gloas.BeaconBlock.defaultValue();
      block.body.signedExecutionPayloadBid.message.builderIndex = 1;
      block.body.signedExecutionPayloadBid.message.feeRecipient = fromHex(otherFeeRecipient);
      validatorStore.signBlock.mockResolvedValue(ssz.gloas.SignedBeaconBlock.defaultValue());
      api.validator.produceBlockV4.mockResolvedValue(
        mockApiResponse({data: block, meta: {...meta, version: ForkName.gloas, executionPayloadIncluded: false}})
      );

      await propose(gloasConfig);

      expect(validatorStore.signBlock).toHaveBeenCalledTimes(signed ? 1 : 0);
    });

    it.each([
      {payloadLocal: false, check: true, recipient: otherFeeRecipient, envelopeSigned: false},
      {payloadLocal: true, check: true, recipient: otherFeeRecipient, envelopeSigned: false},
      {payloadLocal: false, check: true, recipient: feeRecipient, envelopeSigned: true},
      {payloadLocal: true, check: true, recipient: feeRecipient, envelopeSigned: true},
      {payloadLocal: false, check: false, recipient: otherFeeRecipient, envelopeSigned: true},
      {payloadLocal: true, check: false, recipient: otherFeeRecipient, envelopeSigned: true},
    ])(
      "gloas self-build payloadLocal=$payloadLocal check=$check envelopeSigned=$envelopeSigned",
      async ({payloadLocal, check, recipient, envelopeSigned}) => {
        validatorStore.shouldCheckFeeRecipient.mockReturnValue(check);
        const block = ssz.gloas.BeaconBlock.defaultValue();
        block.body.signedExecutionPayloadBid.message.builderIndex = BUILDER_INDEX_SELF_BUILD;
        const executionPayloadEnvelope = ssz.gloas.ExecutionPayloadEnvelope.defaultValue();
        executionPayloadEnvelope.payload.feeRecipient = fromHex(recipient);
        validatorStore.signBlock.mockResolvedValue(ssz.gloas.SignedBeaconBlock.defaultValue());
        validatorStore.signExecutionPayloadEnvelope.mockResolvedValue(
          ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue()
        );
        api.validator.produceBlockV4.mockResolvedValue(
          mockApiResponse({
            data: payloadLocal ? block : {block, executionPayloadEnvelope, kzgProofs: [], blobs: []},
            meta: {...meta, version: ForkName.gloas, executionPayloadIncluded: !payloadLocal},
          })
        );
        api.validator.getExecutionPayloadEnvelope.mockResolvedValue(
          mockApiResponse({data: executionPayloadEnvelope, meta: {version: ForkName.gloas}})
        );

        await propose(gloasConfig, false, payloadLocal);

        expect(api.beacon.publishBlockV2).toHaveBeenCalledOnce();
        expect(validatorStore.signExecutionPayloadEnvelope).toHaveBeenCalledTimes(envelopeSigned ? 1 : 0);
      }
    );
  });
});
