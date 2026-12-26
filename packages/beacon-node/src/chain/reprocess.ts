import {RootHex, Slot} from "@lodestar/types";
import {MapDef} from "@lodestar/utils";
import {Metrics} from "../metrics/index.js";

/**
 * Reprocess status for metrics
 */
export enum ReprocessStatus {
  /**
   * There are too many attestations that have unknown block root.
   */
  reached_limit = "reached_limit",
  /**
   * The awaiting attestation is pruned per clock slot.
   */
  expired = "expired",
}

type AwaitingAttestationPromise = {
  resolve: (foundBlock: boolean) => void;
  promise: Promise<boolean>;
  // there are multiple subnet/aggregated attestations waiting for same promise
  awaitingAttestationsCount: number;
  // we only resolve to true or false to make the code simpler so no need to keep reject here
  addedTimeMs: number;
};

// How many attestations (aggregate + unaggregate) we keep before new ones get dropped.
const MAXIMUM_QUEUED_ATTESTATIONS = 16_384;

/**
 * Some attestations may reach our node before the voted block, so we manage a cache to reprocess them
 * when the block come.
 * (n)                                               (n + 1)
 *  |----------------|----------------|----------|------|
 *                   |                |          |
 *                  att           agg att        |
 *                                              block
 * Since the gossip handler has to return validation result to js-libp2p-gossipsub, this class should not
 * reprocess attestations, it should control when the attestations are ready to reprocess instead.
 */
export class ReprocessController {
  private readonly awaitingPromisesByRootBySlot: MapDef<Slot, Map<RootHex, AwaitingAttestationPromise>>;
  private readonly awaitingPayloadPromisesByRootBySlot: MapDef<Slot, Map<RootHex, AwaitingAttestationPromise>>;
  private awaitingPromisesCount = 0;

  constructor(private readonly metrics: Metrics | null) {
    this.awaitingPromisesByRootBySlot = new MapDef(() => new Map<RootHex, AwaitingAttestationPromise>());
    this.awaitingPayloadPromisesByRootBySlot = new MapDef(() => new Map<RootHex, AwaitingAttestationPromise>());
  }

  /**
   * Returns Promise that resolves either on block found or once 1 slot passes.
   * Used to handle unknown block root for both unaggregated and aggregated attestations.
   * @returns true if blockFound
   */
  waitForBlockOfAttestation(attestationSlot: Slot, root: RootHex): Promise<boolean> {
    return this.registerAttestationWaiter(this.awaitingPromisesByRootBySlot, attestationSlot, root);
  }

  waitForPayloadOfAttestation(attestationSlot: Slot, root: RootHex): Promise<boolean> {
    return this.registerAttestationWaiter(this.awaitingPayloadPromisesByRootBySlot, attestationSlot, root);
  }

  private registerAttestationWaiter(
    awaitingPromisesByRootBySlot: MapDef<Slot, Map<RootHex, AwaitingAttestationPromise>>,
    attestationSlot: Slot,
    root: RootHex
  ): Promise<boolean> {
    this.metrics?.reprocessApiAttestations.total.inc();

    if (this.awaitingPromisesCount >= MAXIMUM_QUEUED_ATTESTATIONS) {
      this.metrics?.reprocessApiAttestations.reject.inc({reason: ReprocessStatus.reached_limit});
      return Promise.resolve(false);
    }

    this.awaitingPromisesCount++;
    const awaitingPromisesByRoot = awaitingPromisesByRootBySlot.getOrDefault(attestationSlot);
    const promiseCached = awaitingPromisesByRoot.get(root);
    if (promiseCached) {
      promiseCached.awaitingAttestationsCount++;
      return promiseCached.promise;
    }

    // Capture both the promise and its callbacks.
    // It is not spec'ed but in tests in Firefox and NodeJS the promise constructor is run immediately
    let resolve: AwaitingAttestationPromise["resolve"] | null = null;
    const promise = new Promise<boolean>((resolveCB) => {
      resolve = resolveCB;
    });

    if (resolve === null) {
      throw Error("Promise Constructor was not executed immediately");
    }

    awaitingPromisesByRoot.set(root, {
      promise,
      awaitingAttestationsCount: 1,
      resolve,
      addedTimeMs: Date.now(),
    });

    return promise;
  }

  onBlockImported(root: RootHex): void {
    this.resolveWaitersOfRoot(this.awaitingPromisesByRootBySlot, root);
  }

  onPayloadImported(root: RootHex): void {
    this.resolveWaitersOfRoot(this.awaitingPayloadPromisesByRootBySlot, root);
  }

  /** No slot guard: `onSlot` expires waiters whose attestation slot is past, so a root never reprocesses beyond that */
  private resolveWaitersOfRoot(
    awaitingPromisesByRootBySlot: MapDef<Slot, Map<RootHex, AwaitingAttestationPromise>>,
    root: RootHex
  ): void {
    for (const awaitingPromisesByRoot of awaitingPromisesByRootBySlot.values()) {
      const awaitingPromise = awaitingPromisesByRoot.get(root);
      if (awaitingPromise) {
        this.resolveWaiterAsFound(awaitingPromise);
        this.awaitingPromisesCount -= awaitingPromise.awaitingAttestationsCount;
        awaitingPromisesByRoot.delete(root);
      }
    }
  }

  private resolveWaiterAsFound({resolve, addedTimeMs, awaitingAttestationsCount}: AwaitingAttestationPromise): void {
    resolve(true);
    this.metrics?.reprocessApiAttestations.resolve.inc(awaitingAttestationsCount);
    this.metrics?.reprocessApiAttestations.waitSecBeforeResolve.set((Date.now() - addedTimeMs) / 1000);
  }

  /**
   * It's important to make sure our node is synced before reprocessing attestations,
   * it means clockSlot is the same to last processed block's slot, and we don't reprocess
   * attestations of old slots.
   * So we reject and prune all old awaiting promises per clock slot.
   * @param clockSlot
   */
  onSlot(clockSlot: Slot): void {
    const now = Date.now();
    this.expirePastSlots(this.awaitingPromisesByRootBySlot, clockSlot, now);
    this.expirePastSlots(this.awaitingPayloadPromisesByRootBySlot, clockSlot, now);
    // Soft per-slot cap: waiters that survive the reset stop counting
    this.awaitingPromisesCount = 0;
  }

  private expirePastSlots(
    awaitingPromisesByRootBySlot: MapDef<Slot, Map<RootHex, AwaitingAttestationPromise>>,
    clockSlot: Slot,
    now: number
  ): void {
    // Not in slot order: a waiter of the next slot can be registered before one of the current slot
    for (const [slot, awaitingPromisesByRoot] of awaitingPromisesByRootBySlot.entries()) {
      if (slot >= clockSlot) continue;
      this.expireWaiters(awaitingPromisesByRoot, now);
      awaitingPromisesByRootBySlot.delete(slot);
    }
  }

  private expireWaiters(awaitingPromisesByRoot: Map<RootHex, AwaitingAttestationPromise>, now: number): void {
    for (const {resolve, addedTimeMs} of awaitingPromisesByRoot.values()) {
      resolve(false);
      this.metrics?.reprocessApiAttestations.waitSecBeforeReject.set(
        {reason: ReprocessStatus.expired},
        (now - addedTimeMs) / 1000
      );
      this.metrics?.reprocessApiAttestations.reject.inc({reason: ReprocessStatus.expired});
    }
  }
}
