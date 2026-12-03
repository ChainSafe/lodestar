import {describe, expect, it} from "vitest";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import type {RootHex} from "@lodestar/types";
import {ssz} from "@lodestar/types";
import {fromHex, toRootHex} from "@lodestar/utils";
import {
  type BidIdentity,
  BidLedger,
  BidLedgerError,
  BidLedgerErrorCode,
  type SubmittedBid,
} from "../../../src/services/bidLedger.js";

describe("BidLedger", () => {
  it("records one bid per slot and parent tuple", () => {
    const ledger = new BidLedger();
    const bid = submittedBid();

    expect(ledger.hasSubmitted(bid.slot, bid.parentBlockHash, bid.parentBlockRoot)).toBe(false);
    expect(ledger.recordBid(bid)).toEqual({...bid, wonBlockRoots: []});
    expect(ledger.hasSubmitted(bid.slot, bid.parentBlockHash, bid.parentBlockRoot)).toBe(true);
    expect(ledger.hasSubmitted(bid.slot + 1, bid.parentBlockHash, bid.parentBlockRoot)).toBe(false);
  });

  it("returns the signed bid recorded for a slot and parent tuple until it is pruned", () => {
    const ledger = new BidLedger();
    const bid = submittedBid();
    ledger.recordBid(bid);

    expect(ledger.getSignedBid(bid.slot, bid.parentBlockHash, bid.parentBlockRoot)).toBe(bid.signedBid);
    expect(ledger.getSignedBid(bid.slot + 1, bid.parentBlockHash, bid.parentBlockRoot)).toBeNull();
    expect(ledger.getSignedBid(bid.slot, root(9), bid.parentBlockRoot)).toBeNull();
    expect(ledger.getSignedBid(bid.slot, bid.parentBlockHash, root(9))).toBeNull();

    ledger.prune(bid.slot + 3 * SLOTS_PER_EPOCH + 1);
    expect(ledger.getSignedBid(bid.slot, bid.parentBlockHash, bid.parentBlockRoot)).toBeNull();
  });

  it("returns the signed bid as published once the beacon node accepted it", () => {
    const ledger = new BidLedger();
    const bid = submittedBid();
    ledger.recordBid(bid);
    expect(ledger.getPublishedSignedBid(bid.slot, bid.parentBlockHash, bid.parentBlockRoot)).toBeNull();

    ledger.recordBidPublished(bid.slot, bid.parentBlockHash, root(9));
    expect(ledger.getPublishedSignedBid(bid.slot, bid.parentBlockHash, bid.parentBlockRoot)).toBeNull();

    ledger.recordBidPublished(bid.slot, bid.parentBlockHash, bid.parentBlockRoot);
    expect(ledger.getPublishedSignedBid(bid.slot, bid.parentBlockHash, bid.parentBlockRoot)).toBe(bid.signedBid);
  });

  it("rejects a second bid for the same tuple with a structured error", () => {
    const ledger = new BidLedger();
    const bid = submittedBid();
    ledger.recordBid(bid);

    const error = getBidLedgerError(() => ledger.recordBid(submittedBid({blockHash: root(5)})));

    expect(error.type).toEqual({
      code: BidLedgerErrorCode.DUPLICATE_BID,
      slot: bid.slot,
      parentBlockHash: bid.parentBlockHash,
      parentBlockRoot: bid.parentBlockRoot,
    });
    expect(ledger.getBidsForSlot(bid.slot)).toEqual([{...bid, wonBlockRoots: []}]);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects an invalid bid value %s",
    (valueGwei) => {
      const ledger = new BidLedger();
      const error = getBidLedgerError(() => ledger.recordBid(submittedBid({valueGwei})));

      expect(error.type).toEqual({code: BidLedgerErrorCode.INVALID_BID_VALUE, valueGwei});
      expect(ledger.getBidsForSlot(1)).toEqual([]);
    }
  );

  it("records a win only for the exact local bid identity", () => {
    const ledger = new BidLedger();
    const bid = submittedBid();
    const blockRoot = root(6);
    ledger.recordBid(bid);

    expect(ledger.recordWin({...bid, blockHash: root(7)}, blockRoot)).toBeNull();
    expect(ledger.recordWin({...bid, signedBidRoot: root(8)}, blockRoot)).toBeNull();
    expect(ledger.getBidsForSlot(bid.slot)).toEqual([{...bid, wonBlockRoots: []}]);
    expect(ledger.getUnsettledValueGwei(0)).toBe(0);
    expect(ledger.recordWin(bid, blockRoot)).toEqual({...bid, wonBlockRoots: [blockRoot]});
    expect(ledger.recordWin(bid, blockRoot)).toEqual({...bid, wonBlockRoots: [blockRoot]});
  });

  it("reports a win only for the exact bid identity and selecting block root", () => {
    const ledger = new BidLedger();
    const bid = submittedBid();
    const blockRoot = root(6);
    ledger.recordBid(bid);

    expect(ledger.hasWon(bid, blockRoot)).toBe(false);
    ledger.recordWin(bid, blockRoot);
    expect(ledger.hasWon(bid, blockRoot)).toBe(true);
    expect(ledger.hasWon(bid, root(9))).toBe(false);
    expect(ledger.hasWon({...bid, blockHash: root(7)}, blockRoot)).toBe(false);
    expect(ledger.hasWon({...bid, slot: bid.slot + 1}, blockRoot)).toBe(false);
  });

  it("distinguishes bids with the same payload hash on different parent roots", () => {
    const ledger = new BidLedger();
    const first = submittedBid();
    const second = submittedBid({parentBlockRoot: root(8)});
    ledger.recordBid(first);
    ledger.recordBid(second);

    const secondWin = ledger.recordWin(second, root(9));

    expect(secondWin).toEqual({...second, wonBlockRoots: [root(9)]});
    expect(ledger.getBidsForSlot(first.slot)).toEqual([
      {...first, wonBlockRoots: []},
      {...second, wonBlockRoots: [root(9)]},
    ]);
  });

  it("records one payload per beacon block root", () => {
    const ledger = new BidLedger();
    const blockRoot = root(6);
    const blockHash = root(4);
    const envelopeRoot = root(5);

    expect(ledger.canReveal(blockRoot, blockHash, envelopeRoot)).toBe(true);
    ledger.recordReveal(1, blockRoot, blockHash, envelopeRoot);
    ledger.recordReveal(1, blockRoot, blockHash, envelopeRoot);

    expect(ledger.hasRevealed(blockRoot)).toBe(true);
    expect(ledger.hasPublishedReveal(blockRoot)).toBe(false);
    expect(ledger.canReveal(blockRoot, blockHash, envelopeRoot)).toBe(true);
    expect(ledger.canReveal(blockRoot, root(7), envelopeRoot)).toBe(false);
    expect(ledger.canReveal(blockRoot, blockHash, root(8))).toBe(false);

    const error = getBidLedgerError(() => ledger.recordReveal(1, blockRoot, root(7), root(8)));
    expect(error.type).toEqual({
      code: BidLedgerErrorCode.REVEAL_CONFLICT,
      blockRoot,
      blockHash: root(7),
      revealedBlockHash: blockHash,
      envelopeRoot: root(8),
      revealedEnvelopeRoot: envelopeRoot,
    });
  });

  it("records publication separately from the reveal reservation", () => {
    const ledger = new BidLedger();
    const blockRoot = root(6);
    const blockHash = root(4);
    const envelopeRoot = root(5);

    ledger.recordReveal(1, blockRoot, blockHash, envelopeRoot);
    expect(ledger.hasPublishedReveal(blockRoot)).toBe(false);

    ledger.recordRevealPublished(1, blockRoot, blockHash, envelopeRoot);
    expect(ledger.hasPublishedReveal(blockRoot)).toBe(true);
  });

  it("sums each winning bid until its payment is explicitly settled", () => {
    const ledger = new BidLedger();
    const first = submittedBid({valueGwei: 100});
    const second = submittedBid({parentBlockRoot: root(8), blockHash: root(9), valueGwei: 50});
    ledger.recordBid(first);
    ledger.recordBid(second);

    expect(ledger.getUnsettledValueGwei(0)).toBe(0);
    ledger.recordWin(first, root(6));
    ledger.recordWin(first, root(7));
    ledger.recordWin(second, root(10));

    expect(ledger.getUnsettledValueGwei(0)).toBe(150);
    expect(ledger.getUnsettledValueGwei(2)).toBe(150);
    expect(ledger.getUnsettledValueGwei(3)).toBe(150);
    expect(ledger.recordPaymentSettled(first)).toEqual({...first, wonBlockRoots: [root(6), root(7)]});
    expect(ledger.recordPaymentSettled(first)).toEqual({...first, wonBlockRoots: [root(6), root(7)]});
    expect(ledger.getUnsettledValueGwei(3)).toBe(50);
  });

  it("only settles an exact winning bid identity", () => {
    const ledger = new BidLedger();
    const bid = submittedBid();
    ledger.recordBid(bid);

    expect(ledger.recordPaymentSettled(bid)).toBeNull();
    ledger.recordWin(bid, root(6));
    expect(ledger.recordPaymentSettled({...bid, blockHash: root(7)})).toBeNull();
    expect(ledger.getUnsettledValueGwei(4)).toBe(bid.signedBid.message.value);
  });

  it("fails closed if unsettled liability exceeds the safe integer range", () => {
    const ledger = new BidLedger();
    const first = submittedBid({valueGwei: Number.MAX_SAFE_INTEGER});
    const second = submittedBid({parentBlockRoot: root(8), blockHash: root(9), valueGwei: 1});
    ledger.recordBid(first);
    ledger.recordBid(second);
    ledger.recordWin(first, root(6));
    ledger.recordWin(second, root(7));

    const error = getBidLedgerError(() => ledger.getUnsettledValueGwei(0));

    expect(error.type).toEqual({code: BidLedgerErrorCode.UNSETTLED_VALUE_OVERFLOW, currentEpoch: 0});
  });

  it("keeps the recorded value if the signed bid is changed afterwards", () => {
    const ledger = new BidLedger();
    const bid = submittedBid({valueGwei: 100});
    ledger.recordBid(bid);
    ledger.recordWin(bid, root(6));

    bid.signedBid.message.value = 0;
    expect(ledger.getUnsettledValueGwei(0)).toBe(100);

    bid.signedBid.message.value = Number.MAX_SAFE_INTEGER + 1;
    expect(ledger.getUnsettledValueGwei(0)).toBe(100);
  });

  it("returns snapshots that cannot mutate ledger state", () => {
    const ledger = new BidLedger();
    const bid = submittedBid();
    ledger.recordBid(bid);
    ledger.recordWin(bid, root(6));

    const [snapshot] = ledger.getBidsForSlot(bid.slot);
    snapshot?.wonBlockRoots.push(root(7));

    expect(ledger.getBidsForSlot(bid.slot)).toEqual([{...bid, wonBlockRoots: [root(6)]}]);
  });

  it("retains unsettled winning bids past the retention boundary", () => {
    const ledger = new BidLedger();
    const bid = submittedBid();
    const blockRoot = root(6);
    ledger.recordBid(bid);
    ledger.recordWin(bid, blockRoot);
    ledger.recordReveal(bid.slot, blockRoot, bid.blockHash, root(5));

    expect(ledger.prune(bid.slot + 3 * SLOTS_PER_EPOCH)).toBe(0);
    expect(ledger.hasSubmitted(bid.slot, bid.parentBlockHash, bid.parentBlockRoot)).toBe(true);
    expect(ledger.hasRevealed(blockRoot)).toBe(true);

    expect(ledger.prune(bid.slot + 3 * SLOTS_PER_EPOCH + 1)).toBe(0);
    expect(ledger.hasSubmitted(bid.slot, bid.parentBlockHash, bid.parentBlockRoot)).toBe(true);
    expect(ledger.hasRevealed(blockRoot)).toBe(false);

    ledger.recordPaymentSettled(bid);
    expect(ledger.prune(bid.slot + 3 * SLOTS_PER_EPOCH + 1)).toBe(1);
    expect(ledger.hasSubmitted(bid.slot, bid.parentBlockHash, bid.parentBlockRoot)).toBe(false);
  });

  it("prunes old winning bids without a payment to reserve", () => {
    const ledger = new BidLedger();
    const bid = submittedBid({valueGwei: 0});
    ledger.recordBid(bid);
    ledger.recordWin(bid, root(6));

    expect(ledger.prune(bid.slot + 3 * SLOTS_PER_EPOCH)).toBe(0);
    expect(ledger.prune(bid.slot + 3 * SLOTS_PER_EPOCH + 1)).toBe(1);
    expect(ledger.getBidsForSlot(bid.slot)).toEqual([]);
  });

  it("prunes old bids that never won", () => {
    const ledger = new BidLedger();
    const bid = submittedBid();
    ledger.recordBid(bid);

    expect(ledger.prune(bid.slot + 3 * SLOTS_PER_EPOCH + 1)).toBe(1);
    expect(ledger.hasSubmitted(bid.slot, bid.parentBlockHash, bid.parentBlockRoot)).toBe(false);
    expect(() => ledger.recordBid(bid)).toThrow(BidLedgerError);
    expect(ledger.getBidsForSlot(bid.slot)).toEqual([]);
  });

  it("does not move the submission cutoff backwards", () => {
    const ledger = new BidLedger();
    const bid = submittedBid();
    ledger.prune(bid.slot + 3 * SLOTS_PER_EPOCH + 1);
    ledger.prune(0);

    const error = getBidLedgerError(() => ledger.recordBid(bid));
    expect(error.type).toEqual({code: BidLedgerErrorCode.BID_TOO_OLD, slot: bid.slot, pruneCutoffSlot: bid.slot + 1});
    expect(ledger.recordBid(submittedBid({slot: bid.slot + 1})).slot).toBe(bid.slot + 1);
  });

  describe("settlePayments", () => {
    function wonBid(ledger: BidLedger, slot: number): number {
      const bid = submittedBid({slot});
      ledger.recordBid(bid);
      ledger.recordWin(bid, root(slot));
      return bid.signedBid.message.value;
    }

    it("settles the bids won up to the slot of the state", () => {
      const ledger = new BidLedger();
      const stateSlot = SLOTS_PER_EPOCH + 2;
      ledger.recordBid(submittedBid({slot: stateSlot - 3}));
      wonBid(ledger, stateSlot - 2);
      wonBid(ledger, stateSlot);
      const afterState = wonBid(ledger, stateSlot + 1);

      ledger.settlePayments(stateSlot);

      // The state does not account for the payment of a bid won after it
      expect(ledger.getUnsettledValueGwei(0)).toBe(afterState);
    });

    it("settles a bid won up to the slot of the state if the block is observed after the poll", () => {
      const ledger = new BidLedger();
      const stateSlot = SLOTS_PER_EPOCH + 2;
      ledger.settlePayments(stateSlot);

      wonBid(ledger, stateSlot);
      const afterState = wonBid(ledger, stateSlot + 1);

      expect(ledger.getUnsettledValueGwei(0)).toBe(afterState);
    });

    it("reserves bids won before the first poll", () => {
      const ledger = new BidLedger();

      expect(ledger.getUnsettledValueGwei(0)).toBe(0);
      const won = wonBid(ledger, 0);

      expect(ledger.getUnsettledValueGwei(0)).toBe(won);
    });

    it("lets settled won bids be pruned", () => {
      const ledger = new BidLedger();
      wonBid(ledger, 1);
      wonBid(ledger, 2);

      ledger.settlePayments(1);

      expect(ledger.prune(2 + 3 * SLOTS_PER_EPOCH + 1)).toBe(1);
      expect(ledger.getBidsForSlot(2)).toHaveLength(1);
    });
  });

  it("prunes reveal protection even when no winning bid record exists", () => {
    const ledger = new BidLedger();
    const blockRoot = root(6);
    ledger.recordReveal(1, blockRoot, root(4), root(5));

    expect(ledger.prune(1 + 3 * SLOTS_PER_EPOCH + 1)).toBe(0);
    expect(ledger.hasRevealed(blockRoot)).toBe(false);
  });

  it("preserves the original reveal slot on an idempotent repeat", () => {
    const ledger = new BidLedger();
    const blockRoot = root(6);
    const blockHash = root(4);
    const envelopeRoot = root(5);
    ledger.recordReveal(10, blockRoot, blockHash, envelopeRoot);
    ledger.recordReveal(1, blockRoot, blockHash, envelopeRoot);

    ledger.prune(1 + 3 * SLOTS_PER_EPOCH + 1);

    expect(ledger.hasRevealed(blockRoot)).toBe(true);
  });
});

/** Submitted bid along with the identity the ledger derives from its signed bid */
function submittedBid({
  valueGwei = 100,
  signedBidRoot = root(5),
  ...identityOverrides
}: Partial<BidIdentity> & {valueGwei?: number; signedBidRoot?: RootHex} = {}): SubmittedBid & BidIdentity {
  const identity: BidIdentity = {
    slot: 1,
    parentBlockHash: root(2),
    parentBlockRoot: root(3),
    blockHash: root(4),
    ...identityOverrides,
  };
  const signedBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
  signedBid.message.slot = identity.slot;
  signedBid.message.parentBlockHash = fromHex(identity.parentBlockHash);
  signedBid.message.parentBlockRoot = fromHex(identity.parentBlockRoot);
  signedBid.message.blockHash = fromHex(identity.blockHash);
  signedBid.message.value = valueGwei;
  return {...identity, signedBid, signedBidRoot};
}

function root(byte: number): RootHex {
  return toRootHex(Uint8Array.from({length: 32}, () => byte));
}

function getBidLedgerError(fn: () => unknown): BidLedgerError {
  try {
    fn();
    throw Error("Expected BidLedgerError");
  } catch (error) {
    if (!(error instanceof BidLedgerError)) {
      throw error;
    }
    return error;
  }
}
