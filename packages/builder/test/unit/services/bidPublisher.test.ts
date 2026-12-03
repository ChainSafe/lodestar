import {describe, expect, it, vi} from "vitest";
import {HttpStatusCode} from "@lodestar/api";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {SecretKey, Signature, verify} from "@lodestar/native/blst";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {getExecutionPayloadBidSigningRoot} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {defer, toRootHex} from "@lodestar/utils";
import {type BidIdentity, BidLedger, BidLedgerErrorCode} from "../../../src/services/bidLedger.js";
import {BidPublisher, BidPublisherError, BidPublisherErrorCode} from "../../../src/services/bidPublisher.js";
import {BuilderSigner} from "../../../src/services/builderSigner.js";
import {getApiClientStub, mockApiErrorResponse, mockApiResponse} from "../utils/apiStub.js";

const builderIndex = 7;

describe("BidPublisher", () => {
  it("signs, records, and submits a bid with a retained payload", async () => {
    const bid = createBid();
    const blockHash = toRootHex(bid.blockHash);
    const hasPayload = vi.fn(() => true);
    const {api, ledger, publisher} = createPublisher({hasPayload});

    const signedBid = await publisher.publish(bid, new AbortController().signal);

    expect(signedBid.message).toBe(bid);
    expect(hasPayload).toHaveBeenCalledWith(bidIdentity(bid));
    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledWith(
      {signedExecutionPayloadBid: signedBid},
      {signal: expect.any(AbortSignal)}
    );
    const signedBidRoot = toRootHex(ssz.gloas.SignedExecutionPayloadBid.hashTreeRoot(signedBid));
    expect(ledger.recordWin({...bidIdentity(bid), signedBidRoot}, toRootHex(Buffer.alloc(32, 8)))?.blockHash).toBe(
      blockHash
    );
    const {slot, parentBlockHash, parentBlockRoot} = bidIdentity(bid);
    expect(ledger.getSignedBid(slot, parentBlockHash, parentBlockRoot)).toBe(signedBid);
    expect(ledger.getPublishedSignedBid(slot, parentBlockHash, parentBlockRoot)).toBe(signedBid);
  });

  it("signs all Heze bid fields under the Heze fork", async () => {
    const bid = ssz.heze.ExecutionPayloadBid.defaultValue();
    bid.slot = 10;
    bid.builderIndex = builderIndex;
    bid.parentBlockHash = Buffer.alloc(32, 2);
    bid.parentBlockRoot = Buffer.alloc(32, 3);
    bid.blockHash = Buffer.alloc(32, 4);
    bid.value = 5;
    bid.inclusionListBits.set(1, true);
    const {api, config, keys, ledger, publisher} = createPublisher({
      hasPayload: vi.fn(() => true),
      fork: ForkName.heze,
    });

    const signedBid = await publisher.publish(bid, new AbortController().signal);

    expect(signedBid.message.inclusionListBits.get(1)).toBe(true);
    const signature = Signature.fromBytes(signedBid.signature, true);
    expect(verify(getExecutionPayloadBidSigningRoot(config, bid), keys.publicKey, signature)).toBe(true);
    expect(ledger.getBidsForSlot(bid.slot)[0].signedBidRoot).toBe(
      toRootHex(ssz.heze.SignedExecutionPayloadBid.hashTreeRoot(signedBid))
    );
    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledWith(
      {signedExecutionPayloadBid: signedBid},
      {signal: expect.any(AbortSignal)}
    );
    bid.inclusionListBits.set(1, false);
    expect(verify(getExecutionPayloadBidSigningRoot(config, bid), keys.publicKey, signature)).toBe(false);
  });

  it("rejects a bid for another Builder before signing or recording", async () => {
    const bid = createBid();
    bid.builderIndex++;
    const {api, ledger, publisher} = createPublisher({hasPayload: vi.fn(() => true)});

    await expect(publisher.publish(bid, new AbortController().signal)).rejects.toThrowError(
      new BidPublisherError(
        {
          code: BidPublisherErrorCode.BUILDER_INDEX_MISMATCH,
          builderIndex,
          bidBuilderIndex: bid.builderIndex,
        },
        `Bid builder index does not match local builder index builderIndex=${builderIndex} bidBuilderIndex=${bid.builderIndex}`
      )
    );
    expect(ledger.getBidsForSlot(bid.slot)).toEqual([]);
    expect(api.beacon.publishExecutionPayloadBid).not.toHaveBeenCalled();
  });

  it("rejects a bid whose payload is not retained", async () => {
    const bid = createBid();
    const identity = bidIdentity(bid);
    const {api, ledger, publisher} = createPublisher({hasPayload: vi.fn(() => false)});

    await expect(publisher.publish(bid, new AbortController().signal)).rejects.toThrowError(
      new BidPublisherError(
        {code: BidPublisherErrorCode.PAYLOAD_NOT_RETAINED, ...identity},
        `Bid payload is not retained slot=${identity.slot} parentBlockHash=${identity.parentBlockHash} parentBlockRoot=${identity.parentBlockRoot} blockHash=${identity.blockHash}`
      )
    );
    expect(ledger.getBidsForSlot(bid.slot)).toEqual([]);
    expect(api.beacon.publishExecutionPayloadBid).not.toHaveBeenCalled();
  });

  it("rejects an already aborted call without side effects", async () => {
    const controller = new AbortController();
    controller.abort();
    const hasPayload = vi.fn(() => true);
    const {api, ledger, publisher} = createPublisher({hasPayload});
    const bid = createBid();

    await expect(publisher.publish(bid, controller.signal)).rejects.toMatchObject({name: "AbortError"});
    expect(hasPayload).not.toHaveBeenCalled();
    expect(ledger.getBidsForSlot(bid.slot)).toEqual([]);
    expect(api.beacon.publishExecutionPayloadBid).not.toHaveBeenCalled();
  });

  it("enforces one submission for the same parent tuple", async () => {
    const bid = createBid();
    const {api, publisher, signer} = createPublisher({hasPayload: vi.fn(() => true)});
    const sign = vi.spyOn(signer, "signExecutionPayloadBid");
    const signal = new AbortController().signal;
    await publisher.publish(bid, signal);

    await expect(publisher.publish({...bid, value: bid.value + 1}, signal)).rejects.toMatchObject({
      type: {code: BidLedgerErrorCode.DUPLICATE_BID},
    });
    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
    expect(sign).toHaveBeenCalledOnce();
  });

  it("reserves the tuple before publication completes", async () => {
    const {api, publisher, signer} = createPublisher({hasPayload: vi.fn(() => true)});
    const sign = vi.spyOn(signer, "signExecutionPayloadBid");
    const response = defer<Awaited<ReturnType<typeof api.beacon.publishExecutionPayloadBid>>>();
    api.beacon.publishExecutionPayloadBid.mockReturnValue(response.promise);
    const bid = createBid();
    const signal = new AbortController().signal;
    const first = publisher.publish(bid, signal);

    await expect(publisher.publish({...bid, value: 6}, signal)).rejects.toMatchObject({
      type: {code: BidLedgerErrorCode.DUPLICATE_BID},
    });
    expect(sign).toHaveBeenCalledOnce();
    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
    response.resolve(await mockApiResponse({data: undefined, meta: undefined}));
    await first;
  });

  it("does not reserve a bid if signing fails", async () => {
    const {api, ledger, publisher, signer} = createPublisher({hasPayload: vi.fn(() => true)});
    vi.spyOn(signer, "signExecutionPayloadBid").mockImplementationOnce(() => {
      throw Error("signing failed");
    });
    const bid = createBid();
    await expect(publisher.publish(bid, new AbortController().signal)).rejects.toThrow("signing failed");
    expect(ledger.getBidsForSlot(bid.slot)).toEqual([]);
    expect(api.beacon.publishExecutionPayloadBid).not.toHaveBeenCalled();
  });

  it.each(["pending", "failed", "accepted"])("does not resubmit a pruned %s publication", async (outcome) => {
    const {api, ledger, publisher, signer} = createPublisher({hasPayload: vi.fn(() => true)});
    const sign = vi.spyOn(signer, "signExecutionPayloadBid");
    const response = defer<Awaited<ReturnType<typeof api.beacon.publishExecutionPayloadBid>>>();
    api.beacon.publishExecutionPayloadBid.mockReturnValue(response.promise);
    const bid = createBid();
    const signal = new AbortController().signal;
    const first = publisher.publish(bid, signal);
    const firstOutcome = first.catch(() => undefined);
    if (outcome === "failed") response.reject(Error("connection lost after submission"));
    if (outcome === "accepted") response.resolve(mockApiResponse({}));
    if (outcome !== "pending") await firstOutcome;

    ledger.prune(bid.slot + 3 * SLOTS_PER_EPOCH + 1);
    const second = publisher.publish({...bid, value: bid.value + 1}, signal);
    const secondOutcome = expect(second).rejects.toMatchObject({type: {code: BidLedgerErrorCode.BID_TOO_OLD}});
    if (outcome === "pending") response.resolve(mockApiResponse({}));
    await firstOutcome;
    await secondOutcome;

    expect(sign).toHaveBeenCalledOnce();
    expect(api.beacon.publishExecutionPayloadBid).toHaveBeenCalledOnce();
  });

  it("rejects pre-Gloas input before signing", async () => {
    const {api, publisher, signer} = createPublisher({hasPayload: vi.fn(() => true), fork: ForkName.fulu});
    const sign = vi.spyOn(signer, "signExecutionPayloadBid");
    await expect(publisher.publish(createBid(), new AbortController().signal)).rejects.toMatchObject({
      type: {code: BidPublisherErrorCode.PRE_GLOAS_BID},
    });
    expect(sign).not.toHaveBeenCalled();
    expect(api.beacon.publishExecutionPayloadBid).not.toHaveBeenCalled();
  });

  it("retains the submission record when the Beacon Node rejects publication", async () => {
    const bid = createBid();
    const {api, ledger, publisher} = createPublisher({hasPayload: vi.fn(() => true)});
    api.beacon.publishExecutionPayloadBid.mockResolvedValue(await mockApiErrorResponse(HttpStatusCode.BAD_REQUEST));

    await expect(publisher.publish(bid, new AbortController().signal)).rejects.toThrowError(
      expect.objectContaining({status: HttpStatusCode.BAD_REQUEST})
    );
    expect(ledger.hasSubmitted(bid.slot, toRootHex(bid.parentBlockHash), toRootHex(bid.parentBlockRoot))).toBe(true);
    expect(
      ledger.getPublishedSignedBid(bid.slot, toRootHex(bid.parentBlockHash), toRootHex(bid.parentBlockRoot))
    ).toBeNull();
  });
});

function createPublisher({
  hasPayload,
  fork = ForkName.gloas,
}: {
  hasPayload: (identity: BidIdentity) => boolean;
  fork?: ForkName;
}) {
  const config = createBeaconConfig(getConfig(fork), Buffer.alloc(32, 9));
  const keys = keypair(Buffer.alloc(32, 1));
  const signer = new BuilderSigner(config, keys);
  const api = getApiClientStub();
  Object.assign(api.beacon, {publishExecutionPayloadBid: vi.fn()});
  api.beacon.publishExecutionPayloadBid.mockResolvedValue(mockApiResponse({}));
  const ledger = new BidLedger();
  const publisher = new BidPublisher({api, config, signer, ledger, builderIndex, hasPayload});
  return {api, config, keys, ledger, publisher, signer};
}

function createBid(): ReturnType<typeof ssz.gloas.ExecutionPayloadBid.defaultValue> {
  const bid = ssz.gloas.ExecutionPayloadBid.defaultValue();
  bid.slot = 10;
  bid.builderIndex = builderIndex;
  bid.parentBlockHash = Buffer.alloc(32, 2);
  bid.parentBlockRoot = Buffer.alloc(32, 3);
  bid.blockHash = Buffer.alloc(32, 4);
  bid.value = 5;
  return bid;
}

function bidIdentity(bid: ReturnType<typeof createBid>) {
  return {
    slot: bid.slot,
    parentBlockHash: toRootHex(bid.parentBlockHash),
    parentBlockRoot: toRootHex(bid.parentBlockRoot),
    blockHash: toRootHex(bid.blockHash),
  };
}

function keypair(secretKeyBytes: Uint8Array) {
  const secretKey = SecretKey.fromBytes(secretKeyBytes);
  return {secretKey, publicKey: secretKey.toPublicKey()};
}
