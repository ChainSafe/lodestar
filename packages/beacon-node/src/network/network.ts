import type {PeerScoreStatsDump} from "@libp2p/gossipsub/score";
import type {PublishOpts} from "@libp2p/gossipsub/types";
import type {PeerId, PrivateKey} from "@libp2p/interface";
import {peerIdFromPrivateKey} from "@libp2p/peer-id";
import {routes} from "@lodestar/api";
import {BeaconConfig} from "@lodestar/config";
import {LoggerNode} from "@lodestar/logger/node";
import {ForkAll, ForkName, ForkSeq, isForkPostIzar} from "@lodestar/params";
import {ResponseIncoming} from "@lodestar/reqresp";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {
  AttesterSlashing,
  DataColumnSidecar,
  LightClientBootstrap,
  LightClientFinalityUpdate,
  LightClientOptimisticUpdate,
  LightClientUpdate,
  Root,
  SignedAggregateAndProof,
  SignedBeaconBlock,
  SignedExecutionPayloadEnvelope,
  SingleAttestation,
  Slot,
  SlotRootHex,
  SubnetID,
  altair,
  capella,
  fulu,
  gloas,
  isGloasDataColumnSidecar,
  phase0,
} from "@lodestar/types";
import {defer, prettyPrintIndices, sleep} from "@lodestar/utils";
import {BlockInputSource} from "../chain/blocks/blockInput/types.js";
import {ChainEvent, IBeaconChain} from "../chain/index.js";
import {ObservedGossipPublish, PqPublishObserver} from "../chain/pq/telemetry/types.js";
import {computeSubnetForDataColumnSidecar} from "../chain/validation/dataColumnSidecar.js";
import {GoodByeReasonCode} from "../constants/index.js";
import {IBeaconDb} from "../db/interface.js";
import {Metrics} from "../metrics/index.js";
import {IClock} from "../util/clock.js";
import {CustodyConfig} from "../util/dataColumns.js";
import {PeerIdStr, peerIdToString} from "../util/peerId.js";
import {promiseAllMaybeAsync} from "../util/promises.js";
import {
  BeaconBlocksByRootRequest,
  DataColumnSidecarsByRootRequest,
  ExecutionPayloadEnvelopesByRootRequest,
} from "../util/types.js";
import {INetworkCore, WorkerNetworkCore} from "./core/index.js";
import {INetworkEventBus, NetworkEvent, NetworkEventBus, NetworkEventData} from "./events.js";
import {FORK_EPOCH_LOOKAHEAD, getActiveForkBoundaries, getCurrentAndNextForkBoundary} from "./forks.js";
import {GossipHandlers, GossipTopicMap, GossipType, GossipTypeMap} from "./gossip/index.js";
import {
  getGossipSSZType,
  gossipTopicAllowPublishToZeroPeers,
  gossipTopicIgnoreDuplicatePublishError,
  stringifyGossipTopic,
} from "./gossip/topic.js";
import {INetwork} from "./interface.js";
import {NetworkOptions} from "./options.js";
import {PeerAction, PeerScoreStats} from "./peers/index.js";
import {PeerSyncMeta} from "./peers/peersData.js";
import {AggregatorTracker} from "./processor/aggregatorTracker.js";
import {NetworkProcessor, PendingGossipsubMessage} from "./processor/index.js";
import {ReqRespMethod} from "./reqresp/index.js";
import {GetReqRespHandlerFn, Version, requestSszTypeByMethod, responseSszTypeByMethod} from "./reqresp/types.js";
import {
  collectExactOneTyped,
  collectMaxResponseTyped,
  collectMaxResponseTypedWithBytes,
} from "./reqresp/utils/collect.js";
import {collectSequentialBlocksInRange} from "./reqresp/utils/collectSequentialBlocksInRange.js";
import {CommitteeSubscription} from "./subnets/index.js";
import {isPublishDuplicateError, prettyPrintPeerIdStr} from "./util.js";

type NetworkModules = {
  opts: NetworkOptions;
  privateKey: PrivateKey;
  config: BeaconConfig;
  logger: LoggerNode;
  chain: IBeaconChain;
  networkEventBus: NetworkEventBus;
  aggregatorTracker: AggregatorTracker;
  networkProcessor: NetworkProcessor;
  core: INetworkCore;
};

export type NetworkInitModules = {
  opts: NetworkOptions;
  config: BeaconConfig;
  privateKey: PrivateKey;
  peerStoreDir?: string;
  metadataFile?: string;
  logger: LoggerNode;
  metrics: Metrics | null;
  chain: IBeaconChain;
  db: IBeaconDb;
  getReqRespHandler: GetReqRespHandlerFn;
  // Optionally pass custom GossipHandlers, for testing
  gossipHandlers?: GossipHandlers;
};

/**
 * Front class that consumers interact with. libp2p runs in a worker thread.
 */
export class Network implements INetwork {
  readonly peerId: PeerId;
  readonly custodyConfig: CustodyConfig;
  // TODO: Make private
  readonly events: INetworkEventBus;

  private readonly logger: LoggerNode;
  private readonly config: BeaconConfig;
  private readonly clock: IClock;
  private readonly chain: IBeaconChain;
  // Used only for sleep() statements
  private readonly controller: AbortController;

  // TODO: Review
  private readonly networkProcessor: NetworkProcessor;
  private readonly core: INetworkCore;
  private readonly aggregatorTracker: AggregatorTracker;

  private subscribedToCoreTopics = false;
  private connectedPeersSyncMeta = new Map<PeerIdStr, Omit<PeerSyncMeta, "peerId">>();
  private closePromise: Promise<void> | undefined;

  constructor(modules: NetworkModules) {
    this.peerId = peerIdFromPrivateKey(modules.privateKey);
    this.config = modules.config;
    this.custodyConfig = modules.chain.custodyConfig;
    this.logger = modules.logger;
    this.chain = modules.chain;
    this.clock = modules.chain.clock;
    this.controller = new AbortController();
    this.events = modules.networkEventBus;
    this.networkProcessor = modules.networkProcessor;
    this.core = modules.core;
    this.aggregatorTracker = modules.aggregatorTracker;

    this.events.on(NetworkEvent.peerConnected, this.onPeerConnected);
    this.events.on(NetworkEvent.peerDisconnected, this.onPeerDisconnected);
    this.chain.emitter.on(routes.events.EventType.head, this.onHead);
    this.chain.emitter.on(routes.events.EventType.lightClientFinalityUpdate, this.onLightClientFinalityUpdate);
    this.chain.emitter.on(routes.events.EventType.lightClientOptimisticUpdate, this.onLightClientOptimisticUpdate);
    this.chain.emitter.on(ChainEvent.updateTargetCustodyGroupCount, this.onTargetGroupCountUpdated);
    this.chain.emitter.on(ChainEvent.publishDataColumns, this.onPublishDataColumns);
    this.chain.emitter.on(ChainEvent.publishProposerSlashing, this.onPublishProposerSlashing);
    this.chain.emitter.on(ChainEvent.updateStatus, this.onUpdateStatus);
    this.chain.emitter.on(ChainEvent.localProposalSlots, this.onLocalProposalSlots);
  }

  static async init({
    opts,
    config,
    logger,
    metrics,
    chain,
    db,
    gossipHandlers,
    privateKey,
    peerStoreDir,
    metadataFile,
    getReqRespHandler,
  }: NetworkInitModules): Promise<Network> {
    const events = new NetworkEventBus();
    // Attached before the core starts, so the subscription stream's first records are not lost
    if (chain.attestationTelemetry) {
      events.on(NetworkEvent.clAttnetSubscription, chain.attestationTelemetry.attnetSubscription);
    }
    const aggregatorTracker = new AggregatorTracker();

    const activeValidatorCount = chain.getHeadState().activeValidatorCount;
    const initialStatus = chain.getStatus();
    const initialCustodyGroupCount = chain.custodyConfig.targetCustodyGroupCount;

    const core = await WorkerNetworkCore.init({
      opts: {
        ...opts,
        clAttnetSubscriptions: Boolean(chain.attestationTelemetry),
        telemetryReceiptTopics: [
          ...(chain.clTelemetry ? [GossipType.beacon_block, GossipType.execution_payload] : []),
          ...(chain.attestationTelemetry ? [GossipType.beacon_attestation] : []),
        ],
        peerStoreDir,
        metadataFile,
        metricsEnabled: Boolean(metrics),
        activeValidatorCount,
        genesisTime: chain.genesisTime,
        initialStatus,
        initialCustodyGroupCount,
      },
      config,
      privateKey,
      logger,
      events,
      metrics,
      getReqRespHandler,
    });

    const networkProcessor = new NetworkProcessor(
      {chain, db, config, logger, metrics, events, gossipHandlers, core, aggregatorTracker},
      opts
    );

    const multiaddresses = opts.localMultiaddrs?.join(",");
    const peerId = peerIdFromPrivateKey(privateKey);
    logger.info(`PeerId ${peerIdToString(peerId)}, Multiaddrs ${multiaddresses}`);

    return new Network({
      opts,
      privateKey,
      config,
      logger,
      chain,
      networkEventBus: events,
      aggregatorTracker,
      networkProcessor,
      core,
    });
  }

  get closed(): boolean {
    return this.controller.signal.aborted;
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    const completion = defer<void>();
    this.closePromise = completion.promise;
    void this.closeInternal().then(completion.resolve, completion.reject);
    return this.closePromise;
  }

  private async closeInternal(): Promise<void> {
    this.controller.abort();

    this.events.off(NetworkEvent.peerConnected, this.onPeerConnected);
    this.events.off(NetworkEvent.peerDisconnected, this.onPeerDisconnected);
    if (this.chain.attestationTelemetry) {
      this.events.off(NetworkEvent.clAttnetSubscription, this.chain.attestationTelemetry.attnetSubscription);
    }
    this.chain.emitter.off(routes.events.EventType.head, this.onHead);
    this.chain.emitter.off(routes.events.EventType.lightClientFinalityUpdate, this.onLightClientFinalityUpdate);
    this.chain.emitter.off(routes.events.EventType.lightClientOptimisticUpdate, this.onLightClientOptimisticUpdate);
    this.chain.emitter.off(ChainEvent.updateTargetCustodyGroupCount, this.onTargetGroupCountUpdated);
    this.chain.emitter.off(ChainEvent.publishDataColumns, this.onPublishDataColumns);
    this.chain.emitter.off(ChainEvent.publishProposerSlashing, this.onPublishProposerSlashing);
    this.chain.emitter.off(ChainEvent.updateStatus, this.onUpdateStatus);
    this.chain.emitter.off(ChainEvent.localProposalSlots, this.onLocalProposalSlots);
    this.connectedPeersSyncMeta.clear();
    this.subscribedToCoreTopics = false;
    const results = await Promise.allSettled([this.networkProcessor.stop(), this.core.close()]);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
    this.logger.debug("network core closed");
  }

  async scrapeMetrics(): Promise<string> {
    return this.core.scrapeMetrics();
  }

  /**
   * Request att subnets up `toSlot`. Network will ensure to mantain some peers for each
   */
  async prepareBeaconCommitteeSubnets(subscriptions: CommitteeSubscription[]): Promise<void> {
    for (const subscription of subscriptions) {
      if (subscription.isAggregator) {
        this.aggregatorTracker.addAggregator(subscription.subnet, subscription.slot);
      }
    }
    this.aggregatorTracker.prune();

    return this.core.prepareBeaconCommitteeSubnets(subscriptions);
  }

  /** The core subscribes to all attestation subnets before these proposals, see `slotsToSubscribeBeforeProposalDuty` */
  private onLocalProposalSlots = (proposalSlots: Slot[]): void => {
    this.core.addLocalProposalSlots(proposalSlots).catch((e) => {
      this.logger.debug("Error adding local proposal slots", {slots: proposalSlots.join(",")}, e as Error);
    });
  };

  async prepareSyncCommitteeSubnets(subscriptions: CommitteeSubscription[]): Promise<void> {
    return this.core.prepareSyncCommitteeSubnets(subscriptions);
  }

  /**
   * The app layer needs to refresh the status of some peers. The sync have reached a target
   */
  async reStatusPeers(peers: PeerIdStr[]): Promise<void> {
    return this.core.reStatusPeers(peers);
  }

  async goodbyeAndDisconnect(peer: PeerIdStr, reason: GoodByeReasonCode): Promise<void> {
    return this.core.goodbyeAndDisconnect(peer, reason);
  }

  searchUnknownBlock(slotRoot: SlotRootHex, source: BlockInputSource, peer?: PeerIdStr): void {
    this.networkProcessor.searchUnknownBlock(slotRoot, source, peer);
  }

  searchUnknownEnvelope(slotRoot: SlotRootHex, source: BlockInputSource, peer?: PeerIdStr): void {
    this.networkProcessor.searchUnknownEnvelope(slotRoot, source, peer);
  }

  async reportPeer(peer: PeerIdStr, action: PeerAction, actionName: string): Promise<void> {
    return this.core.reportPeer(peer, action, actionName);
  }

  // REST API queries
  getConnectedPeers(): PeerIdStr[] {
    return Array.from(this.connectedPeersSyncMeta.keys());
  }

  getConnectedPeerSyncMeta(peerId: PeerIdStr): PeerSyncMeta {
    const syncMeta = this.connectedPeersSyncMeta.get(peerId);
    if (!syncMeta) {
      throw new Error(`peerId=${prettyPrintPeerIdStr(peerId)} not in connectedPeerSyncMeta`);
    }
    return {peerId, ...syncMeta};
  }

  getConnectedPeerCount(): number {
    return this.connectedPeersSyncMeta.size;
  }

  async getNetworkIdentity(): Promise<routes.node.NetworkIdentity> {
    return this.core.getNetworkIdentity();
  }

  /**
   * Subscribe to all gossip events. Safe to call multiple times
   */
  async subscribeGossipCoreTopics(): Promise<void> {
    if (!this.subscribedToCoreTopics) {
      await this.core.subscribeGossipCoreTopics();
      if (this.closed) return;
      // Only mark subscribedToCoreTopics if worker resolved this call
      this.subscribedToCoreTopics = true;
    }
  }

  /**
   * Unsubscribe from all gossip events. Safe to call multiple times
   */
  async unsubscribeGossipCoreTopics(): Promise<void> {
    // Drop all the gossip validation queues
    this.networkProcessor.dropAllJobs();

    await this.core.unsubscribeGossipCoreTopics();
    this.subscribedToCoreTopics = false;
  }

  isSubscribedToGossipCoreTopics(): boolean {
    return this.subscribedToCoreTopics;
  }

  shouldAggregate(subnet: SubnetID, slot: number): boolean {
    return this.aggregatorTracker.shouldAggregate(subnet, slot);
  }

  // Gossip

  async publishBeaconBlock(signedBlock: SignedBeaconBlock<ForkAll>): Promise<number> {
    const epoch = computeEpochAtSlot(signedBlock.message.slot);
    const boundary = this.config.getForkBoundaryAtEpoch(epoch);

    return this.publishGossip<GossipType.beacon_block>(
      {type: GossipType.beacon_block, boundary},
      signedBlock,
      undefined,
      this.chain.clTelemetry?.blockPublication(signedBlock)
    );
  }

  // ADVERSARIAL (devnet test only): split peers into disjoint sets and gossip the majority (canonical) block to
  // the larger set and the minority blocks to even shares of the smaller `minorityBps` fraction, without importing
  // any of them. Used to split the network's view for a proposer equivocation.
  async publishBeaconBlockPartition(
    majorityBlock: SignedBeaconBlock<ForkAll>,
    minorityBlocks: SignedBeaconBlock<ForkAll>[],
    minorityBps: number
  ): Promise<{majorityPeers: number; minorityPeers: number[]}> {
    const epoch = computeEpochAtSlot(majorityBlock.message.slot);
    const boundary = this.config.getForkBoundaryAtEpoch(epoch);
    const topic = {type: GossipType.beacon_block, boundary} as const;
    const topicStr = stringifyGossipTopic(this.config, topic);
    const sszType = getGossipSSZType(topic);
    // Call `sszType.serialize` as a member so its `this` binding is preserved (extracting it to a variable breaks it).
    const serialize = (block: SignedBeaconBlock<ForkAll>): Uint8Array =>
      (sszType.serialize as (object: GossipTypeMap[GossipType]) => Uint8Array)(block);
    const result = await this.core.publishGossipPartition(
      topicStr,
      serialize(majorityBlock),
      minorityBlocks.map(serialize),
      minorityBps
    );

    this.logger.verbose("Publish partition", {
      topic: topicStr,
      majorityPeers: result.majorityPeers,
      minorityPeers: result.minorityPeers.join(","),
      minorityBps,
      currentSlot: this.clock.currentSlot,
    });
    return result;
  }

  async publishToFirstPeers<K extends GossipType.beacon_block | GossipType.execution_payload>(
    type: K,
    object: GossipTypeMap[K],
    slot: Slot,
    firstPeersBps: number,
    delayMs: number
  ): Promise<{firstPeers: number; otherPeers: number}> {
    const topic = {type, boundary: this.config.getForkBoundaryAtEpoch(computeEpochAtSlot(slot))} as GossipTopicMap[K];
    const topicStr = stringifyGossipTopic(this.config, topic);
    const sszType = getGossipSSZType(topic);
    const data = (sszType.serialize as (object: GossipTypeMap[GossipType]) => Uint8Array)(object);
    const result = await this.core.publishGossipToFirstPeers(topicStr, data, firstPeersBps, delayMs);
    this.logger.verbose("Publish to first peers", {topic: topicStr, ...result, delayMs});
    return result;
  }

  async publishDataColumnSidecar(
    dataColumnSidecar: DataColumnSidecar
  ): Promise<{sentPeers: number; alreadyPublished: boolean}> {
    const slot = isGloasDataColumnSidecar(dataColumnSidecar)
      ? dataColumnSidecar.slot
      : dataColumnSidecar.signedBlockHeader.message.slot;
    const epoch = computeEpochAtSlot(slot);
    const boundary = this.config.getForkBoundaryAtEpoch(epoch);

    const subnet = computeSubnetForDataColumnSidecar(this.config, dataColumnSidecar);
    try {
      const sentPeers = await this.publishGossip<GossipType.data_column_sidecar>(
        {type: GossipType.data_column_sidecar, boundary, subnet},
        dataColumnSidecar
      );
      return {sentPeers, alreadyPublished: false};
    } catch (e) {
      if (isPublishDuplicateError(e as Error)) {
        return {sentPeers: 0, alreadyPublished: true};
      }
      throw e;
    }
  }

  async publishBeaconAggregateAndProof(aggregateAndProof: SignedAggregateAndProof): Promise<number> {
    const epoch = computeEpochAtSlot(aggregateAndProof.message.aggregate.data.slot);
    const boundary = this.config.getForkBoundaryAtEpoch(epoch);

    return this.publishGossip<GossipType.beacon_aggregate_and_proof>(
      {type: GossipType.beacon_aggregate_and_proof, boundary},
      aggregateAndProof
    );
  }

  async publishBeaconAttestation(
    attestation: SingleAttestation,
    subnet: SubnetID,
    observer?: PqPublishObserver
  ): Promise<number> {
    const epoch = computeEpochAtSlot(attestation.data.slot);
    const boundary = this.config.getForkBoundaryAtEpoch(epoch);

    return this.publishGossip<GossipType.beacon_attestation>(
      {type: GossipType.beacon_attestation, boundary, subnet},
      attestation,
      undefined,
      observer
    );
  }

  async publishVoluntaryExit(voluntaryExit: phase0.SignedVoluntaryExit): Promise<number> {
    // An exit stays valid indefinitely but peers unsubscribe from the topics of previous forks
    const boundary = this.config.getForkBoundaryAtEpoch(this.clock.currentEpoch);

    return this.publishGossip<GossipType.voluntary_exit>({type: GossipType.voluntary_exit, boundary}, voluntaryExit);
  }

  async publishBlsToExecutionChange(blsToExecutionChange: capella.SignedBLSToExecutionChange): Promise<number> {
    const publishChanges: Promise<number>[] = [];
    for (const boundary of getActiveForkBoundaries(this.config, this.clock.currentEpoch)) {
      const fork = ForkSeq[boundary.fork];

      if (fork >= ForkSeq.capella) {
        const publishPromise = this.publishGossip<GossipType.bls_to_execution_change>(
          {type: GossipType.bls_to_execution_change, boundary},
          blsToExecutionChange
        );
        publishChanges.push(publishPromise);
      }
    }

    if (publishChanges.length === 0) {
      throw Error("No capella+ fork active yet to publish blsToExecutionChange");
    }
    try {
      return await Promise.any(publishChanges);
    } finally {
      await Promise.allSettled(publishChanges);
    }
  }

  async publishProposerSlashing(proposerSlashing: phase0.ProposerSlashing): Promise<number> {
    // The slashed headers can be from a previous fork but peers unsubscribe from the topics of previous forks
    const boundary = this.config.getForkBoundaryAtEpoch(this.clock.currentEpoch);

    return this.publishGossip<GossipType.proposer_slashing>(
      {type: GossipType.proposer_slashing, boundary},
      proposerSlashing
    );
  }

  async publishAttesterSlashing(attesterSlashing: AttesterSlashing<ForkAll>): Promise<number> {
    // The slashed attestations can be from a previous fork but peers unsubscribe from the topics of previous forks
    const boundary = this.config.getForkBoundaryAtEpoch(this.clock.currentEpoch);

    return this.publishGossip<GossipType.attester_slashing>(
      {type: GossipType.attester_slashing, boundary},
      attesterSlashing
    );
  }

  async publishSyncCommitteeSignature(signature: altair.SyncCommitteeMessage, subnet: SubnetID): Promise<number> {
    const epoch = computeEpochAtSlot(signature.slot);
    const boundary = this.config.getForkBoundaryAtEpoch(epoch);

    return this.publishGossip<GossipType.sync_committee>(
      {type: GossipType.sync_committee, boundary, subnet},
      signature
    );
  }

  async publishContributionAndProof(contributionAndProof: altair.SignedContributionAndProof): Promise<number> {
    const epoch = computeEpochAtSlot(contributionAndProof.message.contribution.slot);
    const boundary = this.config.getForkBoundaryAtEpoch(epoch);

    return this.publishGossip<GossipType.sync_committee_contribution_and_proof>(
      {type: GossipType.sync_committee_contribution_and_proof, boundary},
      contributionAndProof
    );
  }

  async publishLightClientFinalityUpdate(update: LightClientFinalityUpdate): Promise<number> {
    const epoch = computeEpochAtSlot(update.attestedHeader.beacon.slot);
    const boundary = this.config.getForkBoundaryAtEpoch(epoch);

    return this.publishGossip<GossipType.light_client_finality_update>(
      {type: GossipType.light_client_finality_update, boundary},
      update
    );
  }

  async publishLightClientOptimisticUpdate(update: LightClientOptimisticUpdate): Promise<number> {
    const epoch = computeEpochAtSlot(update.attestedHeader.beacon.slot);
    const boundary = this.config.getForkBoundaryAtEpoch(epoch);

    return this.publishGossip<GossipType.light_client_optimistic_update>(
      {type: GossipType.light_client_optimistic_update, boundary},
      update
    );
  }

  async publishSignedExecutionPayloadEnvelope(signedEnvelope: SignedExecutionPayloadEnvelope): Promise<number> {
    const epoch = computeEpochAtSlot(signedEnvelope.message.payload.slotNumber);
    const boundary = this.config.getForkBoundaryAtEpoch(epoch);

    return this.publishGossip<GossipType.execution_payload>(
      {type: GossipType.execution_payload, boundary},
      signedEnvelope,
      undefined,
      this.chain.clTelemetry?.envelopePublication(signedEnvelope)
    );
  }

  async publishSignedExecutionPayloadEnvelopeOnNextForkTopic(
    signedEnvelope: SignedExecutionPayloadEnvelope
  ): Promise<{fork: ForkName; sentPeers: number} | null> {
    const epoch = computeEpochAtSlot(signedEnvelope.message.payload.slotNumber);
    const {currentBoundary, nextBoundary} = getCurrentAndNextForkBoundary(this.config, epoch);
    if (
      nextBoundary === undefined ||
      // A boundary of the blob schedule has another topic but the same types
      nextBoundary.fork === currentBoundary.fork ||
      // Peers are not subscribed yet
      epoch < nextBoundary.epoch - FORK_EPOCH_LOOKAHEAD
    ) {
      return null;
    }

    const topic = {type: GossipType.execution_payload, boundary: nextBoundary} as const;
    // Keep the values of the own envelope and fill what only exists in the next fork with defaults
    const converted = getGossipSSZType(topic).defaultValue() as SignedExecutionPayloadEnvelope;
    const executionRequests = {...converted.message.executionRequests, ...signedEnvelope.message.executionRequests};
    if (isForkPostIzar(nextBoundary.fork) && !isForkPostIzar(currentBoundary.fork)) {
      // The builder deposits of the forks before Izar are in another field from Izar
      const {builderDeposits} = signedEnvelope.message.executionRequests as gloas.ExecutionRequests;
      Object.assign(executionRequests, {legacyBuilderDeposits: builderDeposits, builderDeposits: []});
    }
    converted.message = {
      ...converted.message,
      ...signedEnvelope.message,
      executionRequests,
    } as SignedExecutionPayloadEnvelope["message"];
    const signature = new Uint8Array(converted.signature.length);
    signature.set(signedEnvelope.signature.subarray(0, signature.length));
    converted.signature = signature;

    const sentPeers = await this.publishGossip<GossipType.execution_payload>(topic, converted);
    return {fork: nextBoundary.fork, sentPeers};
  }

  async publishSignedExecutionPayloadEnvelopesToPeers(
    signedEnvelopes: SignedExecutionPayloadEnvelope[],
    peerIds: string[]
  ): Promise<number> {
    if (signedEnvelopes.length === 0) {
      return 0;
    }
    const epoch = computeEpochAtSlot(signedEnvelopes[0].message.payload.slotNumber);
    const boundary = this.config.getForkBoundaryAtEpoch(epoch);
    const topic = {type: GossipType.execution_payload, boundary} as const;
    const topicStr = stringifyGossipTopic(this.config, topic);
    const sszType = getGossipSSZType(topic);
    const dataList = signedEnvelopes.map((signedEnvelope) =>
      (sszType.serialize as (object: GossipTypeMap[GossipType]) => Uint8Array)(signedEnvelope)
    );
    const sent = await this.core.publishGossipToPeers(topicStr, dataList, peerIds);
    this.logger.verbose("Publish to peers", {topic: topicStr, messages: dataList.length, sent, peers: peerIds.length});
    return sent;
  }

  async publishSignedExecutionPayloadBid(signedBid: gloas.SignedExecutionPayloadBid): Promise<number> {
    const epoch = computeEpochAtSlot(signedBid.message.slot);
    const boundary = this.config.getForkBoundaryAtEpoch(epoch);

    return this.publishGossip<GossipType.execution_payload_bid>(
      {type: GossipType.execution_payload_bid, boundary},
      signedBid,
      {floodPublish: true}
    );
  }

  async publishPayloadAttestationMessage(payloadAttestationMessage: gloas.PayloadAttestationMessage): Promise<number> {
    const epoch = computeEpochAtSlot(payloadAttestationMessage.data.slot);
    const boundary = this.config.getForkBoundaryAtEpoch(epoch);

    return this.publishGossip<GossipType.payload_attestation_message>(
      {type: GossipType.payload_attestation_message, boundary},
      payloadAttestationMessage
    );
  }

  async publishProposerPreferences(signedProposerPreferences: gloas.SignedProposerPreferences): Promise<number> {
    const epoch = computeEpochAtSlot(signedProposerPreferences.message.proposalSlot);
    const boundary = this.config.getForkBoundaryAtEpoch(epoch);

    return this.publishGossip<GossipType.proposer_preferences>(
      {type: GossipType.proposer_preferences, boundary},
      signedProposerPreferences
    );
  }

  private async publishGossip<K extends GossipType>(
    topic: GossipTopicMap[K],
    object: GossipTypeMap[K],
    opts?: PublishOpts,
    observer?: PqPublishObserver
  ): Promise<number> {
    const topicStr = stringifyGossipTopic(this.config, topic);
    const sszType = getGossipSSZType(topic);
    let messageData: Uint8Array;
    try {
      messageData = (sszType.serialize as (object: GossipTypeMap[GossipType]) => Uint8Array)(object);
    } catch (e) {
      observer?.failed(e);
      throw e;
    }
    const publishOpts: PublishOpts = {
      ignoreDuplicatePublishError: gossipTopicIgnoreDuplicatePublishError[topic.type],
      // Leave undefined unless the topic opts out, so `--network.allowPublishToZeroPeers` still applies
      allowPublishToZeroTopicPeers: gossipTopicAllowPublishToZeroPeers[topic.type] ? true : undefined,
      ...opts,
    };
    let sentPeers: number;
    if (observer === undefined) {
      sentPeers = await this.core.publishGossip(topicStr, messageData, publishOpts);
    } else {
      observer.requested(topicStr, messageData);
      let published: ObservedGossipPublish;
      try {
        published = await this.core.publishGossipObserved(topicStr, messageData, publishOpts);
      } catch (e) {
        observer.failed(e);
        throw e;
      }
      if ("error" in published) {
        const {error, invoked, returned} = published;
        // As the worker boundary rebuilds the error of a rejection
        const e = Object.assign(Error(error.message), {name: error.name});
        if (error.stack !== undefined) e.stack = error.stack;
        observer.failed(e, {invoked, returned});
        throw e;
      }
      sentPeers = published.recipients;
      observer.returned(sentPeers, published.observation);
    }

    this.logger.verbose("Publish to topic", {topic: topicStr, sentPeers, currentSlot: this.clock.currentSlot});
    return sentPeers;
  }

  // ReqResp

  async sendBeaconBlocksByRange(
    peerId: PeerIdStr,
    request: phase0.BeaconBlocksByRangeRequest
  ): Promise<SignedBeaconBlock<ForkAll>[]> {
    return collectSequentialBlocksInRange(
      this.sendReqRespRequest(
        peerId,
        ReqRespMethod.BeaconBlocksByRange,
        // Before altair, prioritize V2. After altair only request V2
        this.config.getForkSeq(this.clock.currentSlot) >= ForkSeq.altair ? [Version.V2] : [Version.V2, Version.V1],
        request
      ),
      request,
      this.chain.serializedCache,
      () => this.reportInvalidResponse(peerId)
    );
  }

  async sendBeaconBlocksByRoot(
    peerId: PeerIdStr,
    request: BeaconBlocksByRootRequest
  ): Promise<SignedBeaconBlock<ForkAll>[]> {
    return collectMaxResponseTypedWithBytes(
      this.sendReqRespRequest(
        peerId,
        ReqRespMethod.BeaconBlocksByRoot,
        // Before altair, prioritize V2. After altair only request V2
        this.config.getForkSeq(this.clock.currentSlot) >= ForkSeq.altair ? [Version.V2] : [Version.V2, Version.V1],
        request
      ),
      request.length,
      responseSszTypeByMethod[ReqRespMethod.BeaconBlocksByRoot],
      this.chain.serializedCache,
      () => this.reportInvalidResponse(peerId)
    );
  }

  async sendBeaconBlocksByHead(
    peerId: PeerIdStr,
    request: fulu.BeaconBlocksByHeadRequest
  ): Promise<SignedBeaconBlock<ForkAll>[]> {
    return collectMaxResponseTypedWithBytes(
      this.sendReqRespRequest(peerId, ReqRespMethod.BeaconBlocksByHead, [Version.V1], request),
      Math.min(request.count, this.config.MAX_REQUEST_BLOCKS_DENEB),
      responseSszTypeByMethod[ReqRespMethod.BeaconBlocksByHead],
      this.chain.serializedCache,
      () => this.reportInvalidResponse(peerId)
    );
  }

  async sendLightClientBootstrap(peerId: PeerIdStr, request: Root): Promise<LightClientBootstrap> {
    return collectExactOneTyped(
      this.sendReqRespRequest(peerId, ReqRespMethod.LightClientBootstrap, [Version.V1], request),
      responseSszTypeByMethod[ReqRespMethod.LightClientBootstrap],
      () => this.reportInvalidResponse(peerId)
    );
  }

  async sendLightClientOptimisticUpdate(peerId: PeerIdStr): Promise<LightClientOptimisticUpdate> {
    return collectExactOneTyped(
      this.sendReqRespRequest(peerId, ReqRespMethod.LightClientOptimisticUpdate, [Version.V1], null),
      responseSszTypeByMethod[ReqRespMethod.LightClientOptimisticUpdate],
      () => this.reportInvalidResponse(peerId)
    );
  }

  async sendLightClientFinalityUpdate(peerId: PeerIdStr): Promise<LightClientFinalityUpdate> {
    return collectExactOneTyped(
      this.sendReqRespRequest(peerId, ReqRespMethod.LightClientFinalityUpdate, [Version.V1], null),
      responseSszTypeByMethod[ReqRespMethod.LightClientFinalityUpdate],
      () => this.reportInvalidResponse(peerId)
    );
  }

  async sendLightClientUpdatesByRange(
    peerId: PeerIdStr,
    request: altair.LightClientUpdatesByRange
  ): Promise<LightClientUpdate[]> {
    return collectMaxResponseTyped(
      this.sendReqRespRequest(peerId, ReqRespMethod.LightClientUpdatesByRange, [Version.V1], request),
      request.count,
      responseSszTypeByMethod[ReqRespMethod.LightClientUpdatesByRange],
      undefined,
      () => this.reportInvalidResponse(peerId)
    );
  }

  async sendDataColumnSidecarsByRange(
    peerId: PeerIdStr,
    request: fulu.DataColumnSidecarsByRangeRequest
  ): Promise<DataColumnSidecar[]> {
    return collectMaxResponseTyped(
      this.sendReqRespRequest(peerId, ReqRespMethod.DataColumnSidecarsByRange, [Version.V1], request),
      request.count * request.columns.length,
      responseSszTypeByMethod[ReqRespMethod.DataColumnSidecarsByRange],
      undefined,
      () => this.reportInvalidResponse(peerId)
    );
  }

  async sendDataColumnSidecarsByRoot(
    peerId: PeerIdStr,
    request: DataColumnSidecarsByRootRequest
  ): Promise<DataColumnSidecar[]> {
    return collectMaxResponseTyped(
      this.sendReqRespRequest(peerId, ReqRespMethod.DataColumnSidecarsByRoot, [Version.V1], request),
      request.reduce((total, {columns}) => total + columns.length, 0),
      responseSszTypeByMethod[ReqRespMethod.DataColumnSidecarsByRoot],
      this.chain.serializedCache,
      () => this.reportInvalidResponse(peerId)
    );
  }

  async sendExecutionPayloadEnvelopesByRange(
    peerId: PeerIdStr,
    request: gloas.ExecutionPayloadEnvelopesByRangeRequest
  ): Promise<SignedExecutionPayloadEnvelope[]> {
    return collectMaxResponseTyped(
      this.sendReqRespRequest(peerId, ReqRespMethod.ExecutionPayloadEnvelopesByRange, [Version.V1], request),
      request.count,
      responseSszTypeByMethod[ReqRespMethod.ExecutionPayloadEnvelopesByRange],
      undefined,
      () => this.reportInvalidResponse(peerId)
    );
  }

  async sendExecutionPayloadEnvelopesByRoot(
    peerId: PeerIdStr,
    request: ExecutionPayloadEnvelopesByRootRequest
  ): Promise<SignedExecutionPayloadEnvelope[]> {
    return collectMaxResponseTyped(
      this.sendReqRespRequest(peerId, ReqRespMethod.ExecutionPayloadEnvelopesByRoot, [Version.V1], request),
      request.length,
      responseSszTypeByMethod[ReqRespMethod.ExecutionPayloadEnvelopesByRoot],
      this.chain.serializedCache,
      () => this.reportInvalidResponse(peerId)
    );
  }

  private async reportInvalidResponse(peerId: PeerIdStr): Promise<void> {
    try {
      await this.core.reportPeer(peerId, PeerAction.LowToleranceError, "InvalidResponseSsz");
    } catch (error) {
      this.logger.debug("Failed to report invalid response", {peerId}, error as Error);
    }
  }

  private sendReqRespRequest<Req>(
    peerId: PeerIdStr,
    method: ReqRespMethod,
    versions: number[],
    request: Req
  ): AsyncIterable<ResponseIncoming> {
    const fork = this.config.getForkName(this.clock.currentSlot);
    const requestType = requestSszTypeByMethod(fork, this.config)[method];
    const requestData = requestType ? requestType.serialize(request as never) : new Uint8Array();

    // ReqResp outgoing request, emit from main thread to worker
    return this.core.sendReqRespRequest({peerId, method, versions, requestData});
  }

  // Debug

  connectToPeer(peer: string, multiaddr: string[]): Promise<void> {
    return this.core.connectToPeer(peer, multiaddr);
  }

  disconnectPeer(peer: string): Promise<void> {
    return this.core.disconnectPeer(peer);
  }

  addDirectPeer(peer: routes.lodestar.DirectPeer): Promise<string | null> {
    return this.core.addDirectPeer(peer);
  }

  removeDirectPeer(peerId: string): Promise<boolean> {
    return this.core.removeDirectPeer(peerId);
  }

  getDirectPeers(): Promise<string[]> {
    return this.core.getDirectPeers();
  }

  dumpPeer(peerIdStr: string): Promise<routes.lodestar.LodestarNodePeer | undefined> {
    return this.core.dumpPeer(peerIdStr);
  }

  dumpPeers(): Promise<routes.lodestar.LodestarNodePeer[]> {
    return this.core.dumpPeers();
  }

  dumpPeerScoreStats(): Promise<PeerScoreStats> {
    return this.core.dumpPeerScoreStats();
  }

  dumpGossipPeerScoreStats(): Promise<PeerScoreStatsDump> {
    return this.core.dumpGossipPeerScoreStats();
  }

  dumpDiscv5KadValues(): Promise<string[]> {
    return this.core.dumpDiscv5KadValues();
  }

  dumpMeshPeers(): Promise<Record<string, string[]>> {
    return this.core.dumpMeshPeers();
  }

  async dumpGossipQueue(gossipType: GossipType): Promise<PendingGossipsubMessage[]> {
    return this.networkProcessor.dumpGossipQueue(gossipType);
  }

  async writeNetworkThreadProfile(durationMs: number, dirpath: string): Promise<string> {
    return this.core.writeNetworkThreadProfile(durationMs, dirpath);
  }

  async writeDiscv5Profile(durationMs: number, dirpath: string): Promise<string> {
    return this.core.writeDiscv5Profile(durationMs, dirpath);
  }

  async writeNetworkHeapSnapshot(prefix: string, dirpath: string): Promise<string> {
    return this.core.writeNetworkHeapSnapshot(prefix, dirpath);
  }

  async writeDiscv5HeapSnapshot(prefix: string, dirpath: string): Promise<string> {
    return this.core.writeDiscv5HeapSnapshot(prefix, dirpath);
  }

  private onLightClientFinalityUpdate = async ({
    data: finalityUpdate,
  }: routes.events.EventData[routes.events.EventType.lightClientFinalityUpdate]): Promise<void> => {
    // TODO: Review is OK to remove if (this.hasAttachedSyncCommitteeMember())

    try {
      // messages SHOULD be broadcast after SYNC_MESSAGE_DUE_BPS of slot has transpired
      // https://github.com/ethereum/consensus-specs/blob/v1.6.1/specs/altair/light-client/p2p-interface.md#sync-committee
      await this.waitForSyncMessageCutoff(finalityUpdate.signatureSlot);
      if (this.closed) return;
      await this.publishLightClientFinalityUpdate(finalityUpdate);
      this.chain.lightClientServer?.onFinalityUpdateForwarded(finalityUpdate);
    } catch (e) {
      this.logger.debug("Error on BeaconGossipHandler.onLightclientFinalityUpdate", {}, e as Error);
    }
  };

  private onLightClientOptimisticUpdate = async ({
    data: optimisticUpdate,
  }: routes.events.EventData[routes.events.EventType.lightClientOptimisticUpdate]): Promise<void> => {
    // TODO: Review is OK to remove if (this.hasAttachedSyncCommitteeMember())

    try {
      // messages SHOULD be broadcast after SYNC_MESSAGE_DUE_BPS of slot has transpired
      // https://github.com/ethereum/consensus-specs/blob/v1.6.1/specs/altair/light-client/p2p-interface.md#sync-committee
      await this.waitForSyncMessageCutoff(optimisticUpdate.signatureSlot);
      if (this.closed) return;
      await this.publishLightClientOptimisticUpdate(optimisticUpdate);
      this.chain.lightClientServer?.onOptimisticUpdateForwarded(optimisticUpdate);
    } catch (e) {
      this.logger.debug("Error on BeaconGossipHandler.onLightclientOptimisticUpdate", {}, e as Error);
    }
  };

  private waitForSyncMessageCutoff = async (slot: number): Promise<void> => {
    const fork = this.config.getForkName(slot);
    const msToCutoffTime = this.config.getSyncMessageDueMs(fork) - this.chain.clock.msFromSlot(slot);
    await sleep(msToCutoffTime, this.controller.signal);
  };

  private onHead = async (): Promise<void> => {
    await this.onUpdateStatus();
  };

  private onPeerConnected = (data: NetworkEventData[NetworkEvent.peerConnected]): void => {
    const {peer, clientAgent, custodyColumns, status} = data;
    const earliestAvailableSlot = (status as fulu.Status).earliestAvailableSlot;
    this.logger.verbose("onPeerConnected", {
      peer,
      clientAgent,
      custodyColumns: prettyPrintIndices(custodyColumns),
      earliestAvailableSlot: earliestAvailableSlot ?? "pre-fulu",
    });
    this.connectedPeersSyncMeta.set(peer, {
      client: clientAgent,
      custodyColumns,
      earliestAvailableSlot, // can be undefined pre-fulu
    });
  };

  private onPeerDisconnected = (data: NetworkEventData[NetworkEvent.peerDisconnected]): void => {
    this.connectedPeersSyncMeta.delete(data.peer);
  };

  private onTargetGroupCountUpdated = async (count: number): Promise<void> => {
    try {
      await this.core.setTargetGroupCount(count);
    } catch (error) {
      this.logger.error("Error updating network custody group count", {count}, error as Error);
    }
  };

  private onPublishDataColumns = async (sidecars: DataColumnSidecar[]): Promise<void> => {
    await promiseAllMaybeAsync(sidecars.map((sidecar) => () => this.publishDataColumnSidecar(sidecar)));
  };

  private onPublishProposerSlashing = async (proposerSlashing: phase0.ProposerSlashing): Promise<void> => {
    try {
      await this.publishProposerSlashing(proposerSlashing);
    } catch (e) {
      this.logger.debug(
        "Error publishing proposer slashing",
        {proposerIndex: proposerSlashing.signedHeader1.message.proposerIndex},
        e as Error
      );
    }
  };

  private onUpdateStatus = async (): Promise<void> => {
    try {
      await this.core.updateStatus(this.chain.getStatus());
    } catch (error) {
      this.logger.error("Error updating network status", {}, error as Error);
    }
  };
}
