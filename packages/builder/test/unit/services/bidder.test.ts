import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {SecretKey} from "@lodestar/native/blst";
import {ForkName, type ForkPostGloas} from "@lodestar/params";
import {BuilderStatus, ssz} from "@lodestar/types";
import {defer, toHex, toRootHex} from "@lodestar/utils";
import {
  Bidder,
  MAX_PENDING_PAYLOAD_ATTRIBUTES,
  MIN_BUILD_TIME,
  PayloadAttributesEvent,
} from "../../../src/services/bidder.js";
import {BidLedger} from "../../../src/services/bidLedger.js";
import {ProportionalBidPolicy} from "../../../src/services/bidPolicy.js";
import {BuilderSigner} from "../../../src/services/builderSigner.js";
import {HeadTracker} from "../../../src/services/headTracker.js";
import {PayloadStore} from "../../../src/services/payloadStore.js";
import {ProposerPreferencesTracker} from "../../../src/services/proposerPreferencesTracker.js";
import {getApiClientStub, mockApiResponse} from "../utils/apiStub.js";
import {biddingOptions, createBiddingModules, getPayloadSourceStub} from "../utils/bidding.js";
import {ClockMock} from "../utils/clock.js";
import {getMockedLogger} from "../utils/logger.js";
import {mockBuiltPayload} from "../utils/payload.js";

const slot = 1;
const builderIndex = 1;
const dependentRoot = toRootHex(Buffer.alloc(32, 7));
const parentBlockRoot = Buffer.alloc(32, 4);
const parentBlockHash = Buffer.alloc(32, 5);
const prevRandao = Buffer.alloc(32, 6);
const proposerFeeRecipient = Buffer.alloc(20, 8);
// ClockMock is at the start of slot 0, the deadline is at 85% of that slot
const msToDeadline = 10_200;
// The attestation deadline is at 25% of the proposal slot
const attestationDueMs = 3000;

describe("Bidder", () => {
  let api: ReturnType<typeof getApiClientStub>;
  let logger: ReturnType<typeof getMockedLogger>;
  let payloadSource: ReturnType<typeof getPayloadSourceStub>;
  let payloadStore: PayloadStore;
  let proposerPreferencesTracker: ProposerPreferencesTracker;
  let headTracker: HeadTracker;
  let clock: ClockMock;
  let controller: AbortController;

  beforeEach(() => {
    vi.useFakeTimers({now: 0});
    api = getApiClientStub();
    api.validator.getProposerDutiesV2.mockResolvedValue(
      mockApiResponse({data: [], meta: {executionOptimistic: false, dependentRoot}})
    );
    api.beacon.publishExecutionPayloadBid.mockResolvedValue(mockApiResponse({}));
    logger = getMockedLogger();
    payloadSource = getPayloadSourceStub();
    payloadSource.prepare.mockResolvedValue({sourceId: "el", fork: ForkName.gloas, payloadId: "0x01"});
    payloadSource.getPayload.mockResolvedValue({
      ...mockBuiltPayload({slot, parentHash: parentBlockHash, parentBlockRoot, prevRandao}),
      fork: ForkName.gloas,
    });
    payloadStore = new PayloadStore();
    proposerPreferencesTracker = new ProposerPreferencesTracker();
    headTracker = new HeadTracker();
    clock = new ClockMock();
    controller = new AbortController();
  });

  afterEach(() => {
    controller.abort();
    vi.useRealTimers();
  });

  function createBidder(
    getBuilderStatus?: () => {
      status: BuilderStatus | undefined;
      balance: number | undefined;
      pendingPaymentsGwei: number;
    },
    fork: ForkPostGloas = ForkName.gloas
  ): {
    bidder: Bidder;
    ledger: BidLedger;
  } {
    const config = getConfig(fork);
    const secretKey = SecretKey.fromBytes(Buffer.alloc(32, 1));
    return createBiddingModules({
      api,
      config,
      logger,
      clock,
      builderSigner: new BuilderSigner(createBeaconConfig(config, Buffer.alloc(32)), {
        secretKey,
        publicKey: secretKey.toPublicKey(),
      }),
      proposerPreferencesTracker,
      headTracker,
      payloadStore,
      payloadSource,
      signal: controller.signal,
      index: builderIndex,
      getBuilderStatus,
    });
  }

  function addProposerPreferences(): void {
    const preferences = ssz.gloas.SignedProposerPreferences.defaultValue();
    preferences.message.proposalSlot = slot;
    preferences.message.dependentRoot = Buffer.alloc(32, 7);
    preferences.message.feeRecipient = proposerFeeRecipient;
    preferences.message.targetGasLimit = 60_000_000n;
    proposerPreferencesTracker.onProposerPreferences(preferences);
  }

  function announceHead(headSlot: number): void {
    headTracker.onHead({
      slot: headSlot,
      block: toRootHex(Buffer.alloc(32, 10 + headSlot)),
      state: toRootHex(Buffer.alloc(32, 1)),
      payloadStatus: "empty",
      epochTransition: false,
      currentEpochDependentRoot: dependentRoot,
      nextEpochDependentRoot: toRootHex(Buffer.alloc(32, 8)),
      executionOptimistic: false,
    });
  }

  function payloadAttributesEvent(parent = {root: parentBlockRoot, hash: parentBlockHash}): PayloadAttributesEvent {
    const data = ssz.gloas.SSEPayloadAttributes.defaultValue();
    data.proposalSlot = slot;
    data.parentBlockRoot = parent.root;
    data.parentBlockHash = parent.hash;
    data.safeBlockHash = Buffer.alloc(32, 2);
    data.finalizedBlockHash = Buffer.alloc(32, 3);
    data.payloadAttributes.prevRandao = prevRandao;
    data.payloadAttributes.targetGasLimit = 30_000_000n;
    return {version: ForkName.gloas, data};
  }

  it.each([ForkName.gloas, ForkName.heze] as const)(
    "builds on the emitted parent and publishes a %s bid at the deadline",
    async (fork) => {
      payloadSource.prepare.mockResolvedValue({sourceId: "el", fork, payloadId: "0x01"});
      payloadSource.getPayload.mockResolvedValue({
        ...mockBuiltPayload({slot, parentHash: parentBlockHash, parentBlockRoot, prevRandao}),
        fork,
      });
      addProposerPreferences();
      const {bidder, ledger} = createBidder(undefined, fork);

      const bidding = bidder.onPayloadAttributes({...payloadAttributesEvent(), version: fork});
      await vi.advanceTimersByTimeAsync(msToDeadline - 1);
      expect(payloadSource.prepare).toHaveBeenCalledExactlyOnceWith(
        {
          fork,
          forkchoiceState: {
            headBlockHash: toRootHex(parentBlockHash),
            safeBlockHash: toRootHex(Buffer.alloc(32, 2)),
            finalizedBlockHash: toRootHex(Buffer.alloc(32, 3)),
          },
          payloadAttributes: expect.objectContaining({
            prevRandao,
            suggestedFeeRecipient: toHex(Buffer.alloc(20, 9)),
            targetGasLimit: 60_000_000n,
          }),
        },
        expect.any(AbortSignal)
      );
      expect(payloadSource.getPayload).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await bidding;

      expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
      const {signedExecutionPayloadBid} = api.beacon.publishExecutionPayloadBid.mock.calls[0][0];
      expect(signedExecutionPayloadBid.message).toMatchObject({
        slot,
        builderIndex,
        parentBlockRoot,
        parentBlockHash,
        prevRandao,
        feeRecipient: proposerFeeRecipient,
        // 90% of the 1 ETH payload value
        value: 900_000_000,
      });
      const blockHash = toRootHex(signedExecutionPayloadBid.message.blockHash);
      expect(payloadStore.has(blockHash)).toBe(true);
      expect(ledger.hasSubmitted(slot, toRootHex(parentBlockHash), toRootHex(parentBlockRoot))).toBe(true);
      expect(logger.error).not.toHaveBeenCalled();
    }
  );

  it.each([
    {valueWei: 0n, expectedGwei: 0},
    {valueWei: 1n, expectedGwei: 1},
    {valueWei: 999_999_999n, expectedGwei: 1},
    {valueWei: 1_000_000_000n, expectedGwei: 1},
    {valueWei: 1_000_000_001n, expectedGwei: 2},
    {valueWei: 6_329_500_415_070_042n, expectedGwei: 6_329_501},
  ])("rounds a payload value of $valueWei wei up to $expectedGwei gwei", async ({valueWei, expectedGwei}) => {
    addProposerPreferences();
    payloadSource.getPayload.mockResolvedValue({
      ...mockBuiltPayload({slot, parentHash: parentBlockHash, parentBlockRoot, prevRandao}),
      fork: ForkName.gloas,
      executionPayloadValue: valueWei,
    });
    const computeValue = vi.spyOn(ProportionalBidPolicy.prototype, "computeValue");
    const {bidder} = createBidder();

    const bidding = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(msToDeadline);
    await bidding;

    expect(computeValue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({payloadValueGwei: expectedGwei}));
    computeValue.mockRestore();
  });

  it("passes the proposal slot to the bid policy", async () => {
    addProposerPreferences();
    const computeValue = vi.spyOn(ProportionalBidPolicy.prototype, "computeValue");
    const {bidder} = createBidder();

    const bidding = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(msToDeadline);
    await bidding;

    expect(computeValue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({slot}));
    computeValue.mockRestore();
  });

  it("takes the dependent root from the tracked parent head instead of fetching proposer duties", async () => {
    addProposerPreferences();
    headTracker.onHead({
      slot: 0,
      block: toRootHex(parentBlockRoot),
      state: toRootHex(Buffer.alloc(32, 1)),
      payloadStatus: "full",
      epochTransition: false,
      currentEpochDependentRoot: dependentRoot,
      nextEpochDependentRoot: toRootHex(Buffer.alloc(32, 8)),
      executionOptimistic: false,
    });
    const {bidder} = createBidder();

    const bidding = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(msToDeadline);
    await bidding;

    expect(api.validator.getProposerDutiesV2).not.toHaveBeenCalled();
    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
  });

  it("bids once for repeated payload attributes of the same parent", async () => {
    addProposerPreferences();
    const {bidder} = createBidder();

    const first = bidder.onPayloadAttributes(payloadAttributesEvent());
    const duplicate = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(msToDeadline);
    await Promise.all([first, duplicate]);
    await bidder.onPayloadAttributes(payloadAttributesEvent());

    expect(payloadSource.prepare).toHaveBeenCalledOnce();
    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("aborts the build on a superseded parent payload variant", async () => {
    addProposerPreferences();
    const {bidder, ledger} = createBidder();
    const otherParentBlockHash = Buffer.alloc(32, 10);

    const superseded = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(0);
    expect(payloadSource.prepare).toHaveBeenCalledOnce();
    payloadSource.getPayload.mockResolvedValue({
      ...mockBuiltPayload({slot, parentHash: otherParentBlockHash, parentBlockRoot, prevRandao}),
      fork: ForkName.gloas,
    });
    const bidding = bidder.onPayloadAttributes(
      payloadAttributesEvent({root: parentBlockRoot, hash: otherParentBlockHash})
    );
    await vi.advanceTimersByTimeAsync(msToDeadline);
    await Promise.all([superseded, bidding]);

    expect(payloadSource.prepare).toHaveBeenCalledTimes(2);
    expect(payloadSource.getPayload).toHaveBeenCalledOnce();
    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
    const {signedExecutionPayloadBid} = api.beacon.publishExecutionPayloadBid.mock.calls[0][0];
    expect(signedExecutionPayloadBid.message.parentBlockHash).toEqual(otherParentBlockHash);
    expect(ledger.hasSubmitted(slot, toRootHex(parentBlockHash), toRootHex(parentBlockRoot))).toBe(false);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("bids on a parent payload variant that is selected again", async () => {
    addProposerPreferences();
    const {bidder, ledger} = createBidder();
    const otherParent = {root: parentBlockRoot, hash: Buffer.alloc(32, 10)};

    const first = bidder.onPayloadAttributes(payloadAttributesEvent());
    const other = bidder.onPayloadAttributes(payloadAttributesEvent(otherParent));
    const again = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(msToDeadline);
    await Promise.all([first, other, again]);

    expect(payloadSource.getPayload).toHaveBeenCalledOnce();
    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
    expect(ledger.hasSubmitted(slot, toRootHex(parentBlockHash), toRootHex(parentBlockRoot))).toBe(true);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("does not start a build that was superseded while fetching the dependent root", async () => {
    addProposerPreferences();
    const {bidder} = createBidder();
    const otherParentBlockHash = Buffer.alloc(32, 10);
    const pendingDuties = defer<Awaited<ReturnType<typeof api.validator.getProposerDutiesV2>>>();
    api.validator.getProposerDutiesV2.mockReturnValueOnce(pendingDuties.promise);
    payloadSource.getPayload.mockResolvedValue({
      ...mockBuiltPayload({slot, parentHash: otherParentBlockHash, parentBlockRoot, prevRandao}),
      fork: ForkName.gloas,
    });

    const superseded = bidder.onPayloadAttributes(payloadAttributesEvent());
    const bidding = bidder.onPayloadAttributes(
      payloadAttributesEvent({root: parentBlockRoot, hash: otherParentBlockHash})
    );
    pendingDuties.resolve(mockApiResponse({data: [], meta: {executionOptimistic: false, dependentRoot}}));
    await vi.advanceTimersByTimeAsync(msToDeadline);
    await Promise.all([superseded, bidding]);

    expect(payloadSource.prepare).toHaveBeenCalledOnce();
    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("keeps the build on a different parent block", async () => {
    addProposerPreferences();
    const {bidder} = createBidder();

    const otherParentBlockRoot = Buffer.alloc(32, 11);
    // The block hash of a payload depends on the parent block it is built on
    for (const root of [parentBlockRoot, otherParentBlockRoot]) {
      payloadSource.getPayload.mockResolvedValueOnce({
        ...mockBuiltPayload({slot, parentHash: parentBlockHash, parentBlockRoot: root, prevRandao}),
        fork: ForkName.gloas,
      });
    }

    const first = bidder.onPayloadAttributes(payloadAttributesEvent());
    const other = bidder.onPayloadAttributes(
      payloadAttributesEvent({root: otherParentBlockRoot, hash: parentBlockHash})
    );
    await vi.advanceTimersByTimeAsync(msToDeadline);
    await Promise.all([first, other]);

    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledTimes(2);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("bids on another parent payload variant emitted after the bid deadline", async () => {
    addProposerPreferences();
    const {bidder, ledger} = createBidder();
    const otherParentBlockHash = Buffer.alloc(32, 10);
    const pendingPayload = defer<Awaited<ReturnType<typeof payloadSource.getPayload>>>();
    payloadSource.getPayload.mockReturnValueOnce(pendingPayload.promise);

    const superseded = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(msToDeadline);
    expect(payloadSource.getPayload).toHaveBeenCalledOnce();
    // The bid deadline is 1800 ms before the proposal slot
    vi.spyOn(clock, "msToSlot").mockReturnValue(1800);
    payloadSource.getPayload.mockResolvedValue({
      ...mockBuiltPayload({slot, parentHash: otherParentBlockHash, parentBlockRoot, prevRandao}),
      fork: ForkName.gloas,
    });
    const bidding = bidder.onPayloadAttributes(
      payloadAttributesEvent({root: parentBlockRoot, hash: otherParentBlockHash})
    );
    pendingPayload.resolve({
      ...mockBuiltPayload({slot, parentHash: parentBlockHash, parentBlockRoot, prevRandao}),
      fork: ForkName.gloas,
    });
    await vi.advanceTimersByTimeAsync(MIN_BUILD_TIME);
    await Promise.all([superseded, bidding]);

    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
    const {signedExecutionPayloadBid} = api.beacon.publishExecutionPayloadBid.mock.calls[0][0];
    expect(signedExecutionPayloadBid.message.parentBlockHash).toEqual(otherParentBlockHash);
    expect(ledger.hasSubmitted(slot, toRootHex(parentBlockHash), toRootHex(parentBlockRoot))).toBe(false);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("aborts a build retrieving its payload when superseded while the slot can no longer be bid on", async () => {
    addProposerPreferences();
    const {bidder, ledger} = createBidder();
    const pendingPayload = defer<Awaited<ReturnType<typeof payloadSource.getPayload>>>();
    payloadSource.getPayload.mockReturnValueOnce(pendingPayload.promise);

    const superseded = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(msToDeadline);
    expect(payloadSource.getPayload).toHaveBeenCalledOnce();
    // Not enough time left to build another payload until the attestation deadline
    vi.spyOn(clock, "msToSlot").mockReturnValue(-(attestationDueMs - MIN_BUILD_TIME + 1));
    await bidder.onPayloadAttributes(payloadAttributesEvent({root: parentBlockRoot, hash: Buffer.alloc(32, 10)}));
    pendingPayload.resolve({
      ...mockBuiltPayload({slot, parentHash: parentBlockHash, parentBlockRoot, prevRandao}),
      fork: ForkName.gloas,
    });
    await superseded;

    expect(payloadSource.prepare).toHaveBeenCalledOnce();
    expect(api.beacon.publishExecutionPayloadBid).not.toHaveBeenCalled();
    expect(ledger.hasSubmitted(slot, toRootHex(parentBlockHash), toRootHex(parentBlockRoot))).toBe(false);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("aborts the build on another parent payload variant if a variant that was bid on is selected again", async () => {
    addProposerPreferences();
    const {bidder, ledger} = createBidder();
    const otherParentBlockHash = Buffer.alloc(32, 10);

    const bidding = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(msToDeadline);
    await bidding;
    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();

    // The bid deadline is 1800 ms before the proposal slot
    vi.spyOn(clock, "msToSlot").mockReturnValue(1800);
    payloadSource.getPayload.mockResolvedValue({
      ...mockBuiltPayload({slot, parentHash: otherParentBlockHash, parentBlockRoot, prevRandao}),
      fork: ForkName.gloas,
    });
    const superseded = bidder.onPayloadAttributes(
      payloadAttributesEvent({root: parentBlockRoot, hash: otherParentBlockHash})
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(payloadSource.prepare).toHaveBeenCalledTimes(2);
    await bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(MIN_BUILD_TIME);
    await superseded;

    expect(payloadSource.prepare).toHaveBeenCalledTimes(2);
    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
    expect(ledger.hasSubmitted(slot, toRootHex(otherParentBlockHash), toRootHex(parentBlockRoot))).toBe(false);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("does not build without proposer preferences", async () => {
    const {bidder} = createBidder();

    await bidder.onPayloadAttributes(payloadAttributesEvent());

    expect(payloadSource.prepare).not.toHaveBeenCalled();
    expect(api.beacon.publishExecutionPayloadBid).not.toHaveBeenCalled();
  });

  describe("proposer preferences received after the payload attributes", () => {
    const missingPreferences = "No proposer preferences known for slot, not bidding";

    it("bids once the proposer preferences of the slot are known", async () => {
      const {bidder} = createBidder();
      await bidder.onPayloadAttributes(payloadAttributesEvent());

      addProposerPreferences();
      const bidding = bidder.onProposerPreferences(slot);
      await vi.advanceTimersByTimeAsync(msToDeadline);
      await bidding;

      expect(payloadSource.prepare).toHaveBeenCalledOnce();
      expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();

      // Not bid on again
      await bidder.onProposerPreferences(slot);
      expect(payloadSource.prepare).toHaveBeenCalledOnce();
    });

    it("bids if preferences of several slots were added", async () => {
      const {bidder} = createBidder();
      await bidder.onPayloadAttributes(payloadAttributesEvent());

      addProposerPreferences();
      const bidding = bidder.onProposerPreferences();
      await vi.advanceTimersByTimeAsync(msToDeadline);
      await bidding;

      expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
    });

    it("keeps waiting for the proposer preferences of the slot", async () => {
      const {bidder} = createBidder();
      await bidder.onPayloadAttributes(payloadAttributesEvent());

      // Preferences of another slot, and of the slot but for another dependent root
      await bidder.onProposerPreferences(slot + 1);
      await bidder.onProposerPreferences(slot);
      await bidder.onProposerPreferences();

      expect(payloadSource.prepare).not.toHaveBeenCalled();
      // Reported once, not every time other proposer preferences are received
      expect(logger.debug.mock.calls.filter(([message]) => message === missingPreferences)).toHaveLength(1);

      addProposerPreferences();
      const bidding = bidder.onProposerPreferences(slot);
      await vi.advanceTimersByTimeAsync(msToDeadline);
      await bidding;
      expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
    });

    it("only bids on the latest parent payload variant", async () => {
      const {bidder} = createBidder();
      const otherParentBlockHash = Buffer.alloc(32, 10);
      await bidder.onPayloadAttributes(payloadAttributesEvent());
      await bidder.onPayloadAttributes(payloadAttributesEvent({root: parentBlockRoot, hash: otherParentBlockHash}));
      payloadSource.getPayload.mockResolvedValue({
        ...mockBuiltPayload({slot, parentHash: otherParentBlockHash, parentBlockRoot, prevRandao}),
        fork: ForkName.gloas,
      });

      addProposerPreferences();
      const bidding = bidder.onProposerPreferences(slot);
      await vi.advanceTimersByTimeAsync(msToDeadline);
      await bidding;

      expect(payloadSource.prepare).toHaveBeenCalledOnce();
      expect(payloadSource.prepare.mock.calls[0][0].forkchoiceState.headBlockHash).toBe(
        toRootHex(otherParentBlockHash)
      );
      expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("does not bid on a superseded parent payload variant while the latest one resolves its dependent root", async () => {
      const {bidder} = createBidder();
      const otherParentBlockHash = Buffer.alloc(32, 10);
      await bidder.onPayloadAttributes(payloadAttributesEvent());

      const pendingDuties = defer<Awaited<ReturnType<typeof api.validator.getProposerDutiesV2>>>();
      api.validator.getProposerDutiesV2.mockReturnValueOnce(pendingDuties.promise);
      payloadSource.getPayload.mockResolvedValue({
        ...mockBuiltPayload({slot, parentHash: otherParentBlockHash, parentBlockRoot, prevRandao}),
        fork: ForkName.gloas,
      });
      const bidding = bidder.onPayloadAttributes(
        payloadAttributesEvent({root: parentBlockRoot, hash: otherParentBlockHash})
      );
      addProposerPreferences();
      const replay = bidder.onProposerPreferences(slot);
      pendingDuties.resolve(mockApiResponse({data: [], meta: {executionOptimistic: false, dependentRoot}}));
      await vi.advanceTimersByTimeAsync(msToDeadline);
      await Promise.all([bidding, replay]);

      expect(payloadSource.prepare).toHaveBeenCalledOnce();
      expect(payloadSource.prepare.mock.calls[0][0].forkchoiceState.headBlockHash).toBe(
        toRootHex(otherParentBlockHash)
      );
      expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("keeps the latest payload attributes if too many are waiting", async () => {
      const {bidder} = createBidder();
      // One more parent than can be kept, the first one is dropped
      const parents = Array.from({length: MAX_PENDING_PAYLOAD_ATTRIBUTES + 1}, (_, i) => ({
        root: Buffer.alloc(32, 100 + i),
        hash: Buffer.alloc(32, 150 + i),
      }));
      for (const parent of parents) {
        await bidder.onPayloadAttributes(payloadAttributesEvent(parent));
      }

      addProposerPreferences();
      const bidding = bidder.onProposerPreferences(slot);
      await vi.advanceTimersByTimeAsync(msToDeadline);
      await bidding;

      const builtOn = payloadSource.prepare.mock.calls.map(([request]) => request.forkchoiceState.headBlockHash);
      expect(builtOn).toEqual(parents.slice(1).map(({hash}) => toRootHex(hash)));
    });

    it("does not resolve the dependent root of the parent again", async () => {
      const {bidder} = createBidder();
      // The parent is not a tracked head, its dependent root is taken from the proposer duties
      await bidder.onPayloadAttributes(payloadAttributesEvent());
      expect(api.validator.getProposerDutiesV2).toHaveBeenCalledOnce();

      // The head of the beacon node is on another branch by the time the proposer preferences are received
      api.validator.getProposerDutiesV2.mockResolvedValue(
        mockApiResponse({data: [], meta: {executionOptimistic: false, dependentRoot: toRootHex(Buffer.alloc(32, 8))}})
      );
      addProposerPreferences();
      const bidding = bidder.onProposerPreferences(slot);
      await vi.advanceTimersByTimeAsync(msToDeadline);
      await bidding;

      expect(api.validator.getProposerDutiesV2).toHaveBeenCalledOnce();
      expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
    });

    it("bids once the bid deadline has passed", async () => {
      const {bidder} = createBidder();
      await bidder.onPayloadAttributes(payloadAttributesEvent());

      // Before the slot, the deadline is reached with the remaining time to the slot
      const msToSlot = clock.msToSlot(slot);
      vi.spyOn(clock, "msToSlot").mockReturnValue(msToSlot - msToDeadline);
      addProposerPreferences();
      const bidding = bidder.onProposerPreferences(slot);

      // The execution client is given time to build the payload
      await vi.advanceTimersByTimeAsync(MIN_BUILD_TIME - 1);
      expect(payloadSource.prepare).toHaveBeenCalledOnce();
      expect(payloadSource.getPayload).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await bidding;

      expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("does not bid once the block of the slot was proposed", async () => {
      const {bidder} = createBidder();
      await bidder.onPayloadAttributes(payloadAttributesEvent());

      clock.currentSlot = slot;
      announceHead(slot);
      addProposerPreferences();
      await bidder.onProposerPreferences(slot);

      expect(payloadSource.prepare).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });
  });

  describe("proposal slot", () => {
    it("bids until the attestation deadline", async () => {
      addProposerPreferences();
      const {bidder} = createBidder();
      vi.spyOn(clock, "msToSlot").mockReturnValue(-(attestationDueMs - MIN_BUILD_TIME));

      const bidding = bidder.onPayloadAttributes(payloadAttributesEvent());
      await vi.advanceTimersByTimeAsync(MIN_BUILD_TIME);
      await bidding;

      expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
    });

    it("does not bid if the payload can not be built until the attestation deadline", async () => {
      addProposerPreferences();
      const {bidder} = createBidder();
      vi.spyOn(clock, "msToSlot").mockReturnValue(-(attestationDueMs - MIN_BUILD_TIME + 1));

      await bidder.onPayloadAttributes(payloadAttributesEvent());

      expect(payloadSource.prepare).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("does not publish a bid if the block of the slot was proposed while the payload was built", async () => {
      addProposerPreferences();
      const {bidder, ledger} = createBidder();
      clock.currentSlot = slot;

      const bidding = bidder.onPayloadAttributes(payloadAttributesEvent());
      await vi.advanceTimersByTimeAsync(MIN_BUILD_TIME - 1);
      announceHead(slot);
      await vi.advanceTimersByTimeAsync(1);
      await bidding;

      expect(payloadSource.getPayload).toHaveBeenCalledOnce();
      expect(api.beacon.publishExecutionPayloadBid).not.toHaveBeenCalled();
      expect(ledger.getBidsForSlot(slot)).toEqual([]);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("does not publish a bid if the payload is retrieved after the attestation deadline", async () => {
      addProposerPreferences();
      const {bidder, ledger} = createBidder();
      // The payload is retrieved at the attestation deadline
      const msToSlot = vi.spyOn(clock, "msToSlot").mockReturnValue(-(attestationDueMs - MIN_BUILD_TIME));
      payloadSource.getPayload.mockImplementation(async () => {
        msToSlot.mockReturnValue(-(attestationDueMs + 1));
        return {
          ...mockBuiltPayload({slot, parentHash: parentBlockHash, parentBlockRoot, prevRandao}),
          fork: ForkName.gloas,
        };
      });

      const bidding = bidder.onPayloadAttributes(payloadAttributesEvent());
      await vi.advanceTimersByTimeAsync(MIN_BUILD_TIME);
      await bidding;

      expect(payloadSource.getPayload).toHaveBeenCalledOnce();
      expect(api.beacon.publishExecutionPayloadBid).not.toHaveBeenCalled();
      expect(ledger.getBidsForSlot(slot)).toEqual([]);
      expect(logger.error).not.toHaveBeenCalled();
    });
  });

  it("gives the execution client time to build a payload close to the bid deadline", async () => {
    addProposerPreferences();
    const {bidder} = createBidder();
    const msToSlot = clock.msToSlot(slot);
    vi.spyOn(clock, "msToSlot").mockReturnValue(msToSlot - msToDeadline + 1);

    const bidding = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(MIN_BUILD_TIME - 1);
    expect(payloadSource.getPayload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await bidding;

    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
  });

  it.each([
    {status: "pending", balance: 10_000_000_000, pendingPaymentsGwei: 0},
    {status: undefined, balance: undefined, pendingPaymentsGwei: 0},
    {status: "active", balance: biddingOptions.minOperatingBalanceGwei - 1, pendingPaymentsGwei: 0},
    // Coverable balance is below 90% of the 1 ETH payload value
    {status: "active", balance: 1_800_000_000, pendingPaymentsGwei: 0},
    // Pending payments of earlier won bids leave less than 90% of the 1 ETH payload value to cover the bid
    {status: "active", balance: 10_000_000_000, pendingPaymentsGwei: 8_200_000_000},
  ] as const)(
    "does not bid with builder status $status, balance $balance and pending payments $pendingPaymentsGwei",
    async (builderStatus) => {
      addProposerPreferences();
      const {bidder, ledger} = createBidder(() => builderStatus);

      const bidding = bidder.onPayloadAttributes(payloadAttributesEvent());
      await vi.advanceTimersByTimeAsync(msToDeadline);
      await bidding;

      expect(payloadSource.getPayload).toHaveBeenCalledOnce();
      expect(api.beacon.publishExecutionPayloadBid).not.toHaveBeenCalled();
      expect(ledger.hasSubmitted(slot, toRootHex(parentBlockHash), toRootHex(parentBlockRoot))).toBe(false);
    }
  );

  it.each([
    {pendingPaymentsGwei: 1_500_000_000, bids: false},
    // The balance covers the pending payments exactly, `can_builder_cover_bid` accepts a zero-value bid
    {pendingPaymentsGwei: 1_000_000_000, bids: true},
  ])("bids a zero value with pending payments of $pendingPaymentsGwei: $bids", async ({pendingPaymentsGwei, bids}) => {
    addProposerPreferences();
    payloadSource.getPayload.mockResolvedValue({
      ...mockBuiltPayload({slot, parentHash: parentBlockHash, parentBlockRoot, prevRandao}),
      fork: ForkName.gloas,
      executionPayloadValue: 0n,
    });
    const {bidder, ledger} = createBidder(() => ({status: "active", balance: 2_000_000_000, pendingPaymentsGwei}));

    const bidding = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(msToDeadline);
    await bidding;

    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledTimes(bids ? 1 : 0);
    expect(ledger.hasSubmitted(slot, toRootHex(parentBlockHash), toRootHex(parentBlockRoot))).toBe(bids);
  });

  it("does not bid while the beacon node head is optimistic", async () => {
    addProposerPreferences();
    headTracker.onHead({
      slot: 0,
      block: toRootHex(parentBlockRoot),
      state: toRootHex(Buffer.alloc(32, 1)),
      payloadStatus: "full",
      epochTransition: false,
      currentEpochDependentRoot: dependentRoot,
      nextEpochDependentRoot: toRootHex(Buffer.alloc(32, 8)),
      executionOptimistic: true,
    });
    const {bidder, ledger} = createBidder();

    const bidding = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(msToDeadline);
    await bidding;

    expect(api.beacon.publishExecutionPayloadBid).not.toHaveBeenCalled();
    expect(ledger.hasSubmitted(slot, toRootHex(parentBlockHash), toRootHex(parentBlockRoot))).toBe(false);
  });

  it("logs a failed build and bids again for a later attempt", async () => {
    addProposerPreferences();
    payloadSource.getPayload.mockRejectedValueOnce(new Error("unknown payload"));
    const {bidder} = createBidder();

    const failed = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(msToDeadline);
    await failed;
    expect(logger.error).toHaveBeenCalledOnce();
    expect(api.beacon.publishExecutionPayloadBid).not.toHaveBeenCalled();

    vi.setSystemTime(0);
    const retry = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(msToDeadline);
    await retry;
    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
  });
});
