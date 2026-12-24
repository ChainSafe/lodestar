import {Mock, MockInstance, afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {createBeaconConfig} from "@lodestar/config";
import {config} from "@lodestar/config/default";
import {getConfig} from "@lodestar/config/test-utils";
import {ProtoBlock} from "@lodestar/fork-choice";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName, SLOTS_PER_EPOCH, XMSS_PUBKEY_SIZE} from "@lodestar/params";
import {BeaconStateGloas, BeaconStateView, createCachedBeaconState} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {fromHex, toRootHex} from "@lodestar/utils";
import {ChainEvent} from "../../../src/chain/emitter.js";
import {IChainOptions} from "../../../src/chain/options.js";
import {PrepareNextSlotScheduler} from "../../../src/chain/prepareNextSlot.js";
import {PayloadIdCache} from "../../../src/execution/engine/payloadIdCache.js";
import {MockedLogger, getMockedLogger} from "../../mocks/loggerMock.js";
import {MockedBeaconChain, getMockedBeaconChain} from "../../mocks/mockedBeaconChain.js";
import {generateCachedBellatrixState, generateState, zeroProtoBlock} from "../../utils/state.js";

describe("PrepareNextSlot scheduler", () => {
  const abortController = new AbortController();

  let chainStub: MockedBeaconChain;
  let scheduler: PrepareNextSlotScheduler;
  let forkChoiceStub: MockedBeaconChain["forkChoice"];
  let regenStub: MockedBeaconChain["regen"];
  let loggerStub: MockedLogger;
  let beaconProposerCacheStub: MockedBeaconChain["beaconProposerCache"];
  let getForkStub: MockInstance<(_: number) => ForkName>;
  let updateBuilderStatus: MockedBeaconChain["updateBuilderStatus"];
  let executionEngineStub: MockedBeaconChain["executionEngine"];
  const emitPayloadAttributes = true;
  const proposerIndex = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    chainStub = getMockedBeaconChain({clock: "real", genesisTime: 0});
    updateBuilderStatus = chainStub.updateBuilderStatus;
    forkChoiceStub = chainStub.forkChoice;
    regenStub = chainStub.regen;
    loggerStub = getMockedLogger();
    beaconProposerCacheStub = chainStub.beaconProposerCache;

    getForkStub = vi.spyOn(config, "getForkName");
    executionEngineStub = chainStub.executionEngine;
    executionEngineStub.notifyForkchoiceUpdate.mockResolvedValue("0x1234");
    vi.spyOn(chainStub, "opts", "get").mockReturnValue({emitPayloadAttributes} as IChainOptions);

    scheduler = new PrepareNextSlotScheduler(chainStub, config, null, loggerStub, abortController.signal);

    vi.spyOn(regenStub, "getBlockSlotState");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it.each([6000, 24000])(
    "prepares at the current slot offset when the next duration is %i ms",
    async (nextDuration) => {
      const clockSlot = 2 * SLOTS_PER_EPOCH - 1;
      // Anchor the fake clock to the start of clockSlot, else a wall time slot event from the real clock
      // can trigger an extra prepareForNextSlot within the test window
      vi.setSystemTime(clockSlot * config.SLOT_DURATION_MS);
      getForkStub.mockImplementation((slot) => (slot <= clockSlot ? ForkName.phase0 : ForkName.altair));
      vi.spyOn(config, "getSlotDurationMs").mockImplementation((fork) =>
        fork === ForkName.phase0 ? 12000 : nextDuration
      );
      chainStub.recomputeForkChoiceHead.mockReturnValue({...zeroProtoBlock, slot: 0});

      const preparing = scheduler.prepareForNextSlot(clockSlot);
      await vi.advanceTimersByTimeAsync(7999);
      expect(chainStub.recomputeForkChoiceHead).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(chainStub.recomputeForkChoiceHead).toHaveBeenCalledOnce();
      await preparing;
    }
  );

  it("pre bellatrix - should not run due to not last slot of epoch", async () => {
    getForkStub.mockReturnValue(ForkName.phase0);
    await scheduler.prepareForNextSlot(3);
    expect(chainStub.recomputeForkChoiceHead).not.toHaveBeenCalled();
  });

  it("pre bellatrix - should skip, headSlot is more than 1 epoch to prepare slot", async () => {
    getForkStub.mockReturnValue(ForkName.phase0);
    chainStub.recomputeForkChoiceHead.mockReturnValue({slot: SLOTS_PER_EPOCH - 2} as ProtoBlock);
    await Promise.all([
      scheduler.prepareForNextSlot(2 * SLOTS_PER_EPOCH - 1),
      vi.advanceTimersByTimeAsync((config.SLOT_DURATION_MS * 2) / 3),
    ]);
    expect(chainStub.recomputeForkChoiceHead).toHaveBeenCalledOnce();
    expect(regenStub.getBlockSlotState).not.toHaveBeenCalled();
  });

  it("pre bellatrix - should run regen.getBlockSlotState", async () => {
    getForkStub.mockReturnValue(ForkName.phase0);
    chainStub.recomputeForkChoiceHead.mockReturnValue({slot: SLOTS_PER_EPOCH - 1} as ProtoBlock);
    (regenStub.getBlockSlotState as Mock).mockResolvedValue(undefined);
    await Promise.all([
      scheduler.prepareForNextSlot(SLOTS_PER_EPOCH - 1),
      vi.advanceTimersByTimeAsync((config.SLOT_DURATION_MS * 2) / 3),
    ]);
    expect(chainStub.recomputeForkChoiceHead).toHaveBeenCalledOnce();
    expect(regenStub.getBlockSlotState).toHaveBeenCalledOnce();
  });

  it("pre bellatrix - should handle regen.getBlockSlotState error", async () => {
    getForkStub.mockReturnValue(ForkName.phase0);
    chainStub.recomputeForkChoiceHead.mockReturnValue({slot: SLOTS_PER_EPOCH - 1} as ProtoBlock);
    regenStub.getBlockSlotState.mockRejectedValue("Unit test error");
    expect(loggerStub.error).not.toHaveBeenCalled();
    await Promise.all([
      scheduler.prepareForNextSlot(SLOTS_PER_EPOCH - 1),
      vi.advanceTimersByTimeAsync((config.SLOT_DURATION_MS * 2) / 3),
    ]);
    expect(chainStub.recomputeForkChoiceHead).toHaveBeenCalledOnce();
    expect(regenStub.getBlockSlotState).toHaveBeenCalledOnce();
    expect(loggerStub.error).toHaveBeenCalledTimes(1);
  });

  it("bellatrix - should skip, headSlot is more than 1 epoch to prepare slot", async () => {
    getForkStub.mockReturnValue(ForkName.bellatrix);
    chainStub.recomputeForkChoiceHead.mockReturnValue({slot: SLOTS_PER_EPOCH - 2} as ProtoBlock);
    await Promise.all([
      scheduler.prepareForNextSlot(2 * SLOTS_PER_EPOCH - 1),
      vi.advanceTimersByTimeAsync((config.SLOT_DURATION_MS * 2) / 3),
    ]);
    expect(chainStub.recomputeForkChoiceHead).toHaveBeenCalledOnce();
    expect(regenStub.getBlockSlotState).not.toHaveBeenCalled();
  });

  it("bellatrix - should skip, no block proposer", async () => {
    getForkStub.mockReturnValue(ForkName.bellatrix);
    chainStub.recomputeForkChoiceHead.mockReturnValue({slot: SLOTS_PER_EPOCH - 3} as ProtoBlock);
    const state = new BeaconStateView(generateCachedBellatrixState());
    regenStub.getBlockSlotState.mockResolvedValue(state);
    await Promise.all([
      scheduler.prepareForNextSlot(SLOTS_PER_EPOCH - 1),
      vi.advanceTimersByTimeAsync((config.SLOT_DURATION_MS * 2) / 3),
    ]);
    expect(chainStub.recomputeForkChoiceHead).toHaveBeenCalledOnce();
    expect(regenStub.getBlockSlotState).toHaveBeenCalledOnce();
  });

  it("fulu - should prepare payload and emit payload attributes", async () => {
    const spy = vi.fn();
    chainStub.emitter.on(routes.events.EventType.payloadAttributes, spy);
    const computeStateHashTreeRoot = vi.spyOn(scheduler, "computeStateHashTreeRoot");
    getForkStub.mockReturnValue(ForkName.fulu);
    chainStub.recomputeForkChoiceHead.mockReturnValue({...zeroProtoBlock, slot: SLOTS_PER_EPOCH - 3} as ProtoBlock);
    chainStub.predictProposerHead.mockReturnValue({...zeroProtoBlock, slot: SLOTS_PER_EPOCH - 3} as ProtoBlock);
    forkChoiceStub.getConfirmedBlock.mockReturnValue({...zeroProtoBlock, slot: SLOTS_PER_EPOCH - 3} as ProtoBlock);
    forkChoiceStub.getFinalizedBlock.mockReturnValue({...zeroProtoBlock, slot: SLOTS_PER_EPOCH - 3} as ProtoBlock);
    updateBuilderStatus.mockReturnValue(void 0);
    forkChoiceStub.getFinalizedCheckpoint.mockReturnValue({
      epoch: 0,
      root: new Uint8Array(32),
      rootHex: zeroProtoBlock.blockRoot,
    });
    const fuluConfig = createBeaconConfig(getConfig(ForkName.fulu), new Uint8Array(32));
    const makeState = (slot: number) =>
      new BeaconStateView(
        createCachedBeaconState(generateState({slot}, fuluConfig, true), {config: fuluConfig, pubkeyCache})
      );
    const headState = makeState(SLOTS_PER_EPOCH - 3);
    vi.spyOn(headState, "getBeaconProposer").mockReturnValue(proposerIndex);
    chainStub.getHeadState.mockReturnValue(headState);
    regenStub.getBlockSlotState.mockResolvedValue(makeState(SLOTS_PER_EPOCH - 1));
    beaconProposerCacheStub.has.mockReturnValue(true);
    beaconProposerCacheStub.getOrDefault.mockReturnValue("0x fee recipient address");
    (executionEngineStub as unknown as {payloadIdCache: PayloadIdCache}).payloadIdCache = new PayloadIdCache();

    await Promise.all([
      scheduler.prepareForNextSlot(SLOTS_PER_EPOCH - 2),
      vi.advanceTimersByTimeAsync((config.SLOT_DURATION_MS * 2) / 3),
    ]);

    expect(chainStub.recomputeForkChoiceHead).toHaveBeenCalledOnce();
    expect(regenStub.getBlockSlotState).toHaveBeenCalledOnce();
    expect(chainStub.prepareIzarForkBalances).toHaveBeenCalledOnce();
    expect(updateBuilderStatus).toHaveBeenCalledOnce();
    expect(forkChoiceStub.getFinalizedBlock).toHaveBeenCalledTimes(2);
    expect(executionEngineStub.notifyForkchoiceUpdate).toHaveBeenCalledTimes(1);
    expect(executionEngineStub.notifyForkchoiceUpdate).toHaveBeenCalledWith(
      ForkName.fulu,
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.objectContaining({withdrawals: [], parentBeaconBlockRoot: expect.any(Uint8Array)})
    );
    expect(spy).toHaveBeenCalledTimes(1);
    // payload_attributes must not wait on the EL round trip or the state root warm-up
    expect(spy.mock.invocationCallOrder[0]).toBeLessThan(
      executionEngineStub.notifyForkchoiceUpdate.mock.invocationCallOrder[0]
    );
    expect(spy.mock.invocationCallOrder[0]).toBeLessThan(computeStateHashTreeRoot.mock.invocationCallOrder[0]);
    // attributes computed for the event are reused for the EL payload preparation
    expect(executionEngineStub.notifyForkchoiceUpdate.mock.calls[0][5]).toBe(
      spy.mock.calls[0][0].data.payloadAttributes
    );
    expect(loggerStub.error).not.toHaveBeenCalled();
  });

  it("gloas - should emit payload attributes with the forkchoice hashes sent to the execution layer", async () => {
    const safeBlockHash = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const finalizedBlockHash = "0x2222222222222222222222222222222222222222222222222222222222222222";
    const spy = vi.fn();
    chainStub.emitter.on(routes.events.EventType.payloadAttributes, spy);
    getForkStub.mockReturnValue(ForkName.gloas);
    chainStub.recomputeForkChoiceHead.mockReturnValue({...zeroProtoBlock, slot: SLOTS_PER_EPOCH - 3} as ProtoBlock);
    chainStub.predictProposerHead.mockReturnValue({...zeroProtoBlock, slot: SLOTS_PER_EPOCH - 3} as ProtoBlock);
    forkChoiceStub.getConfirmedBlock.mockReturnValue({
      ...zeroProtoBlock,
      slot: SLOTS_PER_EPOCH - 3,
      parentBlockHash: safeBlockHash,
    } as ProtoBlock);
    forkChoiceStub.getFinalizedBlock.mockReturnValue({
      ...zeroProtoBlock,
      slot: SLOTS_PER_EPOCH - 3,
      parentBlockHash: finalizedBlockHash,
    } as ProtoBlock);
    forkChoiceStub.getFinalizedCheckpoint.mockReturnValue({
      epoch: 0,
      root: new Uint8Array(32),
      rootHex: zeroProtoBlock.blockRoot,
    });
    forkChoiceStub.getBlockHexDefaultStatus.mockReturnValue(null);
    forkChoiceStub.getBlockHexAndBlockHash.mockReturnValue({
      ...zeroProtoBlock,
      executionPayloadBlockHash: zeroProtoBlock.blockRoot,
      executionPayloadGasLimit: 30_000_000,
    } as ProtoBlock);
    const gloasConfig = createBeaconConfig(getConfig(ForkName.gloas), new Uint8Array(32));
    const makeState = (slot: number) =>
      new BeaconStateView(
        createCachedBeaconState(generateState({slot}, gloasConfig, true), {config: gloasConfig, pubkeyCache})
      );
    const headState = makeState(SLOTS_PER_EPOCH - 3);
    vi.spyOn(headState, "getBeaconProposer").mockReturnValue(proposerIndex);
    chainStub.getHeadState.mockReturnValue(headState);
    regenStub.getBlockSlotState.mockResolvedValue(makeState(SLOTS_PER_EPOCH - 1));
    beaconProposerCacheStub.has.mockReturnValue(true);
    beaconProposerCacheStub.getOrDefault.mockReturnValue("0x fee recipient address");
    (executionEngineStub as unknown as {payloadIdCache: PayloadIdCache}).payloadIdCache = new PayloadIdCache();

    await Promise.all([
      scheduler.prepareForNextSlot(SLOTS_PER_EPOCH - 2),
      vi.advanceTimersByTimeAsync((config.SLOT_DURATION_MS * 2) / 3),
    ]);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toMatchObject({
      version: ForkName.gloas,
      data: {safeBlockHash: fromHex(safeBlockHash), finalizedBlockHash: fromHex(finalizedBlockHash)},
    });
    expect(executionEngineStub.notifyForkchoiceUpdate).toHaveBeenCalledWith(
      ForkName.gloas,
      expect.any(String),
      expect.any(String),
      safeBlockHash,
      finalizedBlockHash,
      spy.mock.calls[0][0].data.payloadAttributes
    );
    expect(loggerStub.error).not.toHaveBeenCalled();
  });

  it("gloas - should prepare the payload with the fee recipient and gas limit of the pooled proposer preferences", async () => {
    const pooledFeeRecipient = "0xcccccccccccccccccccccccccccccccccccccccc";
    const spy = vi.fn();
    chainStub.emitter.on(routes.events.EventType.payloadAttributes, spy);
    getForkStub.mockReturnValue(ForkName.gloas);
    const head = {
      ...zeroProtoBlock,
      slot: SLOTS_PER_EPOCH - 3,
      parentBlockHash: zeroProtoBlock.blockRoot,
    } as ProtoBlock;
    chainStub.recomputeForkChoiceHead.mockReturnValue(head);
    chainStub.predictProposerHead.mockReturnValue(head);
    forkChoiceStub.getConfirmedBlock.mockReturnValue(head);
    forkChoiceStub.getFinalizedBlock.mockReturnValue(head);
    forkChoiceStub.getFinalizedCheckpoint.mockReturnValue({
      epoch: 0,
      root: new Uint8Array(32),
      rootHex: zeroProtoBlock.blockRoot,
    });
    forkChoiceStub.getBlockHexDefaultStatus.mockReturnValue(head);
    forkChoiceStub.getDependentRoot.mockReturnValue(zeroProtoBlock.blockRoot);
    const preferences = ssz.gloas.SignedProposerPreferences.defaultValue();
    preferences.message.feeRecipient = fromHex(pooledFeeRecipient);
    preferences.message.targetGasLimit = 60_000_000n;
    vi.mocked(chainStub.proposerPreferencesPool.get).mockReturnValue(preferences);
    const gloasConfig = createBeaconConfig(getConfig(ForkName.gloas), new Uint8Array(32));
    const makeState = (slot: number) =>
      new BeaconStateView(
        createCachedBeaconState(generateState({slot}, gloasConfig, true), {config: gloasConfig, pubkeyCache})
      );
    const headState = makeState(SLOTS_PER_EPOCH - 3);
    vi.spyOn(headState, "getBeaconProposer").mockReturnValue(proposerIndex);
    chainStub.getHeadState.mockReturnValue(headState);
    regenStub.getBlockSlotState.mockResolvedValue(makeState(SLOTS_PER_EPOCH - 1));
    beaconProposerCacheStub.has.mockReturnValue(true);
    beaconProposerCacheStub.getOrDefault.mockReturnValue("0x fee recipient address");
    (executionEngineStub as unknown as {payloadIdCache: PayloadIdCache}).payloadIdCache = new PayloadIdCache();

    await Promise.all([
      scheduler.prepareForNextSlot(SLOTS_PER_EPOCH - 2),
      vi.advanceTimersByTimeAsync((config.SLOT_DURATION_MS * 2) / 3),
    ]);

    expect(chainStub.proposerPreferencesPool.get).toHaveBeenCalledWith(SLOTS_PER_EPOCH - 1, zeroProtoBlock.blockRoot);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].data.payloadAttributes).toMatchObject({
      suggestedFeeRecipient: pooledFeeRecipient,
      targetGasLimit: 60_000_000n,
    });
    expect(executionEngineStub.notifyForkchoiceUpdate).toHaveBeenCalledWith(
      ForkName.gloas,
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.objectContaining({suggestedFeeRecipient: pooledFeeRecipient})
    );
    expect(loggerStub.error).not.toHaveBeenCalled();
  });

  it("post-fulu - should read proposer from head state and dial only the proposer head on reorg", async () => {
    getForkStub.mockReturnValue(ForkName.fulu);
    const headBlock = {...zeroProtoBlock, blockRoot: "0xhead", slot: SLOTS_PER_EPOCH - 3} as ProtoBlock;
    // predicted proposer-boost-reorg: build on the parent block instead of the canonical head
    const proposerHead = {...zeroProtoBlock, blockRoot: "0xparent", slot: SLOTS_PER_EPOCH - 4} as ProtoBlock;
    chainStub.recomputeForkChoiceHead.mockReturnValue(headBlock);
    chainStub.predictProposerHead.mockReturnValue(proposerHead);
    forkChoiceStub.getFinalizedBlock.mockReturnValue({} as ProtoBlock);
    updateBuilderStatus.mockReturnValue(void 0);

    const headState = generateCachedBellatrixState();
    vi.spyOn(headState.epochCtx, "getBeaconProposer").mockReturnValue(proposerIndex);
    chainStub.getHeadState.mockReturnValue(new BeaconStateView(headState));
    regenStub.getBlockSlotState.mockResolvedValue(new BeaconStateView(generateCachedBellatrixState()));
    beaconProposerCacheStub.has.mockReturnValue(true);
    beaconProposerCacheStub.getOrDefault.mockReturnValue("0x fee recipient address");
    (executionEngineStub as unknown as {payloadIdCache: PayloadIdCache}).payloadIdCache = new PayloadIdCache();

    await Promise.all([
      scheduler.prepareForNextSlot(SLOTS_PER_EPOCH - 2),
      vi.advanceTimersByTimeAsync((config.SLOT_DURATION_MS * 2) / 3),
    ]);

    // proposer comes from the head state, so no dial is needed just to learn it
    expect(chainStub.getHeadState).toHaveBeenCalled();
    // a single dial, on the proposer head (reorg parent) - not two dials
    expect(regenStub.getBlockSlotState).toHaveBeenCalledOnce();
    expect(regenStub.getBlockSlotState).toHaveBeenCalledWith(
      proposerHead,
      SLOTS_PER_EPOCH - 1,
      expect.anything(),
      expect.anything()
    );
  });

  it("gloas - should update builder circuit breaker and check builder api status ahead of the slot", async () => {
    // Anchor the fake clock to the start of clockSlot, else msFromSlot resolves against wall time
    // and the scheduled check collapses to a zero delay
    vi.setSystemTime((SLOTS_PER_EPOCH - 2) * config.SLOT_DURATION_MS);
    getForkStub.mockReturnValue(ForkName.gloas);
    const headBlock = {...zeroProtoBlock, blockRoot: "0xhead", slot: SLOTS_PER_EPOCH - 3} as ProtoBlock;
    const proposerHead = {...zeroProtoBlock, blockRoot: "0xparent", slot: SLOTS_PER_EPOCH - 4} as ProtoBlock;
    chainStub.recomputeForkChoiceHead.mockReturnValue(headBlock);
    chainStub.predictProposerHead.mockReturnValue(proposerHead);
    forkChoiceStub.getFinalizedBlock.mockReturnValue({} as ProtoBlock);
    const state = generateCachedBellatrixState();
    vi.spyOn(state.epochCtx, "getBeaconProposer").mockReturnValue(proposerIndex);
    // post-fulu (gloas): proposer is read from the head state, not from a dialed prepare state
    chainStub.getHeadState.mockReturnValue(new BeaconStateView(state));
    regenStub.getBlockSlotState.mockResolvedValue(new BeaconStateView(state));
    beaconProposerCacheStub.has.mockReturnValue(true);
    beaconProposerCacheStub.getOrDefault.mockReturnValue("0x fee recipient address");
    (executionEngineStub as unknown as {payloadIdCache: PayloadIdCache}).payloadIdCache = new PayloadIdCache();

    await Promise.all([
      scheduler.prepareForNextSlot(SLOTS_PER_EPOCH - 2),
      vi.advanceTimersByTimeAsync((config.SLOT_DURATION_MS * 2) / 3),
    ]);

    expect(chainStub.builderCircuitBreaker.update).toHaveBeenCalledWith(SLOTS_PER_EPOCH - 2, proposerHead);
    expect(chainStub.builderCircuitBreaker.updateBans).toHaveBeenCalledWith(SLOTS_PER_EPOCH - 2);
    // The ban check reads attestation scores updated by recomputing the head
    expect(chainStub.builderCircuitBreaker.updateBans.mock.invocationCallOrder[0]).toBeGreaterThan(
      chainStub.recomputeForkChoiceHead.mock.invocationCallOrder[0]
    );
    // The legacy pre-gloas builder status path stays untouched
    expect(updateBuilderStatus).not.toHaveBeenCalled();

    // Past PREPARE_NEXT_SLOT_BPS but before the check is due, an undelayed check would have run
    await vi.advanceTimersByTimeAsync(config.SLOT_DURATION_MS / 12);
    expect(chainStub.builderApiClient.checkStatus).not.toHaveBeenCalled();

    // Past BUILDER_STATUS_CHECK_BEFORE_SLOT_BPS, connections are warmed before bids are requested
    await vi.advanceTimersByTimeAsync(config.SLOT_DURATION_MS / 4);
    expect(chainStub.builderApiClient.checkStatus).toHaveBeenCalled();
  });

  describe("gloas - re-prepare after the scheduled run", () => {
    const clockSlot = SLOTS_PER_EPOCH - 2;
    const prepareSlot = clockSlot + 1;
    const fullParentHash = toRootHex(new Uint8Array(32).fill(0xaa));
    const emptyParentHash = toRootHex(new Uint8Array(32).fill(0xbb));
    const feeRecipient = "0xcccccccccccccccccccccccccccccccccccccccc";
    const head = {
      ...zeroProtoBlock,
      slot: clockSlot,
      blockRoot: toRootHex(new Uint8Array(32).fill(0x11)),
      executionPayloadBlockHash: fullParentHash,
      parentBlockHash: emptyParentHash,
    } as ProtoBlock;
    let prepareState: BeaconStateView;

    beforeEach(() => {
      // Anchor the fake clock to the start of clockSlot so the events below land in that slot
      vi.setSystemTime(clockSlot * config.SLOT_DURATION_MS);
      getForkStub.mockReturnValue(ForkName.gloas);
      chainStub.recomputeForkChoiceHead.mockReturnValue(head);
      chainStub.predictProposerHead.mockReturnValue(head);
      forkChoiceStub.getConfirmedBlock.mockReturnValue(head);
      forkChoiceStub.getFinalizedBlock.mockReturnValue(head);
      forkChoiceStub.getFinalizedCheckpoint.mockReturnValue({
        epoch: 0,
        root: new Uint8Array(32),
        rootHex: zeroProtoBlock.blockRoot,
      });
      forkChoiceStub.getBlockHexDefaultStatus.mockReturnValue(head);
      forkChoiceStub.getBlockHexAndBlockHash.mockReturnValue({
        ...head,
        executionPayloadGasLimit: 30_000_000,
      } as ProtoBlock);
      forkChoiceStub.getDependentRoot.mockReturnValue(zeroProtoBlock.blockRoot);
      forkChoiceStub.getPtcQuorum.mockReturnValue(null);
      chainStub.getParentExecutionRequests.mockResolvedValue(ssz.gloas.ExecutionRequests.defaultValue());
      const gloasConfig = createBeaconConfig(getConfig(ForkName.gloas), new Uint8Array(32));
      const makeState = (slot: number) => {
        const state = generateState({slot}, gloasConfig, true) as BeaconStateGloas;
        state.latestExecutionPayloadBid.blockHash = fromHex(fullParentHash);
        state.latestExecutionPayloadBid.parentBlockHash = fromHex(emptyParentHash);
        state.commit();
        return new BeaconStateView(createCachedBeaconState(state, {config: gloasConfig, pubkeyCache}));
      };
      const headState = makeState(clockSlot);
      vi.spyOn(headState, "getBeaconProposer").mockReturnValue(proposerIndex);
      chainStub.getHeadState.mockReturnValue(headState);
      prepareState = makeState(prepareSlot);
      regenStub.getBlockSlotState.mockResolvedValue(prepareState);
      beaconProposerCacheStub.has.mockReturnValue(true);
      beaconProposerCacheStub.getOrDefault.mockReturnValue(feeRecipient);
      (executionEngineStub as unknown as {payloadIdCache: PayloadIdCache}).payloadIdCache = new PayloadIdCache();
    });

    async function runScheduled(): Promise<void> {
      await Promise.all([
        scheduler.prepareForNextSlot(clockSlot),
        vi.advanceTimersByTimeAsync((config.SLOT_DURATION_MS * 2) / 3),
      ]);
    }

    /** Let the event-driven re-prepare run through its awaited mocks */
    async function flush(): Promise<void> {
      for (let i = 0; i < 10; i++) {
        await Promise.resolve();
      }
    }

    function fcuParentHashes(): string[] {
      return executionEngineStub.notifyForkchoiceUpdate.mock.calls.map((call) => call[2]);
    }

    function emitPtcQuorum(slot: number, verdict: boolean): void {
      chainStub.emitter.emit(ChainEvent.forkChoicePtcQuorum, {
        blockRoot: head.blockRoot,
        slot,
        verdict,
        payloadPresent: verdict,
        blobDataAvailable: verdict,
      });
    }

    function emitPayloadImported(seenSecIntoSlot: number): void {
      vi.mocked(chainStub.seenPayloadEnvelopeInputCache.get).mockReturnValue({
        hasPayloadEnvelope: () => true,
        hasAllData: () => true,
        getPayloadEnvelopeSource: () => ({
          seenTimestampSec: (clockSlot * config.SLOT_DURATION_MS) / 1000 + seenSecIntoSlot,
        }),
      } as unknown as ReturnType<MockedBeaconChain["seenPayloadEnvelopeInputCache"]["get"]>);
      chainStub.emitter.emit(routes.events.EventType.executionPayload, {
        slot: clockSlot,
        builderIndex: 0,
        blockHash: fullParentHash,
        blockRoot: head.blockRoot,
        executionOptimistic: false,
      });
    }

    it("re-prepares on the empty parent when the PTC votes the head payload absent", async () => {
      forkChoiceStub.shouldBuildOnFull.mockReturnValue(true);
      await runScheduled();
      expect(fcuParentHashes()).toEqual([fullParentHash]);

      forkChoiceStub.shouldBuildOnFull.mockReturnValue(false);
      emitPtcQuorum(clockSlot, false);
      await flush();

      expect(fcuParentHashes()).toEqual([fullParentHash, emptyParentHash]);
      expect(loggerStub.error).not.toHaveBeenCalled();
    });

    it("does not re-prepare when the PTC verdict confirms the prepared parent", async () => {
      forkChoiceStub.shouldBuildOnFull.mockReturnValue(true);
      await runScheduled();

      emitPtcQuorum(clockSlot, true);
      await flush();

      expect(fcuParentHashes()).toEqual([fullParentHash]);
      expect(regenStub.getBlockSlotState).toHaveBeenCalledOnce();
    });

    it("re-prepares on the full parent when a timely payload is imported after the scheduled run", async () => {
      forkChoiceStub.shouldBuildOnFull.mockReturnValue(false);
      await runScheduled();
      expect(fcuParentHashes()).toEqual([emptyParentHash]);

      forkChoiceStub.shouldBuildOnFull.mockReturnValue(true);
      emitPayloadImported(config.getPayloadDueMs(ForkName.gloas) / 1000 - 1);
      await flush();

      expect(fcuParentHashes()).toEqual([emptyParentHash, fullParentHash]);
      expect(loggerStub.error).not.toHaveBeenCalled();
    });

    it("does not re-prepare on a payload imported after the payload deadline", async () => {
      forkChoiceStub.shouldBuildOnFull.mockReturnValue(false);
      await runScheduled();

      forkChoiceStub.shouldBuildOnFull.mockReturnValue(true);
      emitPayloadImported(config.getPayloadDueMs(ForkName.gloas) / 1000 + 1);
      await flush();

      expect(fcuParentHashes()).toEqual([emptyParentHash]);
    });

    it("re-prepares on a late payload the PTC already voted present", async () => {
      forkChoiceStub.shouldBuildOnFull.mockReturnValue(false);
      await runScheduled();

      forkChoiceStub.shouldBuildOnFull.mockReturnValue(true);
      forkChoiceStub.getPtcQuorum.mockReturnValue({payloadPresent: true, blobDataAvailable: true});
      emitPayloadImported(config.getPayloadDueMs(ForkName.gloas) / 1000 + 1);
      await flush();

      expect(fcuParentHashes()).toEqual([emptyParentHash, fullParentHash]);
    });

    it("ignores a PTC verdict for another slot", async () => {
      forkChoiceStub.shouldBuildOnFull.mockReturnValue(true);
      await runScheduled();

      forkChoiceStub.shouldBuildOnFull.mockReturnValue(false);
      emitPtcQuorum(clockSlot - 1, false);
      await flush();

      expect(fcuParentHashes()).toEqual([fullParentHash]);
    });

    it("re-emits the payload attributes on the new parent when not proposing", async () => {
      const spy = vi.fn();
      chainStub.emitter.on(routes.events.EventType.payloadAttributes, spy);
      beaconProposerCacheStub.has.mockReturnValue(false);
      forkChoiceStub.shouldBuildOnFull.mockReturnValue(true);
      await runScheduled();

      forkChoiceStub.shouldBuildOnFull.mockReturnValue(false);
      emitPtcQuorum(clockSlot, false);
      await flush();

      expect(spy.mock.calls.map((call) => toRootHex(call[0].data.parentBlockHash))).toEqual([
        fullParentHash,
        emptyParentHash,
      ]);
      expect(fcuParentHashes()).toEqual([]);
      expect(chainStub.predictProposerHead).not.toHaveBeenCalled();
      expect(loggerStub.error).not.toHaveBeenCalled();
    });

    it("does not re-prepare without a payload or payload attributes prepared for the next slot", async () => {
      beaconProposerCacheStub.has.mockReturnValue(false);
      await runScheduled();
      expect(fcuParentHashes()).toEqual([]);

      emitPtcQuorum(clockSlot, false);
      await flush();

      expect(fcuParentHashes()).toEqual([]);
    });

    it("runs a re-prepare requested during the scheduled run after it", async () => {
      forkChoiceStub.shouldBuildOnFull.mockReturnValueOnce(true).mockReturnValue(false);
      // The verdict lands while the scheduled run awaits its forkchoiceUpdated call
      executionEngineStub.notifyForkchoiceUpdate.mockImplementationOnce(async () => {
        emitPtcQuorum(clockSlot, false);
        return "0x0000000000000001";
      });
      await runScheduled();
      await flush();

      expect(fcuParentHashes()).toEqual([fullParentHash, emptyParentHash]);
      expect(loggerStub.error).not.toHaveBeenCalled();
    });

    it("re-prepares after the forkchoiceUpdated of the scheduled run failed", async () => {
      forkChoiceStub.shouldBuildOnFull.mockReturnValue(true);
      executionEngineStub.notifyForkchoiceUpdate.mockRejectedValueOnce(new Error("engine unavailable"));
      await runScheduled();
      expect(fcuParentHashes()).toEqual([fullParentHash]);

      forkChoiceStub.shouldBuildOnFull.mockReturnValue(false);
      emitPtcQuorum(clockSlot, false);
      await flush();

      expect(fcuParentHashes()).toEqual([fullParentHash, emptyParentHash]);
    });

    it("retries a failed re-prepare on the next trigger even if its inputs are unchanged", async () => {
      forkChoiceStub.shouldBuildOnFull.mockReturnValue(false);
      await runScheduled();
      expect(fcuParentHashes()).toEqual([emptyParentHash]);

      forkChoiceStub.shouldBuildOnFull.mockReturnValue(true);
      executionEngineStub.notifyForkchoiceUpdate.mockRejectedValueOnce(new Error("engine syncing"));
      emitPayloadImported(config.getPayloadDueMs(ForkName.gloas) / 1000 - 1);
      await flush();
      expect(fcuParentHashes()).toEqual([emptyParentHash, fullParentHash]);

      emitPtcQuorum(clockSlot, true);
      await flush();
      expect(fcuParentHashes()).toEqual([emptyParentHash, fullParentHash, fullParentHash]);
    });

    it("drops a re-prepare whose state is ready only after the proposal slot started", async () => {
      const spy = vi.fn();
      chainStub.emitter.on(routes.events.EventType.payloadAttributes, spy);
      forkChoiceStub.shouldBuildOnFull.mockReturnValue(true);
      await runScheduled();
      expect(spy).toHaveBeenCalledOnce();

      forkChoiceStub.shouldBuildOnFull.mockReturnValue(false);
      regenStub.getBlockSlotState.mockImplementationOnce(async () => {
        vi.setSystemTime(prepareSlot * config.SLOT_DURATION_MS);
        return prepareState;
      });
      emitPtcQuorum(clockSlot, false);
      await flush();

      expect(regenStub.getBlockSlotState).toHaveBeenCalledTimes(2);
      expect(fcuParentHashes()).toEqual([fullParentHash]);
      expect(spy).toHaveBeenCalledOnce();
      expect(loggerStub.error).not.toHaveBeenCalled();
    });

    it("skips a re-prepare that would only re-emit payload attributes nobody listens to", async () => {
      const spy = vi.fn();
      chainStub.emitter.on(routes.events.EventType.payloadAttributes, spy);
      beaconProposerCacheStub.has.mockReturnValue(false);
      forkChoiceStub.shouldBuildOnFull.mockReturnValue(true);
      await runScheduled();
      expect(spy).toHaveBeenCalledOnce();

      chainStub.emitter.off(routes.events.EventType.payloadAttributes, spy);
      forkChoiceStub.shouldBuildOnFull.mockReturnValue(false);
      emitPtcQuorum(clockSlot, false);
      await flush();

      expect(regenStub.getBlockSlotState).toHaveBeenCalledOnce();
      expect(spy).toHaveBeenCalledOnce();
    });

    it("drops a request that arrives before the scheduled run starts", async () => {
      forkChoiceStub.shouldBuildOnFull.mockReturnValue(false);
      const scheduled = scheduler.prepareForNextSlot(clockSlot);
      await vi.advanceTimersByTimeAsync(config.SLOT_DURATION_MS / 3);
      emitPtcQuorum(clockSlot, false);
      await vi.advanceTimersByTimeAsync(config.SLOT_DURATION_MS / 3);
      await scheduled;
      await flush();

      // The scheduled run already sees the verdict, there is nothing to re-evaluate after it
      expect(fcuParentHashes()).toEqual([emptyParentHash]);
      expect(chainStub.recomputeForkChoiceHead).toHaveBeenCalledOnce();
    });

    it("opens bid streams for the prepared parent unless the circuit breaker is active", async () => {
      const proposerPubkey = Buffer.alloc(48, 0x42);
      vi.spyOn(chainStub.pubkeyCache, "getPubkeyBytesOrThrow").mockReturnValue(proposerPubkey);
      const {openBidStreams} = chainStub.builderApiClient;
      const context = {slot: prepareSlot, parentRoot: fromHex(head.blockRoot), proposerPubkey};

      forkChoiceStub.shouldBuildOnFull.mockReturnValue(true);
      await runScheduled();
      expect(openBidStreams).toHaveBeenLastCalledWith({...context, parentHash: fromHex(fullParentHash)});

      forkChoiceStub.shouldBuildOnFull.mockReturnValue(false);
      emitPtcQuorum(clockSlot, false);
      await flush();
      expect(openBidStreams).toHaveBeenLastCalledWith({...context, parentHash: fromHex(emptyParentHash)});

      chainStub.builderCircuitBreaker.isCurrentlyActive.mockReturnValue(true);
      forkChoiceStub.shouldBuildOnFull.mockReturnValue(true);
      emitPtcQuorum(clockSlot, true);
      await flush();
      expect(fcuParentHashes()).toHaveLength(3);
      expect(openBidStreams).toHaveBeenCalledTimes(2);
    });

    it("prepares the payload of an izar proposer, which has no BLS key", async () => {
      getForkStub.mockReturnValue(ForkName.izar);
      vi.spyOn(chainStub.pubkeyCache, "getPubkeyBytesOrThrow").mockImplementation((index) => {
        throw Error(`pubkeyCache: index ${index} not found`);
      });
      vi.spyOn(chainStub.pubkeyCache, "getXmssPubkey").mockReturnValue(new Uint8Array(XMSS_PUBKEY_SIZE).fill(0x42));

      forkChoiceStub.shouldBuildOnFull.mockReturnValue(true);
      await runScheduled();

      expect(loggerStub.error).not.toHaveBeenCalled();
      expect(fcuParentHashes()).toEqual([fullParentHash]);
      expect(chainStub.builderApiClient.openBidStreams).toHaveBeenLastCalledWith({
        slot: prepareSlot,
        parentHash: fromHex(fullParentHash),
        parentRoot: fromHex(head.blockRoot),
        proposerPubkey: new Uint8Array(48).fill(0x42, 48 - XMSS_PUBKEY_SIZE),
      });
    });
  });
});
