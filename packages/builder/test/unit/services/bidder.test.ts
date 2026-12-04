import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {SecretKey} from "@lodestar/native/blst";
import {ForkName} from "@lodestar/params";
import {BuilderStatus, ssz} from "@lodestar/types";
import {defer, toHex, toRootHex} from "@lodestar/utils";
import {Bidder, PayloadAttributesEvent} from "../../../src/services/bidder.js";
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

describe("Bidder", () => {
  let api: ReturnType<typeof getApiClientStub>;
  let logger: ReturnType<typeof getMockedLogger>;
  let payloadSource: ReturnType<typeof getPayloadSourceStub>;
  let payloadStore: PayloadStore;
  let proposerPreferencesTracker: ProposerPreferencesTracker;
  let headTracker: HeadTracker;
  let controller: AbortController;
  let clock: ClockMock;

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
    controller = new AbortController();
    clock = new ClockMock();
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
    }
  ): {
    bidder: Bidder;
    ledger: BidLedger;
  } {
    const config = getConfig(ForkName.gloas);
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

  function payloadAttributesEvent(parent = {parentBlockRoot, parentBlockHash}): PayloadAttributesEvent {
    const data = ssz.gloas.SSEPayloadAttributes.defaultValue();
    data.proposalSlot = slot;
    data.parentBlockRoot = parent.parentBlockRoot;
    data.parentBlockHash = parent.parentBlockHash;
    data.safeBlockHash = Buffer.alloc(32, 2);
    data.finalizedBlockHash = Buffer.alloc(32, 3);
    data.payloadAttributes.prevRandao = prevRandao;
    data.payloadAttributes.targetGasLimit = 30_000_000n;
    return {version: ForkName.gloas, data};
  }

  it("builds on the emitted parent and publishes a bid at the deadline", async () => {
    addProposerPreferences();
    const {bidder, ledger} = createBidder();

    const bidding = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(msToDeadline - 1);
    expect(payloadSource.prepare).toHaveBeenCalledExactlyOnceWith(
      {
        fork: ForkName.gloas,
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
  });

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
      ...mockBuiltPayload({slot, parentHash: parentBlockHash, prevRandao}),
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
      payloadAttributesEvent({parentBlockRoot, parentBlockHash: otherParentBlockHash})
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
    const otherParent = {parentBlockRoot, parentBlockHash: Buffer.alloc(32, 10)};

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
      payloadAttributesEvent({parentBlockRoot, parentBlockHash: otherParentBlockHash})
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
      payloadAttributesEvent({parentBlockRoot: otherParentBlockRoot, parentBlockHash})
    );
    await vi.advanceTimersByTimeAsync(msToDeadline);
    await Promise.all([first, other]);

    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledTimes(2);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("ignores another parent payload variant emitted after the bid deadline", async () => {
    addProposerPreferences();
    const {bidder, ledger} = createBidder();

    const bidding = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(msToDeadline);
    await bidding;
    // The bid deadline is 1800 ms before the proposal slot
    clock.msToSlot = () => 1800;
    await bidder.onPayloadAttributes(payloadAttributesEvent({parentBlockRoot, parentBlockHash: Buffer.alloc(32, 10)}));

    expect(payloadSource.prepare).toHaveBeenCalledOnce();
    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
    expect(ledger.hasSubmitted(slot, toRootHex(parentBlockHash), toRootHex(parentBlockRoot))).toBe(true);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each([
    // The bid deadline is 1800 ms before the proposal slot
    {moment: "the bid deadline", advanceClock: () => (clock.msToSlot = () => 1800)},
    {moment: "the proposal slot started", advanceClock: () => (clock.currentSlot = slot)},
  ])("aborts a build retrieving its payload when superseded after $moment", async ({advanceClock}) => {
    addProposerPreferences();
    const {bidder, ledger} = createBidder();
    const pendingPayload = defer<Awaited<ReturnType<typeof payloadSource.getPayload>>>();
    payloadSource.getPayload.mockReturnValueOnce(pendingPayload.promise);

    const superseded = bidder.onPayloadAttributes(payloadAttributesEvent());
    await vi.advanceTimersByTimeAsync(msToDeadline);
    expect(payloadSource.getPayload).toHaveBeenCalledOnce();
    advanceClock();
    await bidder.onPayloadAttributes(payloadAttributesEvent({parentBlockRoot, parentBlockHash: Buffer.alloc(32, 10)}));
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

  it("does not build without proposer preferences", async () => {
    const {bidder} = createBidder();

    await bidder.onPayloadAttributes(payloadAttributesEvent());

    expect(payloadSource.prepare).not.toHaveBeenCalled();
    expect(api.beacon.publishExecutionPayloadBid).not.toHaveBeenCalled();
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
      ...mockBuiltPayload({slot, parentHash: parentBlockHash, prevRandao}),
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
