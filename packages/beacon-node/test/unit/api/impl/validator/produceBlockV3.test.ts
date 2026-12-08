import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {createBeaconConfig, createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {ExecutionStatus, ProtoBlock} from "@lodestar/fork-choice";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {defer, sleep, toRootHex} from "@lodestar/utils";
import {getValidatorApi} from "../../../../../src/api/impl/validator/index.js";
import {defaultApiOptions} from "../../../../../src/api/options.js";
import {BuilderStatus} from "../../../../../src/execution/builder/http.js";
import {SyncState} from "../../../../../src/sync/interface.js";
import {toGraffitiBytes} from "../../../../../src/util/graffiti.js";
import {ApiTestModules, getApiTestModules} from "../../../../utils/api.js";
import {zeroProtoBlock} from "../../../../utils/state.js";
import {generateProtoBlock} from "../../../../utils/typeGenerator.js";

describe("api/validator - produceBlockV3", () => {
  let modules: ApiTestModules;
  let api: ReturnType<typeof getValidatorApi>;

  const chainConfig = createChainForkConfig({
    ...defaultChainConfig,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 1,
  });
  const genesisValidatorsRoot = Buffer.alloc(32, 0xaa);
  const config = createBeaconConfig(chainConfig, genesisValidatorsRoot);
  const parentState = {} as IBeaconStateView;

  beforeEach(() => {
    modules = getApiTestModules({config});
    api = getValidatorApi(defaultApiOptions, {...modules, config});

    modules.chain.executionBuilder.status = BuilderStatus.enabled;
    // Production is mocked, the state is only threaded through
    modules.chain.regen.getBlockSlotState.mockResolvedValue(parentState);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const testCases: [routes.validator.BuilderSelection, number | null, number | null, number, boolean, string][] = [
    [routes.validator.BuilderSelection.MaxProfit, 1, 0, 0, false, "builder"],
    [routes.validator.BuilderSelection.MaxProfit, 1, 2, 1, false, "engine"],
    [routes.validator.BuilderSelection.MaxProfit, null, 0, 0, false, "engine"],
    [routes.validator.BuilderSelection.MaxProfit, 0, null, 1, false, "builder"],
    [routes.validator.BuilderSelection.MaxProfit, 0, null, 1, true, "builder"],
    [routes.validator.BuilderSelection.MaxProfit, 1, 1, 1, true, "engine"],
    [routes.validator.BuilderSelection.MaxProfit, 2, 1, 1, true, "engine"],

    [routes.validator.BuilderSelection.BuilderAlways, 1, 2, 0, false, "builder"],
    [routes.validator.BuilderSelection.BuilderAlways, 1, 0, 1, false, "builder"],
    [routes.validator.BuilderSelection.BuilderAlways, null, 0, 0, false, "engine"],
    [routes.validator.BuilderSelection.BuilderAlways, 0, null, 1, false, "builder"],
    [routes.validator.BuilderSelection.BuilderAlways, 0, 1, 1, true, "engine"],
    [routes.validator.BuilderSelection.BuilderAlways, 1, 1, 1, true, "engine"],
    [routes.validator.BuilderSelection.BuilderAlways, 1, null, 1, true, "builder"],

    [routes.validator.BuilderSelection.ExecutionAlways, 2, 1, 0, false, "engine"],
    [routes.validator.BuilderSelection.ExecutionAlways, 0, 1, 1, false, "engine"],
    [routes.validator.BuilderSelection.ExecutionAlways, 0, null, 0, false, "builder"],
    [routes.validator.BuilderSelection.ExecutionAlways, null, 0, 1, false, "engine"],
    [routes.validator.BuilderSelection.ExecutionAlways, 1, 1, 1, true, "engine"],

    [routes.validator.BuilderSelection.ExecutionOnly, 2, 0, 1, false, "engine"],
    [routes.validator.BuilderSelection.ExecutionOnly, 1, 1, 1, true, "engine"],
  ];

  for (const [
    builderSelection,
    builderPayloadValue,
    enginePayloadValue,
    consensusBlockValue,
    shouldOverrideBuilder,
    finalSelection,
  ] of testCases) {
    it(`produceBlockV3  - ${finalSelection} produces block`, async () => {
      const fullBlock = ssz.bellatrix.BeaconBlock.defaultValue();
      fullBlock.proposerIndex = 1;
      const blindedBlock = ssz.bellatrix.BlindedBeaconBlock.defaultValue();
      blindedBlock.proposerIndex = 2;

      const slot = 1 * SLOTS_PER_EPOCH;
      const randaoReveal = fullBlock.body.randaoReveal;
      const graffiti = "a".repeat(32);
      const feeRecipient = "0xccccccccccccccccccccccccccccccccccccccaa";
      const currentSlot = 1 * SLOTS_PER_EPOCH;

      vi.spyOn(modules.chain.clock, "currentSlot", "get").mockReturnValue(currentSlot);
      vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.Synced);
      modules.chain.recomputeForkChoiceHead.mockReturnValue({
        blockRoot: toRootHex(fullBlock.parentRoot),
      } as ProtoBlock);
      modules.chain.getProposerHead.mockReturnValue({blockRoot: toRootHex(fullBlock.parentRoot)} as ProtoBlock);
      modules.chain.forkChoice.getBlockDefaultStatus.mockReturnValue(zeroProtoBlock);
      modules.chain.produceCommonBlockBody.mockResolvedValue({
        attestations: fullBlock.body.attestations,
        attesterSlashings: fullBlock.body.attesterSlashings,
        deposits: fullBlock.body.deposits,
        proposerSlashings: fullBlock.body.proposerSlashings,
        eth1Data: fullBlock.body.eth1Data,
        graffiti: fullBlock.body.graffiti,
        randaoReveal: fullBlock.body.randaoReveal,
        voluntaryExits: fullBlock.body.voluntaryExits,
        blsToExecutionChanges: [],
        syncAggregate: fullBlock.body.syncAggregate,
      });

      if (enginePayloadValue !== null) {
        modules.chain.produceBlock.mockResolvedValue({
          block: fullBlock,
          executionPayloadValue: BigInt(enginePayloadValue),
          consensusBlockValue: BigInt(consensusBlockValue),
          shouldOverrideBuilder,
        });
      } else {
        modules.chain.produceBlock.mockRejectedValue(Error("not produced"));
      }

      if (builderPayloadValue !== null) {
        modules.chain.produceBlindedBlock.mockResolvedValue({
          block: blindedBlock,
          executionPayloadValue: BigInt(builderPayloadValue),
          consensusBlockValue: BigInt(consensusBlockValue),
        });
      } else {
        modules.chain.produceBlindedBlock.mockRejectedValue(Error("not produced"));
      }
      const _skipRandaoVerification = false;
      const produceBlockOpts = {
        strictFeeRecipientCheck: false,
        builderSelection,
        feeRecipient,
      };

      const {data: block, meta} = await api.produceBlockV3({
        slot,
        randaoReveal,
        graffiti,
        skipRandaoVerification: _skipRandaoVerification,
        ...produceBlockOpts,
      });

      const expectedBlock = finalSelection === "builder" ? blindedBlock : {block: fullBlock};
      const expectedExecution = finalSelection === "builder";

      expect(block).toEqual(expectedBlock);
      expect(meta.executionPayloadBlinded).toEqual(expectedExecution);
      expect(modules.chain.bls.verifySignatureSets).toHaveBeenCalledWith(
        [expect.objectContaining({index: finalSelection === "builder" ? 2 : 1, signature: randaoReveal})],
        {verifyOnMainThread: true}
      );

      // check call counts
      if (builderSelection === routes.validator.BuilderSelection.ExecutionOnly) {
        expect(modules.chain.produceBlindedBlock).toBeCalledTimes(0);
      } else {
        expect(modules.chain.produceBlindedBlock).toBeCalledTimes(1);
      }

      expect(modules.chain.produceBlock).toBeCalledTimes(1);
    });
  }

  it("treats deprecated builderonly selection as builderalways", async () => {
    const fullBlock = ssz.bellatrix.BeaconBlock.defaultValue();
    const blindedBlock = ssz.bellatrix.BlindedBeaconBlock.defaultValue();
    const slot = 1 * SLOTS_PER_EPOCH;

    vi.spyOn(modules.chain.clock, "currentSlot", "get").mockReturnValue(slot);
    vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.Synced);
    modules.chain.recomputeForkChoiceHead.mockReturnValue({blockRoot: toRootHex(fullBlock.parentRoot)} as ProtoBlock);
    modules.chain.getProposerHead.mockReturnValue({blockRoot: toRootHex(fullBlock.parentRoot)} as ProtoBlock);
    modules.chain.forkChoice.getBlockDefaultStatus.mockReturnValue(zeroProtoBlock);
    modules.chain.produceCommonBlockBody.mockResolvedValue({
      attestations: fullBlock.body.attestations,
      attesterSlashings: fullBlock.body.attesterSlashings,
      deposits: fullBlock.body.deposits,
      proposerSlashings: fullBlock.body.proposerSlashings,
      eth1Data: fullBlock.body.eth1Data,
      graffiti: fullBlock.body.graffiti,
      randaoReveal: fullBlock.body.randaoReveal,
      voluntaryExits: fullBlock.body.voluntaryExits,
      blsToExecutionChanges: [],
      syncAggregate: fullBlock.body.syncAggregate,
    });
    // Local payload value (2) exceeds the builder value (1), builderalways still selects the builder block
    modules.chain.produceBlock.mockResolvedValue({
      block: fullBlock,
      executionPayloadValue: BigInt(2),
      consensusBlockValue: BigInt(0),
      shouldOverrideBuilder: false,
    });
    modules.chain.produceBlindedBlock.mockResolvedValue({
      block: blindedBlock,
      executionPayloadValue: BigInt(1),
      consensusBlockValue: BigInt(0),
    });

    const {data: block, meta} = await api.produceBlockV3({
      slot,
      randaoReveal: fullBlock.body.randaoReveal,
      graffiti: "a".repeat(32),
      skipRandaoVerification: false,
      builderSelection: routes.validator.BuilderSelection.BuilderOnly,
    });

    expect(modules.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Builder selection builderonly is no longer supported")
    );
    expect(block).toEqual(blindedBlock);
    expect(meta.executionPayloadBlinded).toBe(true);
  });

  it("rejects block production if parent block is optimistic", async () => {
    const fullBlock = ssz.bellatrix.BeaconBlock.defaultValue();
    const slot = 1 * SLOTS_PER_EPOCH;

    vi.spyOn(modules.chain.clock, "currentSlot", "get").mockReturnValue(slot);
    vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.Synced);
    modules.chain.getProposerHead.mockReturnValue({
      blockRoot: toRootHex(fullBlock.parentRoot),
      executionStatus: ExecutionStatus.Syncing,
    } as ProtoBlock);

    await expect(
      api.produceBlockV3({
        slot,
        randaoReveal: fullBlock.body.randaoReveal,
        graffiti: "a".repeat(32),
        skipRandaoVerification: false,
      })
    ).rejects.toThrow("Node is syncing");

    expect(modules.chain.produceBlock).not.toHaveBeenCalled();
    expect(modules.chain.produceBlindedBlock).not.toHaveBeenCalled();
  });

  it("fails without an unhandled rejection when the parent state is unavailable", async () => {
    const slot = 100000;
    vi.spyOn(modules.chain.clock, "currentSlot", "get").mockReturnValue(slot);
    vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.Synced);
    const parentBlock = generateProtoBlock({slot: slot - 1});
    modules.chain.getProposerHead.mockReturnValue(parentBlock);
    modules.chain.forkChoice.getBlockDefaultStatus.mockReturnValue(parentBlock);
    modules.chain.regen.getBlockSlotState.mockRejectedValue(Error("state unavailable"));

    await expect(
      api.produceBlockV3({slot, randaoReveal: ssz.BLSSignature.defaultValue(), graffiti: "a".repeat(32)})
    ).rejects.toThrow();
    // A rejected common block body would surface as an unhandled rejection after the next event loop
    await sleep(10);
    expect(modules.chain.produceCommonBlockBody).not.toHaveBeenCalled();
  });

  it("requests the builder and engine blocks before producing the common block body", async () => {
    const slot = 100000;
    vi.spyOn(modules.chain.clock, "currentSlot", "get").mockReturnValue(slot);
    vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.Synced);
    const parentBlock = generateProtoBlock({slot: slot - 1});
    modules.chain.getProposerHead.mockReturnValue(parentBlock);
    modules.chain.forkChoice.getBlockDefaultStatus.mockReturnValue(parentBlock);
    const deferredParentState = defer<IBeaconStateView>();
    modules.chain.regen.getBlockSlotState.mockReturnValue(deferredParentState.promise);
    modules.chain.produceBlock.mockRejectedValue(Error("not produced"));
    modules.chain.produceBlindedBlock.mockRejectedValue(Error("not produced"));

    const blockResult = api
      .produceBlockV3({slot, randaoReveal: ssz.BLSSignature.defaultValue(), graffiti: "a".repeat(32)})
      .catch((e: Error) => e);
    // The state resolves after the next event loop, as it does when regen has to process slots
    await sleep(10);
    deferredParentState.resolve(parentState);
    await new Promise((resolve) => setImmediate(resolve));

    // Their HTTP requests must not wait for the synchronous common block body production
    expect(modules.chain.produceBlindedBlock).toHaveBeenCalledOnce();
    expect(modules.chain.produceBlock).toHaveBeenCalledOnce();
    expect(modules.chain.produceCommonBlockBody).not.toHaveBeenCalled();
    expect(await blockResult).toBeInstanceOf(Error);
  });

  it("correctly pass feeRecipient to produceBlock", async () => {
    const fullBlock = ssz.bellatrix.BeaconBlock.defaultValue();
    const executionPayloadValue = ssz.Wei.defaultValue();
    const consensusBlockValue = ssz.Wei.defaultValue();

    const currentSlot = 100000;
    vi.spyOn(modules.chain.clock, "currentSlot", "get").mockReturnValue(currentSlot);
    vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.Synced);

    // Set the node's state to way back from current slot
    const slot = 100000;
    const randaoReveal = fullBlock.body.randaoReveal;
    const parentBlockRoot = fullBlock.parentRoot;
    const parentBlock = generateProtoBlock({blockRoot: toRootHex(parentBlockRoot), slot: currentSlot - 1});
    const graffiti = "a".repeat(32);
    const feeRecipient = "0xcccccccccccccccccccccccccccccccccccccccc";

    modules.chain.getProposerHead.mockReturnValue(parentBlock);
    modules.chain.recomputeForkChoiceHead.mockReturnValue(parentBlock);
    modules.chain.forkChoice.getBlockDefaultStatus.mockReturnValue(parentBlock);
    modules.chain.produceBlock.mockResolvedValue({
      block: fullBlock,
      executionPayloadValue,
      consensusBlockValue,
    });
    modules.chain.produceCommonBlockBody.mockResolvedValue({
      attestations: fullBlock.body.attestations,
      attesterSlashings: fullBlock.body.attesterSlashings,
      deposits: fullBlock.body.deposits,
      proposerSlashings: fullBlock.body.proposerSlashings,
      eth1Data: fullBlock.body.eth1Data,
      graffiti: fullBlock.body.graffiti,
      randaoReveal: fullBlock.body.randaoReveal,
      voluntaryExits: fullBlock.body.voluntaryExits,
      blsToExecutionChanges: [],
      syncAggregate: fullBlock.body.syncAggregate,
    });

    // check if expectedFeeRecipient is passed to produceBlock
    await api.produceBlockV3({slot, randaoReveal, graffiti, feeRecipient});
    expect(modules.chain.produceBlock).toBeCalledWith({
      randaoReveal,
      graffiti: toGraffitiBytes(graffiti),
      slot,
      parentBlock,
      feeRecipient,
      commonBlockBodyPromise: expect.any(Promise),
      parentState,
      parentStateWithPayload: parentState,
    });

    // check that no feeRecipient is passed to produceBlock so that produceBlockBody will
    // pick it from beaconProposerCache
    await api.produceBlockV3({slot, randaoReveal, graffiti});
    expect(modules.chain.produceBlock).toBeCalledWith({
      randaoReveal,
      graffiti: toGraffitiBytes(graffiti),
      slot,
      parentBlock,
      feeRecipient: undefined,
      commonBlockBodyPromise: expect.any(Promise),
      parentState,
      parentStateWithPayload: parentState,
    });
  });
});
