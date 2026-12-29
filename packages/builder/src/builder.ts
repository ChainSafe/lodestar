import {ApiClient, routes} from "@lodestar/api";
import {ChainForkConfig, assertEqualParams, createBeaconConfig} from "@lodestar/config";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {Clock, ClockOptions, IClock, computeEpochAtSlot} from "@lodestar/state-transition";
import {BuilderIndex, Epoch, ExecutionAddress, Slot} from "@lodestar/types";
import {Logger, isErrorAborted, toHex, toRootHex} from "@lodestar/utils";
import {BuilderApi, BuilderApiOptions, getBuilderApi} from "./api/impl.js";
import {waitForGenesis} from "./genesis.js";
import {resolveBuilderIdentity} from "./identity.js";
import {Metrics} from "./metrics.js";
import {logNodeVersion, waitForNodeReady} from "./readiness.js";
import {Bidder, BidderOptions} from "./services/bidder.js";
import {BidLedger} from "./services/bidLedger.js";
import {ProportionalBidPolicy, ProportionalBidPolicyOpts} from "./services/bidPolicy.js";
import {BidPublisher} from "./services/bidPublisher.js";
import {BidSelector} from "./services/bidSelector.js";
import {BlockObserver} from "./services/blockObserver.js";
import {BuilderSigner, Keypair} from "./services/builderSigner.js";
import {BuilderStatusTracker} from "./services/builderStatusTracker.js";
import {EnvelopePublisher} from "./services/envelopePublisher.js";
import {HeadTracker} from "./services/headTracker.js";
import {PayloadOrchestrator} from "./services/payloadOrchestrator.js";
import {PayloadSource} from "./services/payloadSource.js";
import {PayloadStore} from "./services/payloadStore.js";
import {ProposerDutiesTracker} from "./services/proposerDutiesTracker.js";
import {ProposerPreferencesTracker} from "./services/proposerPreferencesTracker.js";
import {Revealer} from "./services/revealer.js";

export type BuilderModules = {
  opts: BuilderOptions;
  builderSigner: BuilderSigner;
  blockObserver: BlockObserver;
  builderStatusTracker: BuilderStatusTracker;
  proposerPreferencesTracker: ProposerPreferencesTracker;
  headTracker: HeadTracker;
  proposerDutiesTracker: ProposerDutiesTracker;
  clock: IClock;
  index: BuilderIndex;
  payloadStore: PayloadStore;
  ledger: BidLedger;
  bidder: Bidder;
  revealer: Revealer;
  builderApi: BuilderApi | null;
};

export type BuilderOptions = {
  logger: Logger;
  config: ChainForkConfig;
  keypair: Keypair;
  abortController: AbortController;
  api: ApiClient;
  clock?: ClockOptions;
  /** Fee recipient of built payloads, receives priority fees and MEV */
  executionFeeRecipient: ExecutionAddress;
  metrics: Metrics | null;
  /** Payload construction engine, an execution client is one implementation */
  payloadSource: PayloadSource;
  bidding: BidderOptions &
    ProportionalBidPolicyOpts & {
      /** Maximum time in milliseconds to wait for payload retrieval at the bid deadline */
      getPayloadTimeout: number;
    };
  reveal: {
    /** Defaults to PAYLOAD_ATTESTATION_DUE_BPS of the network */
    cutoffBps?: number;
    /** Timeout in milliseconds of requests to the beacon node, limits a single attempt to publish the envelope */
    requestTimeout?: number;
  };
  /** The builder API is only served if set */
  builderApi?: BuilderApiOptions;
};

// Warn once the beacon node announced heads of this many consecutive slots without emitting the payload attributes
// to build on them. More than one slot as the attributes of the first head after connecting are emitted before it.
const MISSING_PAYLOAD_ATTRIBUTES_WARN_SLOTS = 3;

/**
 * Main class for the Builder client.
 */
export class Builder {
  readonly builderSigner: BuilderSigner;
  readonly proposerPreferencesTracker: ProposerPreferencesTracker;
  readonly headTracker: HeadTracker;
  readonly builderApi: BuilderApi | null;
  private readonly proposerDutiesTracker: ProposerDutiesTracker;
  private readonly blockObserver: BlockObserver;
  private readonly builderStatusTracker: BuilderStatusTracker;
  /** Whether the last poll of the builder failed, balance and pending payments are older than an epoch */
  private builderStatusStale: boolean;
  private builderStatusPolling = false;
  private readonly controller: AbortController;
  private readonly clock: IClock;
  private readonly index: BuilderIndex;
  private readonly logger: Logger;
  private readonly executionFeeRecipient: ExecutionAddress;
  private readonly payloadStore: PayloadStore;
  private readonly ledger: BidLedger;
  private readonly bidder: Bidder;
  private readonly revealer: Revealer;
  private latestHeadSlot: Slot | null = null;
  private headSlotsWithoutPayloadAttributes = 0;
  private missingPayloadAttributesWarned = false;

  constructor({
    opts,
    builderSigner,
    blockObserver,
    builderStatusTracker,
    proposerPreferencesTracker,
    headTracker,
    proposerDutiesTracker,
    clock,
    index,
    payloadStore,
    ledger,
    bidder,
    revealer,
    builderApi,
  }: BuilderModules) {
    this.builderSigner = builderSigner;
    this.blockObserver = blockObserver;
    this.builderStatusTracker = builderStatusTracker;
    this.proposerPreferencesTracker = proposerPreferencesTracker;
    this.headTracker = headTracker;
    this.proposerDutiesTracker = proposerDutiesTracker;
    this.clock = clock;
    this.controller = opts.abortController;
    this.logger = opts.logger;
    this.index = index;
    this.payloadStore = payloadStore;
    this.ledger = ledger;
    this.bidder = bidder;
    this.revealer = revealer;
    this.builderApi = builderApi;

    this.executionFeeRecipient = opts.executionFeeRecipient;

    this.blockObserver.runOnBlock((block) => this.revealer.onBlock(block));
    this.clock.runEverySlot(async (slot) => this.onSlot(slot));
    this.builderStatusStale = this.builderStatusTracker.getStatus().balance === undefined;
    this.clock.runEveryEpoch((epoch) => this.pollBuilderStatus(epoch));
    // Requests of proposers must not wait for their duties to be fetched
    this.clock.runEveryEpoch((epoch) => this.proposerDutiesTracker.prefetch(epoch));
    this.clock.start(this.controller.signal);
    this.subscribeToEvents(opts.api);

    this.logger.info("Builder client initialized", {
      index: this.index,
      executionFeeRecipient: toHex(this.executionFeeRecipient),
      payloadSource: opts.payloadSource.id,
      shareBps: opts.bidding.shareBps,
      deadlineBps: opts.bidding.deadlineBps,
    });
  }

  static async init(opts: BuilderOptions): Promise<Builder> {
    const {api, logger} = opts;
    const genesis = await waitForGenesis(api, logger, opts.abortController.signal);
    logger.info("Genesis fetched from the beacon node", {
      genesisValidatorsRoot: toRootHex(genesis.genesisValidatorsRoot),
    });

    const specRes = await api.config.getSpec();
    assertEqualParams(opts.config, specRes.value());
    logger.info("Verified connected beacon node and builder have the same config");

    const config = createBeaconConfig(opts.config, genesis.genesisValidatorsRoot);
    const builderSigner = new BuilderSigner(config, opts.keypair);

    await waitForNodeReady(api, logger, opts.abortController.signal);
    await logNodeVersion(api, logger);

    const clock = new Clock(config, logger, {genesisTime: Number(genesis.genesisTime), ...opts.clock});

    const index = await resolveBuilderIdentity(
      api,
      logger,
      builderSigner.getPubkeyHex(),
      opts.abortController.signal,
      clock,
      config
    );

    const builderStatusTracker = new BuilderStatusTracker(api, logger, index, opts.metrics);
    const head = await builderStatusTracker.fetchHead();
    if (head !== null) {
      await builderStatusTracker.poll(clock.getCurrentEpoch(), head.state);
    }
    const blockObserver = new BlockObserver(config, logger, api);
    const proposerPreferencesTracker = new ProposerPreferencesTracker();
    const headTracker = new HeadTracker(config);
    const proposerDutiesTracker = new ProposerDutiesTracker(config, api, clock, logger);

    const payloadStore = new PayloadStore();
    const ledger = new BidLedger();
    const signal = opts.abortController.signal;

    const bidder = new Bidder(
      {
        config,
        logger,
        clock,
        api,
        orchestrator: new PayloadOrchestrator(
          opts.payloadSource,
          {getPayloadTimeout: opts.bidding.getPayloadTimeout},
          signal
        ),
        payloadStore,
        ledger,
        policy: new ProportionalBidPolicy(opts.bidding),
        bidPublisher: new BidPublisher({
          api,
          config,
          signer: builderSigner,
          ledger,
          builderIndex: index,
          hasPayload: ({blockHash}) => payloadStore.has(blockHash),
        }),
        proposerPreferencesTracker,
        headTracker,
        getBuilderStatus: () => builderStatusTracker.getStatus(),
        builderIndex: index,
        executionFeeRecipient: opts.executionFeeRecipient,
        metrics: opts.metrics,
        signal,
      },
      opts.bidding
    );

    const revealer = new Revealer(
      {
        config,
        logger,
        clock,
        bidSelector: new BidSelector({config, ledger, builderIndex: index}),
        ledger,
        payloadStore,
        envelopePublisher: new EnvelopePublisher({api, signer: builderSigner, ledger, builderIndex: index}),
        builderIndex: index,
        metrics: opts.metrics,
        signal,
      },
      {
        cutoffBps: opts.reveal.cutoffBps ?? config.PAYLOAD_ATTESTATION_DUE_BPS,
        requestTimeout: opts.reveal.requestTimeout,
      }
    );

    const builderApi =
      opts.builderApi !== undefined
        ? getBuilderApi(
            {config, logger, clock, api, ledger, proposerDutiesTracker, builderIndex: index, metrics: opts.metrics},
            opts.builderApi
          )
        : null;

    return new Builder({
      opts,
      builderSigner,
      blockObserver,
      builderStatusTracker,
      proposerPreferencesTracker,
      headTracker,
      proposerDutiesTracker,
      clock,
      index,
      payloadStore,
      ledger,
      bidder,
      revealer,
      builderApi,
    });
  }

  private async onSlot(slot: number): Promise<void> {
    this.payloadStore.prune(slot);
    this.proposerPreferencesTracker.prune(slot);
    this.headTracker.prune(slot);
    this.ledger.prune(slot);

    // Do not wait an epoch for balance and pending payments after a failed poll, the epoch start has its own poll
    if (this.builderStatusStale && slot % SLOTS_PER_EPOCH !== 0) {
      await this.pollBuilderStatus(computeEpochAtSlot(slot));
    }
  }

  /**
   * Reconciles the bid ledger with the polled builder state. The payment of a won bid is part of the state from
   * the block that selected it. It is a pending payment at first, becomes a pending withdrawal with the next block
   * built on the payload or at the end of the following epoch, and is then debited from the balance. Balance,
   * pending payments and pending withdrawals are read from the state of the head announced before the poll, or of
   * the head block before the first announced head, and the ledger stops reserving the bids won up to its slot.
   */
  private async pollBuilderStatus(epoch: Epoch): Promise<void> {
    // One poll at a time, a poll completing after a later one would bring back the balance of an older state
    if (this.builderStatusPolling) {
      return;
    }

    this.builderStatusPolling = true;
    try {
      const head = this.headTracker.getHead() ?? (await this.builderStatusTracker.fetchHead());
      if (head === null) {
        this.builderStatusStale = true;
        return;
      }
      const polled = await this.builderStatusTracker.poll(epoch, head.state);
      this.builderStatusStale = !polled;
      if (polled) {
        this.ledger.settlePayments(head.slot);
      }
    } finally {
      this.builderStatusPolling = false;
    }
  }

  private subscribeToEvents(api: ApiClient): void {
    const signal = this.controller.signal;
    if (signal.aborted) return;

    const topics = [
      routes.events.EventType.headV2,
      routes.events.EventType.block,
      routes.events.EventType.proposerPreferences,
      routes.events.EventType.payloadAttributes,
    ];
    this.logger.verbose("Subscribing to builder events", {topics: topics.join(",")});
    api.events
      .eventstream({
        topics,
        signal,
        onEvent: (event) => {
          void this.onEvent(event);
        },
        onOpen: () => {
          // Heads announced before a reconnect say nothing about the payload attributes emitted while disconnected
          this.headSlotsWithoutPayloadAttributes = 0;
          void this.fetchProposerPreferences(api);
        },
        onError: (error) => {
          if (!signal.aborted) this.logger.error("Failed to receive builder event", {topics: topics.join(",")}, error);
        },
        onClose: () => {
          if (signal.aborted) {
            this.logger.verbose("Closed builder event stream", {topics: topics.join(",")});
          } else {
            this.logger.error("Builder event stream closed unexpectedly", {topics: topics.join(",")});
          }
        },
      })
      .catch((error: unknown) => {
        if (!signal.aborted && !isErrorAborted(error)) {
          this.logger.error(
            "Failed to subscribe to builder events",
            {topics: topics.join(",")},
            error instanceof Error ? error : Error(String(error))
          );
        }
      });
  }

  /**
   * Proposer preferences are only broadcast once per proposal slot, fetch the ones the beacon node
   * already knows to cover those missed while not connected, e.g. after a restart
   */
  private async fetchProposerPreferences(api: ApiClient): Promise<void> {
    const signal = this.controller.signal;

    try {
      const preferences = (await api.beacon.getProposerPreferences({}, {signal})).value();
      for (const signedProposerPreferences of preferences) {
        // Does not replace preferences already received from the event stream
        this.proposerPreferencesTracker.onProposerPreferences(signedProposerPreferences);
      }
      this.logger.verbose("Fetched proposer preferences", {count: preferences.length});
      await this.bidder.onProposerPreferences();
    } catch (error) {
      if (!signal.aborted && !isErrorAborted(error)) {
        this.logger.warn(
          "Failed to fetch proposer preferences",
          {},
          error instanceof Error ? error : Error(String(error))
        );
      }
    }
  }

  /**
   * Only blocks that selected one of our bids have to be fetched to reveal the payload. Blocks of slots we bid on
   * are fetched as well, the revealer logs which bid was selected over ours. A block that selected our builder is always
   * fetched, even if no bid is recorded for its slot, to surface the inconsistency.
   */
  private isRelevantBlock(event: routes.events.EventData[routes.events.EventType.block]): boolean {
    // Pre-Gloas block events do not identify the builder, those are ignored by the block observer
    if (!("builderIndex" in event)) {
      return true;
    }

    if (event.builderIndex === this.index || this.ledger.getBidsForSlot(event.slot).length > 0) {
      return true;
    }

    this.logger.debug("Ignoring block of another builder in slot without own bid", {
      slot: event.slot,
      blockRoot: event.block,
      builderIndex: event.builderIndex,
    });
    return false;
  }

  private async onEvent(event: routes.events.BeaconEvent): Promise<void> {
    const signal = this.controller.signal;
    if (signal.aborted) return;

    try {
      switch (event.type) {
        case routes.events.EventType.headV2:
          this.headTracker.onHead(event.message.data);
          this.proposerDutiesTracker.onHead(event.message.data);
          this.checkPayloadAttributesEmitted(event.message.data.slot);
          break;
        case routes.events.EventType.block:
          if (this.isRelevantBlock(event.message)) {
            await this.blockObserver.processBlockEvent(event.message, signal);
          }
          break;
        case routes.events.EventType.proposerPreferences:
          this.proposerPreferencesTracker.onProposerPreferences(event.message.data);
          await this.bidder.onProposerPreferences(event.message.data.message.proposalSlot);
          break;
        case routes.events.EventType.payloadAttributes:
          this.headSlotsWithoutPayloadAttributes = 0;
          this.missingPayloadAttributesWarned = false;
          await this.bidder.onPayloadAttributes(event.message);
          break;
      }
    } catch (error) {
      if (!signal.aborted && !isErrorAborted(error)) {
        this.logger.warn(
          "Failed to process builder event",
          {eventType: event.type},
          error instanceof Error ? error : Error(String(error))
        );
      }
    }
  }

  /**
   * Counts the slots with a timely head announced since the last payload attributes. A beacon node emitting them
   * for every slot keeps the count at 0 or 1, the attributes for the next slot follow each head. Head events prove
   * the event stream is delivering, the builder is not just starting up or disconnected.
   */
  private checkPayloadAttributesEmitted(headSlot: Slot): void {
    // A beacon node that is catching up announces heads of past slots in a burst, payload attributes are only
    // emitted once per slot and for the current slot
    if (headSlot < this.clock.getCurrentSlot()) return;
    // The head of a slot can be announced more than once, e.g. when its payload becomes available
    if (this.latestHeadSlot !== null && headSlot <= this.latestHeadSlot) return;
    this.latestHeadSlot = headSlot;

    // The count starts again when the event stream reconnects, only warn once until payload attributes are received
    if (
      ++this.headSlotsWithoutPayloadAttributes >= MISSING_PAYLOAD_ATTRIBUTES_WARN_SLOTS &&
      !this.missingPayloadAttributesWarned
    ) {
      this.missingPayloadAttributesWarned = true;
      this.logger.warn("Not receiving payload attributes from the beacon node, ensure it runs with proper settings", {
        headSlot,
        slotsWithoutPayloadAttributes: this.headSlotsWithoutPayloadAttributes,
      });
    }
  }

  async close(): Promise<void> {
    this.controller.abort();
  }
}
