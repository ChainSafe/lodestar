import {Mocked, afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {toHexString} from "@chainsafe/ssz";
import {routes} from "@lodestar/api";
import {createChainForkConfig} from "@lodestar/config";
import {config as mainnetConfig} from "@lodestar/config/default";
import {SecretKey} from "@lodestar/native/blst";
import {BUILDER_INDEX_SELF_BUILD, ForkName} from "@lodestar/params";
import {ProducedBlockSource, isBlindedSignedBeaconBlock, ssz} from "@lodestar/types";
import {sleep} from "@lodestar/utils";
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
  const feeRecipient = "0xCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCc";
  const recipientBytes = Buffer.alloc(20, 0xcc);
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
    vi.spyOn(validatorStore, "getBuilderSelectionParams");
    vi.spyOn(validatorStore, "getBuilderMinBid");
    vi.spyOn(validatorStore, "getResolvedBuilderEntries");
    vi.spyOn(validatorStore, "getGraffiti");
    vi.spyOn(validatorStore, "getFeeRecipient");
    vi.spyOn(validatorStore, "strictFeeRecipientCheck");

    validatorStore.votingPubkeys.mockReturnValue(pubkeys.map(toHexString));
  });
  afterEach(() => controller.abort());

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

  it.each([
    {blinded: false, source: ProducedBlockSource.engine, matches: false, strict: true, published: false},
    {blinded: false, source: ProducedBlockSource.engine, matches: true, strict: true, published: true},
    {blinded: false, source: ProducedBlockSource.builder, matches: false, strict: true, published: false},
    {blinded: false, source: ProducedBlockSource.engine, matches: false, strict: false, published: true},
    {blinded: true, source: ProducedBlockSource.engine, matches: false, strict: true, published: false},
    {blinded: true, source: ProducedBlockSource.engine, matches: true, strict: true, published: true},
    {blinded: true, source: ProducedBlockSource.builder, matches: false, strict: true, published: true},
  ])(
    "checks V3 fee recipient blinded=$blinded source=$source matches=$matches strict=$strict",
    async ({blinded, source, matches, strict, published}) => {
      const config = createChainForkConfig({...mainnetConfig, ALTAIR_FORK_EPOCH: 0, BELLATRIX_FORK_EPOCH: 0});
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
          broadcastValidation: routes.beacon.BroadcastValidation.consensus,
          blindedLocal: true,
          payloadLocal: false,
        }
      );

      const signedBlock = blinded
        ? ssz.bellatrix.SignedBlindedBeaconBlock.defaultValue()
        : ssz.bellatrix.SignedBeaconBlock.defaultValue();
      const body = signedBlock.message.body;
      const payload = "executionPayloadHeader" in body ? body.executionPayloadHeader : body.executionPayload;
      if (matches) payload.feeRecipient = recipientBytes;
      validatorStore.signRandao.mockResolvedValue(body.randaoReveal);
      validatorStore.signBlock.mockResolvedValue(signedBlock);
      validatorStore.getBuilderSelectionParams.mockReturnValue({
        selection: routes.validator.BuilderSelection.MaxProfit,
        boostFactor: 100n,
      });
      validatorStore.getFeeRecipient.mockReturnValue(feeRecipient);
      validatorStore.strictFeeRecipientCheck.mockReturnValue(strict);
      api.validator.produceBlockV3.mockResolvedValue(
        mockApiResponse({
          data: isBlindedSignedBeaconBlock(signedBlock) ? signedBlock.message : {block: signedBlock.message},
          meta: {
            version: ForkName.bellatrix,
            executionPayloadValue: 1n,
            consensusBlockValue: 1n,
            executionPayloadBlinded: blinded,
            executionPayloadSource: source,
          },
        })
      );
      api.beacon.publishBlockV2.mockResolvedValue(mockApiResponse({}));
      api.beacon.publishBlindedBlockV2.mockResolvedValue(mockApiResponse({}));

      blockService["dutiesService"]["notifyBlockProductionFn"](1, [pubkeys[0]]);
      await sleep(20, controller.signal);
      expect(validatorStore.signBlock).toHaveBeenCalledTimes(published ? 1 : 0);
      expect(api.beacon.publishBlindedBlockV2).toHaveBeenCalledTimes(blinded && published ? 1 : 0);
      expect(api.beacon.publishBlockV2).toHaveBeenCalledTimes(!blinded && published ? 1 : 0);
      if (blinded && published) {
        expect(api.beacon.publishBlindedBlockV2).toHaveBeenCalledWith({
          signedBlindedBlock: signedBlock,
          broadcastValidation: routes.beacon.BroadcastValidation.consensus,
        });
      }
    }
  );

  it.each([
    {fork: ForkName.gloas, matches: true, strict: true, published: true},
    {fork: ForkName.gloas, matches: false, strict: true, published: false},
    {fork: ForkName.gloas, matches: false, strict: false, published: true},
    {fork: ForkName.heze, matches: true, strict: true, published: true},
  ] as const)(
    "checks fee recipient for a $fork bid matches=$matches strict=$strict",
    async ({fork, matches, strict, published}) => {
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
      const blockService = new BlockProposingService(
        config,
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

      const signedBlock = ssz[fork].SignedBeaconBlock.defaultValue();
      signedBlock.message.body.signedExecutionPayloadBid.message.builderIndex = 1;
      if (matches) signedBlock.message.body.signedExecutionPayloadBid.message.feeRecipient = recipientBytes;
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
      validatorStore.strictFeeRecipientCheck.mockReturnValue(strict);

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

      expect(validatorStore.signBlock).toHaveBeenCalledTimes(published ? 1 : 0);
      expect(api.beacon.publishBlockV2).toHaveBeenCalledTimes(published ? 1 : 0);
      if (published) {
        expect(validatorStore.signBlock.mock.calls[0][1]).toBe(signedBlock.message);
        expect(api.beacon.publishBlockV2.mock.calls[0][0]).toMatchObject({signedBlockContents: {signedBlock}});
      }
      expect(api.validator.produceBlockV4).toHaveBeenCalledWith({
        slot: 1,
        randaoReveal: signedBlock.message.body.randaoReveal,
        graffiti: "aaaa",
        feeRecipient,
        strictFeeRecipientCheck: strict,
        includePayload: true,
        builderConfig: {minBid: 0n, builderBoostFactor: 0n, builders: []},
      });
    }
  );

  function setupExecutionOnlyProposal(
    builderIndex = BUILDER_INDEX_SELF_BUILD,
    includePayload = false,
    matchingEnvelope = true
  ) {
    const gloasConfig = createChainForkConfig({...mainnetConfig, GLOAS_FORK_EPOCH: 0});
    api.validator.getProposerDuties.mockResolvedValue(
      mockApiResponse({
        data: [{slot: 0, validatorIndex: 0, pubkey: pubkeys[0]}],
        meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false},
      })
    );

    const logger = {...loggerVc, error: vi.fn()};
    const clock = new ClockMock();
    const dutiesService = new BlockDutiesService(
      gloasConfig,
      logger,
      api,
      clock,
      validatorStore,
      chainHeaderTracker,
      null
    );
    const blockService = new BlockProposingService(
      gloasConfig,
      logger,
      api,
      clock,
      validatorStore,
      dutiesService,
      null,
      {
        broadcastValidation: routes.beacon.BroadcastValidation.consensus,
        blindedLocal: false,
        payloadLocal: !includePayload,
      }
    );

    const signedBlock = ssz.gloas.SignedBeaconBlock.defaultValue();
    signedBlock.message.body.signedExecutionPayloadBid.message.builderIndex = builderIndex;
    // Only the envelope recipient earns fees for a zero-value self-build bid.
    if (!matchingEnvelope) signedBlock.message.body.signedExecutionPayloadBid.message.feeRecipient = recipientBytes;
    const contents = ssz.gloas.BlockContents.defaultValue();
    contents.block = signedBlock.message;
    if (matchingEnvelope) contents.executionPayloadEnvelope.payload.feeRecipient = recipientBytes;
    api.validator.getExecutionPayloadEnvelope.mockResolvedValue(
      mockApiResponse({data: contents.executionPayloadEnvelope, meta: {version: ForkName.gloas}})
    );
    validatorStore.signExecutionPayloadEnvelope.mockResolvedValue(
      ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue()
    );
    api.beacon.publishExecutionPayloadEnvelope.mockResolvedValue(mockApiResponse({}));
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
        data: includePayload ? contents : signedBlock.message,
        meta: {
          version: ForkName.gloas,
          executionPayloadValue: BigInt(1),
          consensusBlockValue: BigInt(1),
          executionPayloadIncluded: includePayload,
        },
      })
    );

    api.beacon.publishBlockV2.mockResolvedValue(mockApiResponse({}));

    return {
      propose: () => blockService["dutiesService"]["notifyBlockProductionFn"](1, [pubkeys[0]]),
      signedBlock,
      logger,
    };
  }

  it("reports a local envelope fetch failure before signing the block", async () => {
    const {propose, logger} = setupExecutionOnlyProposal();
    api.validator.getExecutionPayloadEnvelope.mockRejectedValueOnce(new Error("Envelope unavailable"));
    propose();

    await vi.waitFor(() =>
      expect(logger.error).toHaveBeenCalledWith(
        "Error on block duties",
        {slot: 1},
        expect.objectContaining({
          message: expect.stringMatching(
            /^Envelope unavailable - Failed to get execution payload envelope slot=1 blockRoot=0x[0-9a-f]{64}$/
          ),
        })
      )
    );
    expect(validatorStore.signBlock).not.toHaveBeenCalled();
    expect(api.beacon.publishBlockV2).not.toHaveBeenCalled();
    expect(validatorStore.signExecutionPayloadEnvelope).not.toHaveBeenCalled();
    expect(api.beacon.publishExecutionPayloadEnvelope).not.toHaveBeenCalled();
  });

  it("reports an envelope publish failure after publishing the signed block", async () => {
    const {propose, logger} = setupExecutionOnlyProposal();
    api.beacon.publishExecutionPayloadEnvelope.mockRejectedValueOnce(new Error("Publication failed"));
    propose();

    await vi.waitFor(() =>
      expect(logger.error).toHaveBeenCalledWith(
        "Error on block duties",
        {slot: 1},
        expect.objectContaining({
          message: expect.stringMatching(
            /^Publication failed - Failed to publish execution payload envelope slot=1 blockRoot=0x[0-9a-f]{64} flow=stateful$/
          ),
        })
      )
    );
    expect(validatorStore.signBlock).toHaveBeenCalledOnce();
    expect(api.beacon.publishBlockV2).toHaveBeenCalledOnce();
    expect(validatorStore.signExecutionPayloadEnvelope).toHaveBeenCalledOnce();
    expect(api.beacon.publishExecutionPayloadEnvelope).toHaveBeenCalledOnce();
  });

  it.each([
    {builderIndex: 1, includePayload: false, matchingEnvelope: true, published: false},
    {builderIndex: BUILDER_INDEX_SELF_BUILD, includePayload: false, matchingEnvelope: true, published: true},
    {builderIndex: BUILDER_INDEX_SELF_BUILD, includePayload: true, matchingEnvelope: true, published: true},
    {builderIndex: BUILDER_INDEX_SELF_BUILD, includePayload: false, matchingEnvelope: false, published: false},
    {builderIndex: BUILDER_INDEX_SELF_BUILD, includePayload: true, matchingEnvelope: false, published: false},
  ])(
    "checks executiononly builderIndex=$builderIndex includePayload=$includePayload matchingEnvelope=$matchingEnvelope",
    async ({builderIndex, includePayload, matchingEnvelope, published}) => {
      const {propose, signedBlock} = setupExecutionOnlyProposal(builderIndex, includePayload, matchingEnvelope);
      propose();
      await sleep(20, controller.signal);

      expect(validatorStore.getResolvedBuilderEntries).not.toHaveBeenCalled();
      expect(api.validator.produceBlockV4).toHaveBeenCalledWith({
        slot: 1,
        randaoReveal: signedBlock.message.body.randaoReveal,
        graffiti: "aaaa",
        feeRecipient,
        strictFeeRecipientCheck: true,
        includePayload,
        builderConfig: {minBid: 2n ** 64n - 1n, builderBoostFactor: 0n, builders: []},
      });
      expect(validatorStore.signBlock).toHaveBeenCalledTimes(published ? 1 : 0);
      expect(api.beacon.publishBlockV2).toHaveBeenCalledTimes(published ? 1 : 0);
      expect(validatorStore.signExecutionPayloadEnvelope).toHaveBeenCalledTimes(published ? 1 : 0);
      expect(api.validator.getExecutionPayloadEnvelope).toHaveBeenCalledTimes(
        builderIndex === BUILDER_INDEX_SELF_BUILD && !includePayload ? 1 : 0
      );
      expect(api.beacon.publishExecutionPayloadEnvelope).toHaveBeenCalledTimes(published ? 1 : 0);
    }
  );
});
