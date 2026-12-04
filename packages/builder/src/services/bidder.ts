import {ApiClient, routes} from "@lodestar/api";
import {ChainForkConfig} from "@lodestar/config";
import {ForkName, MIN_DEPOSIT_AMOUNT, isForkPostGloas} from "@lodestar/params";
import {IClock, computeEpochAtSlot} from "@lodestar/state-transition";
import {BuilderIndex, BuilderStatus, ExecutionAddress, RootHex, Slot, gloas} from "@lodestar/types";
import {GWEI_TO_WEI, LogData, Logger, isErrorAborted, prettyGweiToEth, toHex, toRootHex} from "@lodestar/utils";
import {BidResult, Metrics} from "../metrics.js";
import {BidLedger} from "./bidLedger.js";
import {BidPolicy} from "./bidPolicy.js";
import {BidPublisher} from "./bidPublisher.js";
import {createExecutionPayloadBid} from "./executionPayloadBid.js";
import {HeadTracker} from "./headTracker.js";
import {PayloadOrchestrator} from "./payloadOrchestrator.js";
import {PayloadStore} from "./payloadStore.js";
import {ProposerPreferencesTracker} from "./proposerPreferencesTracker.js";

export type PayloadAttributesEvent = routes.events.EventData[routes.events.EventType.payloadAttributes];

export type BidderOptions = {
  /**
   * Point within the slot before the proposal slot at which the payload is retrieved and bid on, in basis points.
   * Must not be before the payload attestation deadline, bids received earlier are ignored on gossip.
   */
  deadlineBps: number;
  /** Do not bid while the builder balance is below this value */
  minOperatingBalanceGwei: number;
};

export type BidderModules = {
  config: ChainForkConfig;
  logger: Logger;
  clock: IClock;
  api: ApiClient;
  orchestrator: PayloadOrchestrator;
  payloadStore: PayloadStore;
  ledger: BidLedger;
  policy: BidPolicy;
  bidPublisher: BidPublisher;
  proposerPreferencesTracker: ProposerPreferencesTracker;
  headTracker: HeadTracker;
  getBuilderStatus: () => {status: BuilderStatus | undefined; balance: number | undefined; pendingPaymentsGwei: number};
  builderIndex: BuilderIndex;
  executionFeeRecipient: ExecutionAddress;
  metrics: Metrics | null;
  signal: AbortSignal;
};

type ActiveBuild = {
  slot: Slot;
  parentBlockRoot: RootHex;
};

/**
 * Bids once per proposal slot and parent: starts a payload build when the beacon node emits payload attributes,
 * retrieves the payload at the deadline, prices it and publishes the signed bid.
 */
export class Bidder {
  private readonly activeBuilds = new Map<string, ActiveBuild>();

  constructor(
    private readonly modules: BidderModules,
    private readonly opts: BidderOptions
  ) {}

  async onPayloadAttributes(event: PayloadAttributesEvent): Promise<void> {
    const {clock, ledger, logger, metrics, orchestrator, proposerPreferencesTracker} = this.modules;
    if (!isForkPostGloas(event.version)) {
      return;
    }
    const data = event.data as gloas.SSEPayloadAttributes;
    const slot = data.proposalSlot;
    const parentBlockRoot = toRootHex(data.parentBlockRoot);
    const parentBlockHash = toRootHex(data.parentBlockHash);
    const logCtx = {slot, parentBlockRoot, parentBlockHash};

    // TODO: the beacon node emits payload attributes late in the slot, revisit to start the build earlier
    const buildId = `${slot}:${parentBlockRoot}:${parentBlockHash}`;
    if (this.activeBuilds.has(buildId) || ledger.hasSubmitted(slot, parentBlockHash, parentBlockRoot)) {
      return;
    }

    // The beacon node emits payload attributes again if the parent payload variant it would build on changes.
    // Bids are only propagated for the variant selected by fork choice, a bid on the other one is of no use.
    for (const [supersededBuildId, {slot: buildSlot, parentBlockRoot: buildParentBlockRoot}] of this.activeBuilds) {
      if (buildSlot === slot && buildParentBlockRoot === parentBlockRoot) {
        logger.verbose("Parent payload variant changed, aborting superseded build", {...logCtx, supersededBuildId});
        metrics?.bids.total.inc({result: BidResult.superseded});
        this.activeBuilds.delete(supersededBuildId);
        orchestrator.abort(supersededBuildId);
      }
    }

    // Payload attributes that are emitted again can arrive too late to bid on, e.g. on a late PTC quorum.
    // Only skipped after aborting the superseded build, it may still be retrieving its payload to bid on.
    if (slot <= clock.getCurrentSlot()) {
      logger.debug("Ignoring payload attributes for past slot", logCtx);
      return;
    }
    if (this.getMsToDeadline(slot) <= 0) {
      logger.debug("Ignoring payload attributes after bid deadline", logCtx);
      metrics?.bids.total.inc({result: BidResult.deadlinePassed});
      return;
    }

    const build: ActiveBuild = {slot, parentBlockRoot};
    this.activeBuilds.set(buildId, build);

    try {
      // Heze bids require inclusion list bits which are not tracked yet
      if (event.version !== ForkName.gloas) {
        logger.warn("Bidding is not supported for fork", {...logCtx, fork: event.version});
        return;
      }

      const dependentRoot = await this.getDependentRoot(parentBlockRoot, slot, logCtx);
      // Superseded before the payload build was started, there is nothing to abort yet
      if (this.activeBuilds.get(buildId) !== build) {
        return;
      }
      const proposerPreferences = proposerPreferencesTracker.get(slot, dependentRoot);
      if (proposerPreferences === null) {
        logger.debug("No proposer preferences known for slot, not bidding", {...logCtx, dependentRoot});
        metrics?.bids.total.inc({result: BidResult.noProposerPreferences});
        return;
      }
      const {feeRecipient, targetGasLimit} = proposerPreferences.message;

      const msToDeadline = this.getMsToDeadline(slot);
      logger.verbose("Preparing payload build", {...logCtx, msToDeadline, targetGasLimit});

      const payload = await orchestrator.run({
        id: buildId,
        request: {
          fork: event.version,
          forkchoiceState: {
            headBlockHash: parentBlockHash,
            safeBlockHash: toRootHex(data.safeBlockHash),
            finalizedBlockHash: toRootHex(data.finalizedBlockHash),
          },
          payloadAttributes: {
            ...data.payloadAttributes,
            suggestedFeeRecipient: toHex(this.modules.executionFeeRecipient),
            targetGasLimit,
          },
        },
        getPayloadAt: Date.now() + msToDeadline,
      });
      // The payload can be retrieved in the same moment the build is superseded
      if (this.activeBuilds.get(buildId) !== build) {
        return;
      }

      if (this.modules.headTracker.isHeadOptimistic()) {
        logger.warn("Beacon node head is optimistic, not bidding", logCtx);
        metrics?.bids.total.inc({result: BidResult.optimisticHead});
        return;
      }

      const {status, balance, pendingPaymentsGwei} = this.modules.getBuilderStatus();

      if (status !== "active") {
        logger.warn("Builder is not active, not bidding", {...logCtx, status});
        metrics?.bids.total.inc({result: BidResult.inactive});
        return;
      }
      if (balance === undefined) {
        logger.warn("Builder balance is unknown, not bidding", logCtx);
        metrics?.bids.total.inc({result: BidResult.unknownBalance});
        return;
      }
      if (balance < this.opts.minOperatingBalanceGwei) {
        logger.warn("Builder balance below operating minimum, not bidding", {
          ...logCtx,
          balance: prettyGweiToEth(balance),
          minOperatingBalance: prettyGweiToEth(this.opts.minOperatingBalanceGwei),
        });
        metrics?.bids.total.inc({result: BidResult.lowBalance});
        return;
      }

      // Bids won before the builder was last polled are part of its pending payments or already debited from the
      // balance, the ledger covers the bids won since
      const unsettledGwei = ledger.getUnsettledValueGwei(computeEpochAtSlot(slot));
      const coverableGwei = balance - MIN_DEPOSIT_AMOUNT - pendingPaymentsGwei - unsettledGwei;
      // `can_builder_cover_bid` rejects a bid of any value, zero included, below this balance
      if (coverableGwei < 0) {
        logger.warn("Builder balance does not cover its pending payments, not bidding", {
          ...logCtx,
          balance: prettyGweiToEth(balance),
          pendingPayments: prettyGweiToEth(pendingPaymentsGwei + unsettledGwei),
        });
        metrics?.bids.total.inc({result: BidResult.lowBalance});
        return;
      }
      // Round up, a bid below the payload value by less than a gwei can lose against the same payload
      const payloadValueGwei = Number((payload.executionPayloadValue + GWEI_TO_WEI - 1n) / GWEI_TO_WEI);
      const value = this.modules.policy.computeValue({slot, payloadValueGwei, coverableGwei});
      if (value === null) {
        logger.info("Bid policy declined to bid", {
          ...logCtx,
          payloadValueGwei,
          coverableGwei,
          pendingPaymentsGwei,
          unsettledGwei,
        });
        metrics?.bids.total.inc({result: BidResult.policyDeclined});
        return;
      }

      const {executionPayload} = payload;
      const blockHash = toRootHex(executionPayload.blockHash);
      this.modules.payloadStore.add({slot, parentBlockRoot: data.parentBlockRoot, blockHash, payload});

      const bid = createExecutionPayloadBid({
        slot,
        parentBlockRoot: data.parentBlockRoot,
        payloadAttributes: data.payloadAttributes,
        builderIndex: this.modules.builderIndex,
        feeRecipient,
        value,
        payload: {...payload, fork: ForkName.gloas},
      });
      await this.modules.bidPublisher.publish(bid, this.modules.signal);

      metrics?.bids.total.inc({result: BidResult.published});
      logger.info("Published execution payload bid", {
        ...logCtx,
        blockHash,
        value: prettyGweiToEth(value),
        payloadValue: prettyGweiToEth(payloadValueGwei),
        feeRecipient: toHex(feeRecipient),
        gasLimit: executionPayload.gasLimit,
        transactions: executionPayload.transactions.length,
        blobs: bid.blobKzgCommitments.length,
        secFromSlot: clock.secFromSlot(slot),
      });
    } catch (e) {
      if (!isErrorAborted(e)) {
        metrics?.bids.total.inc({result: BidResult.error});
        logger.error("Failed to bid", logCtx, e as Error);
      }
    } finally {
      // A superseded build may already be replaced by a new build with the same ID
      if (this.activeBuilds.get(buildId) === build) {
        this.activeBuilds.delete(buildId);
      }
    }
  }

  /** Time in milliseconds until the bid deadline of a proposal slot, negative once it has passed */
  private getMsToDeadline(slot: Slot): number {
    const {clock, config} = this.modules;
    // The payload is retrieved in the slot before the proposal slot, use the timing of that slot
    const buildFork = config.getForkName(slot - 1);
    return (
      clock.msToSlot(slot) -
      config.getSlotDurationMs(buildFork) +
      config.getSlotComponentDurationMs(buildFork, this.opts.deadlineBps)
    );
  }

  /**
   * Dependent root of the proposer duties for the proposal slot on the branch of the parent block, identifies
   * the proposer preferences to bid against. Taken from the head events. A parent that was not announced as
   * head, e.g. before the first head event after connecting, falls back to the proposer duties, which carry
   * the dependent root of the beacon node's head branch.
   */
  private async getDependentRoot(parentBlockRoot: RootHex, slot: Slot, logCtx: LogData): Promise<RootHex> {
    const {api, headTracker, logger, signal} = this.modules;
    const dependentRoot = headTracker.getDependentRoot(parentBlockRoot, slot);
    if (dependentRoot !== null) {
      return dependentRoot;
    }

    logger.debug("Parent block is not a tracked head, fetching proposer duties for dependent root", logCtx);
    const duties = await api.validator.getProposerDutiesV2({epoch: computeEpochAtSlot(slot)}, {signal});
    return duties.meta().dependentRoot;
  }
}
