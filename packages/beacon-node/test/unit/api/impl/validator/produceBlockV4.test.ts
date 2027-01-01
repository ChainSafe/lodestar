import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {ExecutionStatus, ProtoBlock} from "@lodestar/fork-choice";
import {BUILDER_INDEX_SELF_BUILD, ForkName, MAX_EXECUTION_PAYMENT, SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateView} from "@lodestar/state-transition";
import {BeaconBlock, gloas, ssz} from "@lodestar/types";
import {defer, fromHex, toRootHex} from "@lodestar/utils";
import {EngineBlockSelectionReason, getValidatorApi} from "../../../../../src/api/impl/validator/index.js";
import {defaultApiOptions} from "../../../../../src/api/options.js";
import {
  OrbitEvent,
  OrbitTelemetry,
  TelemetryRecord,
  TelemetrySession,
} from "../../../../../src/chain/pq/telemetry/index.js";
import {BlockType, ProduceFullGloas} from "../../../../../src/chain/produceBlock/produceBlockBody.js";
import {validateBuilderApiExecutionPayloadBid} from "../../../../../src/execution/builder/validateBid.js";
import {SyncState} from "../../../../../src/sync/interface.js";
import {ApiTestModules, getApiTestModules} from "../../../../utils/api.js";
import {zeroProtoBlock} from "../../../../utils/state.js";

vi.mock("../../../../../src/execution/builder/validateBid.js", async (importActual) => ({
  ...(await importActual<object>()),
  validateBuilderApiExecutionPayloadBid: vi.fn().mockResolvedValue(undefined),
}));

describe("api/validator - produceBlockV4", () => {
  let modules: ApiTestModules;
  let api: ReturnType<typeof getValidatorApi>;

  const chainConfig = createChainForkConfig({
    ...defaultChainConfig,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
    GLOAS_FORK_EPOCH: 0,
  });
  const genesisValidatorsRoot = Buffer.alloc(32, 0xaa);
  const config = createBeaconConfig(chainConfig, genesisValidatorsRoot);

  const slot = 1;
  const feeRecipient = "0xccccccccccccccccccccccccccccccccccccccaa";
  const graffiti = "a".repeat(32);
  const maxBuilderBoostFactor = 2n ** 64n - 1n;

  function getBuilderConfig(overrides: {minBid?: bigint; builderBoostFactor?: bigint} = {}) {
    return {minBid: 0n, builderBoostFactor: 100n, builders: [], ...overrides};
  }

  const engineBlock = ssz.gloas.BeaconBlock.defaultValue();
  engineBlock.slot = slot;
  engineBlock.proposerIndex = 1;
  const bidBlock = ssz.gloas.BeaconBlock.defaultValue();
  bidBlock.slot = slot;
  bidBlock.proposerIndex = 2;

  const builderBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
  builderBid.message.value = 1;
  builderBid.message.builderIndex = 42;

  const parentBlock = {
    blockRoot: "0x1111111111111111111111111111111111111111111111111111111111111111",
    slot: slot - 1,
    executionPayloadBlockHash: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    parentBlockHash: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  } as ProtoBlock;

  const randaoReveal = engineBlock.body.randaoReveal;

  beforeEach(() => {
    modules = getApiTestModules({config});
    api = getValidatorApi(defaultApiOptions, {...modules, config});

    vi.spyOn(modules.chain.clock, "currentSlot", "get").mockReturnValue(slot);
    // Zero bid deadline so the p2p bid is selected without waiting
    (modules.chain.builderApiClient as {bidDeadline: number}).bidDeadline = 0;
    vi.mocked(modules.chain.clock.msFromSlot).mockReturnValue(0);
    vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.Synced);
    modules.chain.getProposerHead.mockReturnValue(parentBlock);
    modules.chain.forkChoice.getBlockDefaultStatus.mockReturnValue(zeroProtoBlock);
    modules.chain.forkChoice.shouldBuildOnFull.mockReturnValue(true);
    // produceBlockV4 fetches the production state once and applies the parent payload before delegating
    // to the (mocked) chain.produceCommonBlockBody / chain.produceBlock
    const parentState = {forkName: ForkName.gloas} as unknown as IBeaconStateView & {
      withParentPayloadApplied: () => unknown;
    };
    parentState.withParentPayloadApplied = vi.fn().mockReturnValue(parentState);
    modules.chain.regen.getBlockSlotState.mockResolvedValue(parentState);
    modules.chain.getParentExecutionRequests.mockResolvedValue(ssz.gloas.ExecutionRequests.defaultValue());
    modules.chain.produceBlock.mockImplementation(async (attrs: {builderBid?: unknown}) => ({
      block: attrs.builderBid !== undefined ? bidBlock : engineBlock,
      executionPayloadValue: 0n,
      consensusBlockValue: 0n,
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  describe("orbit telemetry of an Izar proposal", () => {
    const izarConfig = createBeaconConfig(
      {...chainConfig, HEZE_FORK_EPOCH: 0, IZAR_FORK_EPOCH: 0},
      genesisValidatorsRoot
    );
    const slotDurationMs = izarConfig.getSlotDurationMs(ForkName.izar);
    const state = {forkName: ForkName.izar, getBeaconProposer: () => 7} as unknown as IBeaconStateView;
    const engineRoot = toRootHex(Buffer.alloc(32, 0xe));
    const bidRoot = toRootHex(Buffer.alloc(32, 0xb));
    // The production API types its blocks as of the forks before Izar
    const izarEngineBlock = {...ssz.izar.BeaconBlock.defaultValue(), slot, proposerIndex: 7} as unknown as BeaconBlock;
    const izarBidBlock = {...izarEngineBlock, stateRoot: Buffer.alloc(32, 1)};
    let records: TelemetryRecord[];
    let session: TelemetrySession;
    let izarApi: ReturnType<typeof getValidatorApi>;

    beforeEach(() => {
      records = [];
      session = new TelemetrySession(
        {nodeId: "bn-1", serviceName: "lodestar-bn"},
        () => ({export: (record) => records.push(record), close: async () => {}}),
        null,
        modules.logger
      );
      vi.useFakeTimers();
      const orbitTelemetry = new OrbitTelemetry(
        izarConfig,
        {
          deploymentRef: "run-1/nodes.json",
          clientCommit: "test",
          genesisTime: 0,
          slotDurationMs,
          getCurrentSlot: () => slot,
        },
        session
      );
      Object.defineProperty(modules.chain, "orbitTelemetry", {value: orbitTelemetry});
      izarApi = getValidatorApi(defaultApiOptions, {...modules, config: izarConfig});
      modules.chain.getHeadState.mockReturnValue(state);
      modules.chain.forkChoice.shouldBuildOnFull.mockReturnValue(false);
      // As produceBlockWrapper, which closes a build with the root of the candidate it assembled
      modules.chain.produceBlock.mockImplementation(
        async (attrs: {builderBid?: unknown; orbitBuild?: {close(root?: string): void}}) => {
          attrs.orbitBuild?.close(attrs.builderBid !== undefined ? bidRoot : engineRoot);
          return {
            block: attrs.builderBid !== undefined ? izarBidBlock : izarEngineBlock,
            executionPayloadValue: 0n,
            consensusBlockValue: 0n,
          };
        }
      );
    });

    afterEach(async () => {
      await session.close();
      vi.useRealTimers();
    });

    function attempts(): Record<string, unknown>[] {
      return records.filter((record) => record.event_name === OrbitEvent.proposalAttempt).map(({data}) => data);
    }

    it.each(["rejection", "timeout"])("reports the engine build on state regeneration %s", async (failure) => {
      modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(null);
      const regen = defer<IBeaconStateView>();
      modules.chain.regen.getBlockSlotState.mockReturnValue(regen.promise);
      const result = izarApi.produceBlockV4({
        slot,
        randaoReveal,
        graffiti,
        feeRecipient,
        includePayload: false,
        builderConfig: getBuilderConfig(),
      });
      const engineReason = failure === "rejection" ? "Error: regen failed" : "pending";
      const failed = expect(result).rejects.toThrow(`Block production failed: engine=${engineReason}`);
      await vi.advanceTimersByTimeAsync(0);
      if (failure === "rejection") {
        regen.reject(Error("regen failed"));
      } else {
        // A head in the next epoch can no longer look up the proposer of this slot.
        modules.chain.getHeadState.mockImplementation(() => {
          throw Error("EpochTooFar");
        });
      }
      await vi.advanceTimersByTimeAsync(slotDurationMs);
      await failed;
      if (failure === "rejection") {
        expect(attempts()).toMatchObject([
          {
            outcome: "failed",
            reason: "construction",
            closed: {cause: "resolved"},
            proposer_index: 7,
            parent_root: parentBlock.blockRoot,
            candidate_root: {missing: "not_reached"},
            packing: {outcome: "not_reached"},
          },
        ]);
        return;
      }
      // The build outlives the production that gave up on it
      expect(attempts()).toHaveLength(0);
      regen.resolve(state);
      await vi.advanceTimersByTimeAsync(2 * slotDurationMs);
      expect(attempts()).toMatchObject([
        {outcome: "built", closed: {cause: "resolved"}, proposer_index: 7, candidate_root: engineRoot},
      ]);
    });

    it("records the engine and the bid build, the one not selected included", async () => {
      modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
      modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(builderBid));
      modules.chain.regen.getBlockSlotState.mockResolvedValue(state);
      const result = izarApi.produceBlockV4({
        slot,
        randaoReveal,
        graffiti,
        feeRecipient,
        includePayload: false,
        builderConfig: getBuilderConfig(),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect((await result).data).toEqual(izarBidBlock);
      const [first, second] = attempts();
      expect(attempts().map(({outcome, candidate_root}) => [outcome, candidate_root])).toEqual([
        ["built", engineRoot],
        ["built", bidRoot],
      ]);
      expect(first.attempt).not.toEqual(second.attempt);
      expect(first.packing).toEqual(second.packing);
    });
  });

  it("picks builder bid block when bid value is higher", async () => {
    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(builderBid));

    const {data: block, meta} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: getBuilderConfig(),
    });

    expect(modules.chain.executionPayloadBidPool.getBestBid).toHaveBeenCalledWith(
      slot,
      parentBlock.executionPayloadBlockHash,
      parentBlock.blockRoot,
      expect.any(Function)
    );
    expect(modules.chain.produceBlock).toHaveBeenCalledTimes(2);
    expect(block).toEqual(bidBlock);
    expect(meta.version).toBe(ForkName.gloas);
  });

  it("checks builder bans before reading the pooled p2p bid of an eligible builder", async () => {
    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.builderCircuitBreaker.isBuilderBanned.mockImplementation((builderIndex) => builderIndex === 42);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(null);

    const {data: block} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: getBuilderConfig(),
    });

    expect(modules.chain.builderCircuitBreaker.updateBans).toHaveBeenCalledWith(slot);
    expect(modules.chain.builderCircuitBreaker.updateBans.mock.invocationCallOrder[0]).toBeGreaterThan(
      modules.chain.getProposerHead.mock.invocationCallOrder[0]
    );
    expect(modules.chain.builderCircuitBreaker.updateBans.mock.invocationCallOrder[0]).toBeLessThan(
      modules.chain.executionPayloadBidPool.getBestBid.mock.invocationCallOrder[0]
    );
    const getBestBidCalls = modules.chain.executionPayloadBidPool.getBestBid.mock.calls;
    expect(getBestBidCalls.length).toBe(2);
    for (const [index, call] of getBestBidCalls.entries()) {
      const isEligible = call[3];
      expect(isEligible?.(42), `banned builder eligible in pool read ${index}`).toBe(false);
      expect(isEligible?.(7), `builder not eligible in pool read ${index}`).toBe(true);
    }
    expect(modules.chain.builderCircuitBreaker.isBuilderBanned).toHaveBeenCalledWith(42, slot);
    expect(block).toEqual(engineBlock);
  });

  it("picks local block when local payload value is higher", async () => {
    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(builderBid));
    // Local payload value (2 gwei) exceeds the bid value (1 gwei)
    modules.chain.produceBlock.mockImplementation(async (attrs: {builderBid?: unknown}) => ({
      block: attrs.builderBid !== undefined ? bidBlock : engineBlock,
      executionPayloadValue: 2_000_000_000n,
      consensusBlockValue: 0n,
    }));

    const {data: block, meta} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: getBuilderConfig(),
    });

    expect(modules.chain.produceBlock).toHaveBeenCalledTimes(2);
    expect(block).toEqual(engineBlock);
    expect(meta.executionPayloadValue).toBe(2_000_000_000n);
  });

  it("prefers the local payload with a zero builder boost factor", async () => {
    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(builderBid));

    const {data: block} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: getBuilderConfig({builderBoostFactor: 0n}),
    });

    expect(modules.chain.executionPayloadBidPool.getBestBid).toHaveBeenCalled();
    expect(block).toEqual(engineBlock);
  });

  it("uses a builder bid as fallback when local production fails with a zero boost factor", async () => {
    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(builderBid));
    modules.chain.produceBlock.mockImplementation(async (attrs: {builderBid?: unknown}) => {
      if (attrs.builderBid === undefined) {
        throw new Error("Local block production failed");
      }

      return {block: bidBlock, executionPayloadValue: 0n, consensusBlockValue: 0n};
    });

    const {data: block} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: getBuilderConfig({builderBoostFactor: 0n}),
    });

    expect(modules.chain.executionPayloadBidPool.getBestBid).toHaveBeenCalled();
    expect(modules.chain.produceBlock).toHaveBeenCalledTimes(2);
    expect(block).toEqual(bidBlock);
  });

  it("uses a builder bid as fallback when the local fee recipient does not match", async () => {
    const builderBlock = ssz.gloas.BeaconBlock.defaultValue();

    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(builderBid));
    modules.chain.produceBlock.mockImplementation(
      async (attrs: {builderBid?: unknown; strictFeeRecipientCheck?: boolean}) => {
        if (attrs.builderBid === undefined && attrs.strictFeeRecipientCheck) {
          throw new Error("Invalid feeRecipient set in engine payload");
        }

        return {block: builderBlock, executionPayloadValue: 0n, consensusBlockValue: 0n};
      }
    );

    const {data: block} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      strictFeeRecipientCheck: true,
      includePayload: false,
      builderConfig: getBuilderConfig({builderBoostFactor: 0n}),
    });

    expect(modules.chain.produceBlock).toHaveBeenCalledTimes(2);
    expect(modules.chain.produceBlock).toHaveBeenCalledWith(expect.objectContaining({strictFeeRecipientCheck: true}));
    expect(block).toEqual(builderBlock);
  });

  it("honors the censorship override for a p2p bid received after the initial pool read", async () => {
    const engineResult = {
      block: engineBlock,
      executionPayloadValue: 0n,
      consensusBlockValue: 0n,
      shouldOverrideBuilder: true,
    };
    const bidResult = {block: bidBlock, executionPayloadValue: 0n, consensusBlockValue: 0n};
    const engineDeferred = defer<typeof engineResult>();
    const bidDeferred = defer<typeof bidResult>();

    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(toPooledBid(builderBid));
    modules.chain.produceBlock.mockImplementation((attrs: {builderBid?: unknown}) =>
      attrs.builderBid !== undefined ? bidDeferred.promise : engineDeferred.promise
    );

    const blockPromise = api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: getBuilderConfig(),
    });

    await vi.waitFor(() => expect(modules.chain.produceBlock).toHaveBeenCalledTimes(2));
    bidDeferred.resolve(bidResult);
    await Promise.resolve();
    engineDeferred.resolve(engineResult);

    const {data: block} = await blockPromise;

    expect(modules.chain.executionPayloadBidPool.getBestBid).toHaveBeenCalledTimes(2);
    expect(block).toEqual(engineBlock);
  });

  it("picks a builder API bid over a lower p2p bid and records the bid source", async () => {
    const builderUrl = "https://builder.example.com";
    const entry = {
      url: new TextEncoder().encode(builderUrl),
      auth: ssz.gloas.SignedBuilderRequestAuth.defaultValue(),
      builderPubkeys: [],
      maxExecutionPayment: 0n,
      minBid: 0n,
      builderBoostFactor: 100n,
    };
    const apiBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    apiBid.message.value = 2;
    apiBid.message.builderIndex = 7;

    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(builderBid));
    modules.chain.getHeadState.mockReturnValue({getBeaconProposer: () => 1} as never);
    vi.spyOn(modules.chain.pubkeyCache, "getPubkeyBytesOrThrow").mockReturnValue(new Uint8Array(48));
    modules.chain.builderApiClient.getExecutionPayloadBids.mockResolvedValue([
      {url: builderUrl, entry, signedBid: apiBid, receivedMs: 0},
    ]);

    const {data: block} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: {minBid: 0n, builderBoostFactor: 100n, builders: [entry]},
    });

    expect(modules.chain.builderApiClient.getExecutionPayloadBids).toHaveBeenCalledOnce();
    expect(validateBuilderApiExecutionPayloadBid).toHaveBeenCalledOnce();
    // The bid block commits to the builder API bid since its boosted total (2) beats the p2p bid (1)
    expect(modules.chain.produceBlock).toHaveBeenCalledWith(expect.objectContaining({builderBid: apiBid}));
    expect(block).toEqual(bidBlock);
  });

  it("considers a p2p bid pooled while the builder API bid requests were still pending", async () => {
    const builderUrl = "https://builder.example.com";
    const entry = {
      url: new TextEncoder().encode(builderUrl),
      auth: ssz.gloas.SignedBuilderRequestAuth.defaultValue(),
      builderPubkeys: [],
      maxExecutionPayment: 0n,
      minBid: 0n,
      builderBoostFactor: 100n,
    };
    const apiBidsDeferred = defer<never[]>();

    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(null);
    modules.chain.getHeadState.mockReturnValue({getBeaconProposer: () => 1} as never);
    vi.spyOn(modules.chain.pubkeyCache, "getPubkeyBytesOrThrow").mockReturnValue(new Uint8Array(48));
    modules.chain.builderApiClient.getExecutionPayloadBids.mockReturnValue(apiBidsDeferred.promise);

    const blockPromise = api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: {minBid: 0n, builderBoostFactor: 100n, builders: [entry]},
    });

    await vi.waitFor(() => expect(modules.chain.builderApiClient.getExecutionPayloadBids).toHaveBeenCalledOnce());
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(builderBid));
    apiBidsDeferred.resolve([]);

    const {data: block} = await blockPromise;

    expect(modules.chain.produceBlock).toHaveBeenCalledWith(expect.objectContaining({builderBid}));
    expect(block).toEqual(bidBlock);
  });

  it("falls back to a pooled p2p bid past the race cutoff while builder API requests are pending", async () => {
    const entry = {
      url: new TextEncoder().encode("https://builder.example.com"),
      auth: ssz.gloas.SignedBuilderRequestAuth.defaultValue(),
      builderPubkeys: [],
      maxExecutionPayment: 0n,
      minBid: 0n,
      builderBoostFactor: 100n,
    };

    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(builderBid));
    modules.chain.getHeadState.mockReturnValue({getBeaconProposer: () => 1} as never);
    vi.spyOn(modules.chain.pubkeyCache, "getPubkeyBytesOrThrow").mockReturnValue(new Uint8Array(48));
    modules.chain.builderApiClient.getExecutionPayloadBids.mockReturnValue(defer<never[]>().promise);
    // Block production requested after the race cutoff and the local block fails
    vi.mocked(modules.chain.clock.msFromSlot).mockReturnValue(3000);
    modules.chain.produceBlock.mockImplementation(async (attrs: {builderBid?: unknown}) => {
      if (attrs.builderBid === undefined) {
        throw Error("local block failed");
      }
      return {block: bidBlock, executionPayloadValue: 0n, consensusBlockValue: 0n};
    });

    const {data: block} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: {minBid: 0n, builderBoostFactor: 100n, builders: [entry]},
    });

    expect(modules.chain.produceBlock).toHaveBeenCalledWith(expect.objectContaining({builderBid}));
    expect(block).toEqual(bidBlock);
  });

  it("counts a builder API bid's execution payment only up to its entry cap", async () => {
    const builderUrl = "https://builder.example.com";
    const entry = {
      url: new TextEncoder().encode(builderUrl),
      auth: ssz.gloas.SignedBuilderRequestAuth.defaultValue(),
      builderPubkeys: [],
      maxExecutionPayment: 1n,
      minBid: 0n,
      builderBoostFactor: 100n,
    };
    const apiBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    apiBid.message.value = 1;
    apiBid.message.executionPayment = 5n;
    apiBid.message.builderIndex = 7;
    const p2pBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    p2pBid.message.value = 3;
    p2pBid.message.builderIndex = 42;

    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(p2pBid));
    modules.chain.getHeadState.mockReturnValue({getBeaconProposer: () => 1} as never);
    vi.spyOn(modules.chain.pubkeyCache, "getPubkeyBytesOrThrow").mockReturnValue(new Uint8Array(48));
    modules.chain.builderApiClient.getExecutionPayloadBids.mockResolvedValue([
      {url: builderUrl, entry, signedBid: apiBid, receivedMs: 0},
    ]);

    const {data: block} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: {minBid: 0n, builderBoostFactor: 100n, builders: [entry]},
    });

    // The builder API bid counts as 1 + min(5, 1) = 2, so the p2p bid (3) wins
    expect(modules.chain.produceBlock).toHaveBeenCalledWith(expect.objectContaining({builderBid: p2pBid}));
    expect(block).toEqual(bidBlock);
  });

  it("saturates builder API bid totals before ranking", async () => {
    const firstUrl = "https://first-builder.example.com";
    const secondUrl = "https://second-builder.example.com";
    const firstEntry = {
      url: new TextEncoder().encode(firstUrl),
      auth: ssz.gloas.SignedBuilderRequestAuth.defaultValue(),
      builderPubkeys: [],
      maxExecutionPayment: MAX_EXECUTION_PAYMENT,
      minBid: 0n,
      builderBoostFactor: 100n,
    };
    const secondEntry = {...firstEntry, url: new TextEncoder().encode(secondUrl)};
    const firstBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    firstBid.message.executionPayment = MAX_EXECUTION_PAYMENT;
    const secondBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    secondBid.message.value = 1;
    secondBid.message.executionPayment = MAX_EXECUTION_PAYMENT;

    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(null);
    modules.chain.getHeadState.mockReturnValue({getBeaconProposer: () => 1} as never);
    vi.spyOn(modules.chain.pubkeyCache, "getPubkeyBytesOrThrow").mockReturnValue(new Uint8Array(48));
    modules.chain.builderApiClient.getExecutionPayloadBids.mockResolvedValue([
      {url: firstUrl, entry: firstEntry, signedBid: firstBid, receivedMs: 0},
      {url: secondUrl, entry: secondEntry, signedBid: secondBid, receivedMs: 0},
    ]);

    await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: {minBid: 0n, builderBoostFactor: 100n, builders: [firstEntry, secondEntry]},
    });

    // Both totals saturate at uint64 max, so the earlier bid wins the tie
    expect(modules.chain.produceBlock).toHaveBeenCalledWith(expect.objectContaining({builderBid: firstBid}));
  });

  it("prefers the builder API bid over an equally boosted p2p bid", async () => {
    const builderUrl = "https://builder.example.com";
    const entry = {
      url: new TextEncoder().encode(builderUrl),
      auth: ssz.gloas.SignedBuilderRequestAuth.defaultValue(),
      builderPubkeys: [],
      maxExecutionPayment: 0n,
      minBid: 0n,
      builderBoostFactor: 100n,
    };
    // Same bid value as the p2p bid, the builder API copy must win the tie
    const apiBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    apiBid.message.value = builderBid.message.value;

    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(builderBid));
    modules.chain.getHeadState.mockReturnValue({getBeaconProposer: () => 1} as never);
    vi.spyOn(modules.chain.pubkeyCache, "getPubkeyBytesOrThrow").mockReturnValue(new Uint8Array(48));
    modules.chain.builderApiClient.getExecutionPayloadBids.mockResolvedValue([
      {url: builderUrl, entry, signedBid: apiBid, receivedMs: 0},
    ]);

    const {data: block} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: {minBid: 0n, builderBoostFactor: 100n, builders: [entry]},
    });

    expect(modules.chain.produceBlock).toHaveBeenCalledWith(expect.objectContaining({builderBid: apiBid}));
    expect(block).toEqual(bidBlock);
  });

  it("ranks builder bids without truncating boosted values", async () => {
    const builderUrl = "https://builder.example.com";
    const entry = {
      url: new TextEncoder().encode(builderUrl),
      auth: ssz.gloas.SignedBuilderRequestAuth.defaultValue(),
      builderPubkeys: [],
      maxExecutionPayment: 0n,
      minBid: 0n,
      builderBoostFactor: 100n,
    };
    const apiBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    apiBid.message.value = 1;
    apiBid.message.builderIndex = 1;
    const p2pBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    p2pBid.message.value = 1;
    p2pBid.message.builderIndex = 2;

    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(p2pBid));
    modules.chain.getHeadState.mockReturnValue({getBeaconProposer: () => 1} as never);
    vi.spyOn(modules.chain.pubkeyCache, "getPubkeyBytesOrThrow").mockReturnValue(new Uint8Array(48));
    modules.chain.builderApiClient.getExecutionPayloadBids.mockResolvedValue([
      {url: builderUrl, entry, signedBid: apiBid, receivedMs: 0},
    ]);

    await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: {minBid: 0n, builderBoostFactor: 150n, builders: [entry]},
    });

    // The bids only differ by a boost factor of 150 vs 100, truncating the boosted total would
    // tie them and hand it to the api bid
    expect(modules.chain.produceBlock).toHaveBeenCalledWith(expect.objectContaining({builderBid: p2pBid}));
  });

  it("prefers a max boost builder entry before comparing bid values", async () => {
    const builderUrl = "https://builder.example.com";
    const entry = {
      url: new TextEncoder().encode(builderUrl),
      auth: ssz.gloas.SignedBuilderRequestAuth.defaultValue(),
      builderPubkeys: [],
      maxExecutionPayment: 0n,
      minBid: 0n,
      builderBoostFactor: maxBuilderBoostFactor,
    };
    const apiBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    apiBid.message.value = 0;
    const p2pBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    p2pBid.message.value = 1;

    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(p2pBid));
    modules.chain.getHeadState.mockReturnValue({getBeaconProposer: () => 1} as never);
    vi.spyOn(modules.chain.pubkeyCache, "getPubkeyBytesOrThrow").mockReturnValue(new Uint8Array(48));
    modules.chain.builderApiClient.getExecutionPayloadBids.mockResolvedValue([
      {url: builderUrl, entry, signedBid: apiBid, receivedMs: 0},
    ]);

    await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: {minBid: 0n, builderBoostFactor: 100n, builders: [entry]},
    });

    expect(modules.chain.produceBlock).toHaveBeenCalledWith(expect.objectContaining({builderBid: apiBid}));

    // The ranking log must agree with the selection, ranking by boosted value alone would put the
    // zero value max boost bid last even though it wins
    const candidateLogs = modules.chain.logger.debug.mock.calls.filter(([msg]) => msg === "Builder bid candidate");
    expect(candidateLogs[0]?.[1]).toMatchObject({rank: 1, source: builderUrl});
  });

  it("logs the bid value and execution payment of each candidate", async () => {
    const builderUrl = "https://builder.example.com";
    const entry = {
      url: new TextEncoder().encode(builderUrl),
      auth: ssz.gloas.SignedBuilderRequestAuth.defaultValue(),
      builderPubkeys: [],
      maxExecutionPayment: 3_000_000_000n,
      minBid: 0n,
      builderBoostFactor: 100n,
    };
    const apiBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    apiBid.message.value = 0;
    apiBid.message.executionPayment = 5_000_000_000n;
    const p2pBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    p2pBid.message.value = 1_000_000_000;

    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(p2pBid));
    modules.chain.getHeadState.mockReturnValue({getBeaconProposer: () => 1} as never);
    vi.spyOn(modules.chain.pubkeyCache, "getPubkeyBytesOrThrow").mockReturnValue(new Uint8Array(48));
    modules.chain.builderApiClient.getExecutionPayloadBids.mockResolvedValue([
      {url: builderUrl, entry, signedBid: apiBid, receivedMs: 0},
    ]);

    await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: {minBid: 0n, builderBoostFactor: 100n, builders: [entry]},
    });

    const candidateLogs = modules.chain.logger.debug.mock.calls.filter(([msg]) => msg === "Builder bid candidate");
    expect(candidateLogs.map(([, ctx]) => ctx)).toMatchObject([
      {source: builderUrl, value: "0.00000 ETH", executionPayment: "5.00000 ETH", total: "3.00000 ETH"},
      {source: "p2p", value: "1.00000 ETH", executionPayment: "0.00000 ETH", total: "1.00000 ETH"},
    ]);
  });

  it("falls back to the p2p bid when the builder API bid fails validation", async () => {
    const builderUrl = "https://builder.example.com";
    const entry = {
      url: new TextEncoder().encode(builderUrl),
      auth: ssz.gloas.SignedBuilderRequestAuth.defaultValue(),
      builderPubkeys: [],
      maxExecutionPayment: 0n,
      minBid: 0n,
      builderBoostFactor: 100n,
    };
    const apiBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    apiBid.message.value = 2;

    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(builderBid));
    modules.chain.getHeadState.mockReturnValue({getBeaconProposer: () => 1} as never);
    vi.spyOn(modules.chain.pubkeyCache, "getPubkeyBytesOrThrow").mockReturnValue(new Uint8Array(48));
    modules.chain.builderApiClient.getExecutionPayloadBids.mockResolvedValue([
      {url: builderUrl, entry, signedBid: apiBid, receivedMs: 0},
    ]);
    vi.mocked(validateBuilderApiExecutionPayloadBid).mockRejectedValueOnce(new Error("Invalid bid"));

    const {data: block} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: {minBid: 0n, builderBoostFactor: 100n, builders: [entry]},
    });

    expect(modules.chain.produceBlock).toHaveBeenCalledWith(expect.objectContaining({builderBid}));
    expect(block).toEqual(bidBlock);
  });

  it("ignores a builder API bid from a banned builder", async () => {
    const builderUrl = "https://builder.example.com";
    const entry = {
      url: new TextEncoder().encode(builderUrl),
      auth: ssz.gloas.SignedBuilderRequestAuth.defaultValue(),
      builderPubkeys: [],
      maxExecutionPayment: 0n,
      minBid: 0n,
      builderBoostFactor: 100n,
    };
    const apiBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    apiBid.message.value = 2;
    apiBid.message.builderIndex = 7;

    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.builderCircuitBreaker.isBuilderBanned.mockImplementation((builderIndex) => builderIndex === 7);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(builderBid));
    modules.chain.getHeadState.mockReturnValue({getBeaconProposer: () => 1} as never);
    vi.spyOn(modules.chain.pubkeyCache, "getOrThrow").mockReturnValue({toBytes: () => new Uint8Array(48)} as never);
    modules.chain.builderApiClient.getExecutionPayloadBids.mockResolvedValue([
      {url: builderUrl, entry, signedBid: apiBid, receivedMs: 0},
    ]);

    const {data: block} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: {minBid: 0n, builderBoostFactor: 100n, builders: [entry]},
    });

    expect(validateBuilderApiExecutionPayloadBid).not.toHaveBeenCalled();
    expect(modules.chain.produceBlock).toHaveBeenCalledWith(expect.objectContaining({builderBid}));
    expect(block).toEqual(bidBlock);
  });

  it("ignores a p2p bid below the configured min bid", async () => {
    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    // Bid total payment is 1 gwei, below the configured floor of 2 gwei
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(builderBid));

    const {data: block} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: getBuilderConfig({minBid: 2n}),
    });

    expect(modules.chain.executionPayloadBidPool.getBestBid).toHaveBeenCalled();
    expect(modules.chain.produceBlock).toHaveBeenCalledTimes(1);
    expect(block).toEqual(engineBlock);
  });

  it("produces local block when no bid is available", async () => {
    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(null);

    const {data: block} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: getBuilderConfig(),
    });

    expect(modules.chain.produceBlock).toHaveBeenCalledTimes(1);
    expect(block).toEqual(engineBlock);
    expect(modules.chain.logger.info).toHaveBeenCalledWith(
      "Selected local block: no builder bid block produced",
      expect.objectContaining({reason: EngineBlockSelectionReason.BuilderNoBid})
    );
  });

  it.each([
    {parent: "full", buildOnFull: true, parentBlockHash: parentBlock.executionPayloadBlockHash},
    {parent: "empty", buildOnFull: false, parentBlockHash: parentBlock.parentBlockHash},
  ])("logs the hash the block builds on if the parent is $parent", async ({buildOnFull, parentBlockHash}) => {
    modules.chain.forkChoice.shouldBuildOnFull.mockReturnValue(buildOnFull);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(null);

    await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: getBuilderConfig(),
    });

    expect(modules.chain.logger.info).toHaveBeenCalledWith(
      expect.stringContaining("Selected local block"),
      expect.objectContaining({parentBlockHash})
    );
  });

  it("ignores builder bids when the builder circuit breaker is active", async () => {
    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(true);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(builderBid));
    modules.chain.produceBlock.mockResolvedValue({
      block: engineBlock,
      executionPayloadValue: 0n,
      consensusBlockValue: 0n,
      shouldOverrideBuilder: true,
    });
    modules.chain.getHeadState.mockReturnValue({getBeaconProposer: () => 1} as never);
    vi.spyOn(modules.chain.pubkeyCache, "getPubkeyBytesOrThrow").mockReturnValue(new Uint8Array(48));

    const {data: block} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: {
        ...getBuilderConfig(),
        builders: [
          {
            url: new TextEncoder().encode("https://builder.example.com"),
            auth: ssz.gloas.SignedBuilderRequestAuth.defaultValue(),
            builderPubkeys: [],
            maxExecutionPayment: 0n,
            minBid: 0n,
            builderBoostFactor: 100n,
          },
        ],
      },
    });

    expect(modules.chain.builderCircuitBreaker.isActive).toHaveBeenCalledWith(slot, parentBlock);
    expect(modules.chain.builderApiClient.getExecutionPayloadBids).not.toHaveBeenCalled();
    expect(modules.chain.executionPayloadBidPool.getBestBid).not.toHaveBeenCalled();
    expect(modules.chain.produceBlock).toHaveBeenCalledTimes(1);
    expect(block).toEqual(engineBlock);
    expect(modules.chain.logger.info).toHaveBeenCalledWith(
      "Selected local block: builder circuit breaker is active",
      expect.objectContaining({reason: EngineBlockSelectionReason.BuilderCircuitBreaker})
    );
    expect(modules.chain.logger.warn).not.toHaveBeenCalled();
  });

  it("prefers the builder bid with the maximum builder boost factor", async () => {
    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(builderBid));
    // Bid (1 gwei) is preferred over the higher local payload value (2 gwei)
    modules.chain.produceBlock.mockImplementation(async (attrs: {builderBid?: unknown}) => ({
      block: attrs.builderBid !== undefined ? bidBlock : engineBlock,
      executionPayloadValue: 2_000_000_000n,
      consensusBlockValue: 0n,
    }));

    const {data: block} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: getBuilderConfig({builderBoostFactor: maxBuilderBoostFactor}),
    });

    expect(modules.chain.produceBlock).toHaveBeenCalledTimes(2);
    expect(block).toEqual(bidBlock);
  });

  it("delays a final-slot proposal until the configured point in the slot", async () => {
    vi.useFakeTimers();
    const proposalSlot = SLOTS_PER_EPOCH - 1;
    const delayBps = 100;
    const delay = config.getSlotComponentDurationMs(config.getForkName(proposalSlot), delayBps);
    Object.assign(modules.chain.opts, {
      adversarialReorgDelayLastSlotProposal: true,
      adversarialReorgLastSlotProposalDelayBps: delayBps,
    });
    vi.spyOn(modules.chain.clock, "currentSlot", "get").mockReturnValue(proposalSlot);
    vi.mocked(modules.chain.clock.msFromSlot).mockReturnValue(0);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(null);

    let resolved = false;
    const producePromise = api
      .produceBlockV4({
        slot: proposalSlot,
        randaoReveal,
        graffiti,
        feeRecipient,
        includePayload: false,
        builderConfig: getBuilderConfig({builderBoostFactor: 0n}),
      })
      .then((result) => {
        resolved = true;
        return result;
      });

    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(resolved).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await producePromise;

    expect(modules.logger.warn).toHaveBeenCalledWith("ADVERSARIAL: reorg.delayLastSlotProposal", {
      slot: proposalSlot,
      root: toRootHex(config.getForkTypes(proposalSlot).BeaconBlock.hashTreeRoot(engineBlock)),
      delayBps,
      delayMs: delay,
    });
  });

  it.each<{name: string; reorgsPayload: boolean; votes: number; logged: string[]; activeFrom?: number}>([
    {name: "reorgs the payload and its votes", reorgsPayload: true, votes: 1, logged: ["buildOnEmpty", "omitPtc"]},
    {name: "builds on EMPTY as an honest node", reorgsPayload: false, votes: 1, logged: ["omitPtc"]},
    {name: "has no votes to omit", reorgsPayload: true, votes: 0, logged: ["buildOnEmpty"]},
    {name: "is outside of the active slots", reorgsPayload: false, votes: 1, logged: [], activeFrom: slot + 1},
  ])("logs only adversarial behaviors that changed the block when it $name", async (testCase) => {
    Object.assign(modules.chain.opts, {
      adversarialActiveSlots: {from: testCase.activeFrom ?? slot, to: slot + 1},
      adversarialReorgBuildOnEmpty: true,
      adversarialReorgOmitPtcAttestations: true,
    });
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(null);
    modules.chain.forkChoice.shouldBuildOnFull.mockReturnValue(false);
    modules.chain.forkChoice.isAdversarialBuildOnEmpty.mockReturnValue(testCase.reorgsPayload);
    vi.mocked(modules.chain.payloadAttestationPool.getPayloadAttestationsForBlock).mockReturnValue(
      Array.from({length: testCase.votes}, () => ssz.gloas.PayloadAttestation.defaultValue())
    );

    await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: getBuilderConfig({builderBoostFactor: 0n}),
    });

    const own = {
      slot,
      root: toRootHex(ssz.gloas.BeaconBlock.hashTreeRoot(engineBlock)),
      parentRoot: parentBlock.blockRoot,
    };
    const lines = vi.mocked(modules.logger.warn).mock.calls.filter(([message]) => message.startsWith("ADVERSARIAL"));
    expect(lines).toEqual([
      ...(testCase.logged.includes("buildOnEmpty") ? [["ADVERSARIAL: reorg.buildOnEmpty", own]] : []),
      ...(testCase.logged.includes("omitPtc")
        ? [["ADVERSARIAL: reorg.omitPtcAttestations", {...own, omitted: testCase.votes}]]
        : []),
    ]);
  });

  it("persists a builder bid block with the builder source", async () => {
    const persistBlock = vi.fn();
    Object.defineProperty(modules.chain, "persistBlock", {value: persistBlock});
    modules.chain.opts.persistProducedBlocks = true;
    modules.chain.opts.persistProducedPayloadEnvelopes = true;
    modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(builderBid));

    const {data: block} = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: false,
      builderConfig: getBuilderConfig(),
    });

    expect(block).toEqual(bidBlock);
    expect(persistBlock).toHaveBeenCalledWith(bidBlock, "produced_builder_block");
    expect(modules.chain.persistExecutionPayloadEnvelope).not.toHaveBeenCalled();
  });

  it.each([undefined, false, true])("produced envelope persistence with flag=%s", async (enabled) => {
    modules.chain.opts.persistProducedPayloadEnvelopes = enabled;
    modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(null);
    const beaconBlockRoot = ssz.gloas.BeaconBlock.hashTreeRoot(engineBlock);
    const payload = ssz.gloas.ExecutionPayload.defaultValue();
    payload.slotNumber = slot;
    const produceResult: ProduceFullGloas = {
      type: BlockType.Full,
      fork: ForkName.gloas,
      executionPayload: payload,
      executionRequests: ssz.gloas.ExecutionRequests.defaultValue(),
      blobsBundle: ssz.gloas.BlobsBundle.defaultValue(),
      cells: [],
      parentBlockRoot: fromHex(parentBlock.blockRoot),
    };
    Object.assign(modules.chain, {blockProductionCache: new Map([[toRootHex(beaconBlockRoot), produceResult]])});
    const expectedEnvelope: gloas.ExecutionPayloadEnvelope = {
      payload,
      executionRequests: ssz.gloas.ExecutionRequests.defaultValue(),
      builderIndex: BUILDER_INDEX_SELF_BUILD,
      beaconBlockRoot,
      parentBeaconBlockRoot: produceResult.parentBlockRoot,
    };

    const blockResponse = await api.produceBlockV4({
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      includePayload: true,
      builderConfig: getBuilderConfig(),
    });
    expect(blockResponse.data).toMatchObject({executionPayloadEnvelope: expectedEnvelope});

    const envelopeResponse = await api.getExecutionPayloadEnvelope({slot, beaconBlockRoot});
    expect(envelopeResponse.data).toEqual(expectedEnvelope);
    if (enabled) {
      expect(modules.chain.persistExecutionPayloadEnvelope).toHaveBeenCalledTimes(2);
      expect(modules.chain.persistExecutionPayloadEnvelope).toHaveBeenNthCalledWith(1, expectedEnvelope);
      expect(modules.chain.persistExecutionPayloadEnvelope).toHaveBeenNthCalledWith(2, expectedEnvelope);
    } else {
      expect(modules.chain.persistExecutionPayloadEnvelope).not.toHaveBeenCalled();
    }
  });

  it.each([slot, slot + 1])("rejects a slot at or before the proposer head (parent slot %i)", async (parentSlot) => {
    modules.chain.getProposerHead.mockReturnValue({...parentBlock, slot: parentSlot});

    await expect(
      api.produceBlockV4({
        slot,
        randaoReveal,
        graffiti,
        feeRecipient,
        includePayload: false,
        builderConfig: getBuilderConfig(),
      })
    ).rejects.toMatchObject({statusCode: 400});

    expect(modules.chain.regen.getBlockSlotState).not.toHaveBeenCalled();
  });

  it("rejects block production if parent block is optimistic", async () => {
    modules.chain.getProposerHead.mockReturnValue({
      ...parentBlock,
      executionStatus: ExecutionStatus.Syncing,
    } as ProtoBlock);

    await expect(
      api.produceBlockV4({
        slot,
        randaoReveal,
        graffiti,
        feeRecipient,
        includePayload: false,
        builderConfig: getBuilderConfig(),
      })
    ).rejects.toThrow("Node is syncing");

    expect(modules.chain.produceBlock).not.toHaveBeenCalled();
  });

  type MatrixEntry = {
    value: number;
    executionPayment?: bigint;
    maxExecutionPayment?: bigint;
    boostFactor?: bigint;
    receivedMs?: number;
  };
  const selectionTestCases: {
    id: string;
    entries: MatrixEntry[];
    p2pValue: number | null;
    minBid?: bigint;
    builderBoostFactor?: bigint;
    engineValueGwei: number;
    /** Expected winner, the entry index of an api bid, the p2p bid or the local block */
    expected: number | "p2p" | "engine";
  }[] = [
    {
      // ⏎
      id: "api bid outbids the p2p bid",
      entries: [{value: 2}],
      p2pValue: 1,
      engineValueGwei: 0,
      expected: 0,
    },
    {
      // ⏎
      id: "p2p bid outbids the api bid",
      entries: [{value: 2}],
      p2pValue: 3,
      engineValueGwei: 0,
      expected: "p2p",
    },
    {
      // ⏎
      id: "tie prefers the api bid",
      entries: [{value: 2}],
      p2pValue: 2,
      engineValueGwei: 0,
      expected: 0,
    },
    {
      // ⏎
      id: "tie prefers the earlier received api bid",
      entries: [
        {value: 2, receivedMs: 2000},
        {value: 2, receivedMs: 1500},
      ],
      p2pValue: null,
      engineValueGwei: 0,
      expected: 1,
    },
    {
      // ⏎
      id: "execution payment is counted up to the entry cap",
      entries: [{value: 1, executionPayment: 5n, maxExecutionPayment: 2n}],
      p2pValue: 2,
      engineValueGwei: 0,
      expected: 0,
    },
    {
      // ⏎
      id: "execution payment above a zero cap is not counted",
      entries: [{value: 1, executionPayment: 5n, maxExecutionPayment: 0n}],
      p2pValue: 2,
      engineValueGwei: 0,
      expected: "p2p",
    },
    {
      // ⏎
      id: "zero entry boost factor loses against the p2p bid",
      entries: [{value: 100, boostFactor: 0n}],
      p2pValue: 1,
      engineValueGwei: 0,
      expected: "p2p",
    },
    {
      // ⏎
      id: "max entry boost factor wins regardless of value",
      entries: [{value: 0, boostFactor: maxBuilderBoostFactor}],
      p2pValue: 5,
      engineValueGwei: 0,
      expected: 0,
    },
    {
      // ⏎
      id: "higher boosted api bid wins between builders",
      entries: [
        {value: 10, boostFactor: 100n},
        {value: 10, boostFactor: 200n},
      ],
      p2pValue: null,
      engineValueGwei: 0,
      expected: 1,
    },
    {
      // ⏎
      id: "max boost between builders compares value",
      entries: [
        {value: 1, boostFactor: maxBuilderBoostFactor},
        {value: 2, boostFactor: maxBuilderBoostFactor},
      ],
      p2pValue: null,
      engineValueGwei: 0,
      expected: 1,
    },
    {
      // ⏎
      id: "max boost tie prefers the earlier received api bid",
      entries: [
        {value: 2, boostFactor: maxBuilderBoostFactor, receivedMs: 2000},
        {value: 2, boostFactor: maxBuilderBoostFactor, receivedMs: 1500},
      ],
      p2pValue: null,
      engineValueGwei: 0,
      expected: 1,
    },
    {
      // ⏎
      id: "max p2p boost wins over a higher api bid",
      entries: [{value: 5}],
      p2pValue: 1,
      builderBoostFactor: maxBuilderBoostFactor,
      engineValueGwei: 0,
      expected: "p2p",
    },
    {
      // ⏎
      id: "p2p bid below min bid is discarded",
      entries: [],
      p2pValue: 1,
      minBid: 2n,
      engineValueGwei: 0,
      expected: "engine",
    },
    {
      // ⏎
      id: "local block beats a dampened api bid",
      entries: [{value: 100, boostFactor: 50n}],
      p2pValue: null,
      engineValueGwei: 100,
      expected: "engine",
    },
  ];

  for (const tc of selectionTestCases) {
    it(`bid selection - ${tc.id}`, async () => {
      const entries = tc.entries.map((_, i) => ({
        url: new TextEncoder().encode(`https://builder-${i}.example.com`),
        auth: ssz.gloas.SignedBuilderRequestAuth.defaultValue(),
        builderPubkeys: [],
        maxExecutionPayment: tc.entries[i].maxExecutionPayment ?? 0n,
        minBid: 0n,
        builderBoostFactor: tc.entries[i].boostFactor ?? 100n,
      }));
      const apiBids = tc.entries.map((e, i) => {
        const signedBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
        signedBid.message.value = e.value;
        signedBid.message.executionPayment = e.executionPayment ?? 0n;
        signedBid.message.builderIndex = i;
        return {
          url: `https://builder-${i}.example.com`,
          entry: entries[i],
          signedBid,
          receivedMs: e.receivedMs ?? 1000 + i,
        };
      });
      const p2pBid = tc.p2pValue !== null ? ssz.gloas.SignedExecutionPayloadBid.defaultValue() : null;
      if (p2pBid !== null && tc.p2pValue !== null) {
        p2pBid.message.value = tc.p2pValue;
        p2pBid.message.builderIndex = 42;
      }

      modules.chain.builderCircuitBreaker.isActive.mockReturnValue(false);
      modules.chain.executionPayloadBidPool.getBestBid.mockReturnValue(toPooledBid(p2pBid));
      modules.chain.getHeadState.mockReturnValue({getBeaconProposer: () => 1} as never);
      vi.spyOn(modules.chain.pubkeyCache, "getPubkeyBytesOrThrow").mockReturnValue(new Uint8Array(48));
      modules.chain.builderApiClient.getExecutionPayloadBids.mockResolvedValue(apiBids);
      modules.chain.produceBlock.mockImplementation(async (attrs: {builderBid?: unknown}) => ({
        block: attrs.builderBid !== undefined ? bidBlock : engineBlock,
        executionPayloadValue: BigInt(tc.engineValueGwei) * 10n ** 9n,
        consensusBlockValue: 0n,
      }));

      const {data: block} = await api.produceBlockV4({
        slot,
        randaoReveal,
        graffiti,
        feeRecipient,
        includePayload: false,
        builderConfig: {
          minBid: tc.minBid ?? 0n,
          builderBoostFactor: tc.builderBoostFactor ?? 100n,
          builders: entries,
        },
      });

      if (tc.expected === "engine") {
        expect(block).toEqual(engineBlock);
      } else {
        const expectedBid = tc.expected === "p2p" ? p2pBid : apiBids[tc.expected].signedBid;
        expect(block).toEqual(bidBlock);
        expect(modules.chain.produceBlock).toHaveBeenCalledWith(expect.objectContaining({builderBid: expectedBid}));
      }
    });
  }
});

function toPooledBid(signedBid: gloas.SignedExecutionPayloadBid | null) {
  return signedBid === null ? null : {signedBid, receivedMs: 0};
}
