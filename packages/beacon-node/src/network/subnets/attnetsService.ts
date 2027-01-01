import {BeaconConfig, ForkBoundary} from "@lodestar/config";
import {ATTESTATION_SUBNET_COUNT, SLOTS_PER_EPOCH, isForkPostIzar} from "@lodestar/params";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {Epoch, Slot, SubnetID, ssz} from "@lodestar/types";
import {Logger, MapDef} from "@lodestar/utils";
import {TelemetryGuard} from "../../chain/pq/telemetry/guard.js";
import {HALF_SLOT_BPS} from "../../constants/index.js";
import {ClockEvent, IClock} from "../../util/clock.js";
import {NetworkCoreMetrics} from "../core/metrics.js";
import {INetworkEventBus, NetworkEvent} from "../events.js";
import {getActiveForkBoundaries} from "../forks.js";
import {GossipType} from "../gossip/index.js";
import {GOSSIP_D_LOW} from "../gossip/scoringParameters.js";
import {stringifyGossipTopic} from "../gossip/topic.js";
import {MetadataController} from "../metadata.js";
import {RequestedSubnet, SubnetMap} from "../peers/utils/index.js";
import {CommitteeSubscription, GossipSubscriber, IAttnetsService, NodeId, SubnetsServiceOpts} from "./interface.js";
import {computeSubscribedSubnet} from "./util.js";

const gossipType = GossipType.beacon_attestation;

export enum SubnetSource {
  committee = "committee",
  longLived = "long_lived",
  beforeProposal = "before_proposal",
}

// map of subnet to time to form stable mesh as seconds, null if not yet formed
type AggregatorDutyInfo = Map<SubnetID, number | null>;
type AttnetSubscriptionStream = {seq: number; subnets: Set<number>; snapshotEpoch: Epoch};

/**
 * This value means node is not able to form stable mesh.
 */
const NOT_ABLE_TO_FORM_STABLE_MESH_SEC = -1;

/**
 * Manage deleterministic long lived (DLL) subnets and short lived subnets.
 * - PeerManager uses attnetsService to know which peers are required for duties and long lived subscriptions
 * - Network call addCommitteeSubscriptions() from API calls
 * - Gossip handler checks shouldProcess to know if validator is aggregator
 */
export class AttnetsService implements IAttnetsService {
  /** Committee subnets - PeerManager must find peers for those */
  private committeeSubnets = new SubnetMap();
  /**
   * All currently subscribed short-lived subnets, for attestation aggregation and before local block proposals
   * This class will tell gossip to subscribe and un-subscribe
   * If a value exists for `SubscriptionId` it means that gossip subscription is active in network.gossip
   */
  private shortLivedSubscriptions = new SubnetMap();
  /** ${SUBNETS_PER_NODE} long lived subscriptions, may overlap with `shortLivedSubscriptions` */
  private longLivedSubscriptions = new Set<number>();
  /**
   * Map of an aggregator at a slot and AggregatorDutyInfo
   * Used to determine if we should process an attestation.
   */
  private aggregatorSlotSubnet = new MapDef<Slot, AggregatorDutyInfo>(() => new Map());
  /**
   * Block proposal slots of validators connected to this node.
   * Used to subscribe to all subnets `slotsToSubscribeBeforeProposalDuty` slots before, see onSlot
   */
  private localProposalSlots = new Set<Slot>();
  /**
   * The effective subscriptions per fork digest as the `cl-attestation` telemetry sees them, with
   * the sequence its records of a stream are numbered in and the last epoch a snapshot was sent.
   * The next sequence of a stream no longer tracked is kept, for the stream to continue in when it
   * resumes: one per fork digest of the process.
   */
  private readonly subscriptionTelemetry?: {
    guard: TelemetryGuard;
    streams: Map<string, AttnetSubscriptionStream>;
    resumeSeqs: Map<string, number>;
  };

  constructor(
    private readonly config: BeaconConfig,
    private readonly clock: IClock,
    private readonly gossip: GossipSubscriber,
    private readonly metadata: MetadataController,
    private readonly logger: Logger,
    private readonly metrics: NetworkCoreMetrics | null,
    private readonly nodeId: NodeId | null,
    private readonly opts: SubnetsServiceOpts,
    private readonly events?: INetworkEventBus
  ) {
    if (events && opts.clAttnetSubscriptions) {
      this.subscriptionTelemetry = {guard: new TelemetryGuard(logger), streams: new Map(), resumeSeqs: new Map()};
      this.snapshotAttnetSubscriptions(this.clock.currentEpoch);
    }
    // if subscribeAllSubnets, we act like we have >= ATTESTATION_SUBNET_COUNT validators connecting to this node
    // so that we have enough subnet topic peers, see https://github.com/ChainSafe/lodestar/issues/4921
    if (this.opts.subscribeAllSubnets) {
      for (let subnet = 0; subnet < ATTESTATION_SUBNET_COUNT; subnet++) {
        this.committeeSubnets.request({subnet, toSlot: Infinity});
      }
    }

    if (metrics) {
      metrics.attnetsService.longLivedSubscriptions.addCollect(() => this.onScrapeLodestarMetrics(metrics));
    }
    this.recomputeLongLivedSubnets();
    this.clock.on(ClockEvent.slot, this.onSlot);
    this.clock.on(ClockEvent.epoch, this.onEpoch);
  }

  close(): void {
    this.clock.off(ClockEvent.slot, this.onSlot);
    this.clock.off(ClockEvent.epoch, this.onEpoch);
  }

  /**
   * Get all active subnets for the hearbeat:
   *   - committeeSubnets so that submitted attestations can be spread to the network
   *  - longLivedSubscriptions because other peers based on this node's ENR for their submitted attestations
   */
  getActiveSubnets(): RequestedSubnet[] {
    const shortLivedSubnets = this.committeeSubnets.getActiveTtl(this.clock.currentSlot);

    const longLivedSubscriptionsToSlot =
      (Math.floor(this.clock.currentEpoch / this.config.EPOCHS_PER_SUBNET_SUBSCRIPTION) + 1) *
      this.config.EPOCHS_PER_SUBNET_SUBSCRIPTION *
      SLOTS_PER_EPOCH;
    const longLivedSubnets = Array.from(this.longLivedSubscriptions).map((subnet) => ({
      subnet,
      toSlot: longLivedSubscriptionsToSlot,
    }));

    // could be overlap, PeerDiscovery will handle it
    const subnets = [...shortLivedSubnets, ...longLivedSubnets];
    if (isForkPostIzar(this.config.getForkName(this.clock.currentSlot))) {
      return subnets.filter(({subnet}) => subnet < this.config.ATTESTATION_SUBNET_COUNT_IZAR);
    }
    return subnets;
  }

  /**
   * Called from the API when validator is a part of a committee.
   */
  addCommitteeSubscriptions(subscriptions: CommitteeSubscription[]): void {
    for (const {subnet, slot, isAggregator} of subscriptions) {
      // the peer-manager heartbeat will help find the subnet
      this.committeeSubnets.request({subnet, toSlot: slot + 1});
      if (isAggregator) {
        // need exact slot here
        this.aggregatorSlotSubnet.getOrDefault(slot).set(subnet, null);
      }
    }
  }

  /**
   * Called from the main thread with upcoming block proposal slots of connected validators.
   * Tracked here, the subscription happens in onSlot like aggregator duties, or right away for a proposal learned
   * after its subscription slot (node restart, newly connected validator)
   */
  addLocalProposalSlots(slots: Slot[]): void {
    const clockSlot = this.clock.currentSlot;
    for (const proposalSlot of slots) {
      this.localProposalSlots.add(proposalSlot);
      // not from the slot before the proposal, its votes are published before a mesh could form
      if (proposalSlot - this.opts.slotsToSubscribeBeforeProposalDuty <= clockSlot && clockSlot < proposalSlot - 1) {
        this.subscribeAllSubnetsUntilProposal(proposalSlot);
      }
    }
  }

  /**
   * Check if a subscription is still active before handling a gossip object
   */
  shouldProcess(subnet: SubnetID, slot: Slot): boolean {
    if (!this.aggregatorSlotSubnet.has(slot)) {
      return false;
    }
    return this.aggregatorSlotSubnet.getOrDefault(slot).has(subnet);
  }

  /**
   * TODO-dll: clarify how many epochs before the fork we should subscribe to the new fork
   * Call ONLY ONCE: Two epoch before the fork, re-subscribe all long lived and active short lived subscriptions to the new fork
   **/
  subscribeSubnetsNextBoundary(boundary: ForkBoundary): void {
    if (isForkPostIzar(boundary.fork)) {
      return;
    }
    const shortLivedSubnets = this.shortLivedSubscriptions.getActive(this.clock.currentSlot);
    this.logger.info("Subscribing to attnets for next fork boundary", {
      ...boundary,
      longLivedSubnets: Array.from(this.longLivedSubscriptions).join(","),
      shortLivedSubnets: shortLivedSubnets.join(","),
    });
    for (const subnet of new Set([...this.longLivedSubscriptions, ...shortLivedSubnets])) {
      this.gossip.subscribeTopic({type: gossipType, subnet, boundary});
      this.recordAttnetSubscription(boundary, "subscribe", subnet);
    }
  }

  /**
   * TODO-dll: clarify how many epochs after the fork we should unsubscribe to the new fork
   * Call  ONLY ONCE: Two epochs after the fork, un-subscribe all subnets from the old fork
   **/
  unsubscribeSubnetsPrevBoundary(boundary: ForkBoundary): void {
    if (isForkPostIzar(boundary.fork)) {
      return;
    }
    this.logger.info("Unsubscribing from long lived attnets of previous fork boundary", boundary);
    for (let subnet = 0; subnet < ATTESTATION_SUBNET_COUNT; subnet++) {
      if (!this.opts.subscribeAllSubnets) {
        this.gossip.unsubscribeTopic({type: gossipType, subnet, boundary});
        this.recordAttnetSubscription(boundary, "unsubscribe", subnet);
      }
    }
  }

  /**
   * Run per slot.
   * - Subscribe to gossip subnets 2 slots in advance of aggregator duties
   * - Subscribe to all subnets `slotsToSubscribeBeforeProposalDuty` slots in advance of local block proposals
   * - Unsubscribe from expired subnets
   * - Track time to stable mesh if not yet formed
   */
  private onSlot = (clockSlot: Slot): void => {
    try {
      const fork = this.config.getForkName(clockSlot);
      setTimeout(
        () => {
          this.onHalfSlot(clockSlot);
        },
        this.config.getSlotComponentDurationMs(fork, HALF_SLOT_BPS)
      );

      for (const [dutiedSlot, dutiedInfo] of this.aggregatorSlotSubnet.entries()) {
        if (dutiedSlot === clockSlot + this.opts.slotsToSubscribeBeforeAggregatorDuty) {
          // Trigger gossip subscription first, in batch
          if (dutiedInfo.size > 0) {
            this.subscribeToSubnets(Array.from(dutiedInfo.keys()), SubnetSource.committee);
          }
          // Then, register the subscriptions
          for (const subnet of dutiedInfo.keys()) {
            this.shortLivedSubscriptions.request({subnet, toSlot: dutiedSlot});
          }
        }
        this.trackTimeToStableMesh(clockSlot, dutiedSlot, dutiedInfo);
      }

      // Must run before unsubscribeExpiredCommitteeSubnets so that a subnet whose subscription expires in this slot
      // gets its ttl extended instead of being unsubscribed and subscribed again
      this.subscribeAllSubnetsBeforeProposal(clockSlot);

      this.unsubscribeExpiredCommitteeSubnets(clockSlot);
      this.pruneExpiredAggregator(clockSlot);
      this.pruneExpiredLocalProposals(clockSlot);
    } catch (e) {
      this.logger.error("Error on AttnetsService.onSlot", {slot: clockSlot}, e as Error);
    }
  };

  private onHalfSlot = (clockSlot: Slot): void => {
    try {
      for (const [dutiedSlot, dutiedInfo] of this.aggregatorSlotSubnet.entries()) {
        this.trackTimeToStableMesh(clockSlot, dutiedSlot, dutiedInfo);
      }

      this.unsubscribeAllSubnetsBeforeProposal(clockSlot);
    } catch (e) {
      this.logger.error("Error on AttnetsService.onHalfSlot", {slot: clockSlot}, e as Error);
    }
  };

  /**
   * Subscribe to all subnets `slotsToSubscribeBeforeProposalDuty` slots before a block proposal of a connected
   * validator, so that single attestations of those slots can be packed into the block. The subscription expires in
   * the slot before the proposal, see unsubscribeAllSubnetsBeforeProposal
   */
  private subscribeAllSubnetsBeforeProposal(clockSlot: Slot): void {
    for (const proposalSlot of this.localProposalSlots) {
      if (proposalSlot === clockSlot + this.opts.slotsToSubscribeBeforeProposalDuty) {
        this.subscribeAllSubnetsUntilProposal(proposalSlot);
      }
    }
  }

  private subscribeAllSubnetsUntilProposal(proposalSlot: Slot): void {
    if (this.opts.slotsToSubscribeBeforeProposalDuty === 0 || this.opts.subscribeAllSubnets) {
      return;
    }

    const subnets = Array.from({length: ATTESTATION_SUBNET_COUNT}, (_, subnet) => subnet);
    // Same as aggregator duties: trigger gossip subscription first, then register the subscriptions.
    // Do not add to committeeSubnets: it drives peer discovery, we only use the peers we already have
    this.subscribeToSubnets(subnets, SubnetSource.beforeProposal);
    for (const subnet of subnets) {
      this.shortLivedSubscriptions.request({subnet, toSlot: proposalSlot - 1});
    }
  }

  /**
   * Unsubscribe from subnets of subscribeAllSubnetsBeforeProposal at half of the slot before the proposal instead of
   * the proposal slot start, so the proposal slot does not carry their traffic. Single attestations are published at
   * 1/3 of the slot so they have arrived by then.
   * Short-lived subscriptions are either aggregator duties or these, an aggregator duty ends in its dutied slot and is
   * kept here (aggregates are due later), it expires at the next slot start in onSlot as before. So only subnets of
   * subscribeAllSubnetsBeforeProposal are unsubscribed here.
   */
  private unsubscribeAllSubnetsBeforeProposal(clockSlot: Slot): void {
    const aggregatorSubnets = this.aggregatorSlotSubnet.get(clockSlot);
    const expiring = this.shortLivedSubscriptions.getExpired(
      clockSlot + 1,
      (subnet) => aggregatorSubnets?.has(subnet) === true
    );
    if (expiring.length > 0) {
      this.unsubscribeSubnets(expiring, clockSlot + 1, SubnetSource.beforeProposal);
    }
  }

  /**
   * Track time to form stable mesh if not yet formed
   */
  private trackTimeToStableMesh(clockSlot: Slot, dutiedSlot: Slot, dutiedInfo: AggregatorDutyInfo): void {
    if (dutiedSlot < clockSlot) {
      // aggregator duty is expired, set timeToStableMesh to some big value so we know this value is not good
      for (const [subnet, timeToFormMesh] of dutiedInfo.entries()) {
        if (timeToFormMesh === null) {
          dutiedInfo.set(subnet, NOT_ABLE_TO_FORM_STABLE_MESH_SEC);
          this.metrics?.attnetsService.subscriptionsCommitteeTimeToStableMesh.observe(
            {subnet},
            NOT_ABLE_TO_FORM_STABLE_MESH_SEC
          );
        }
      }
    } else if (dutiedSlot <= clockSlot + this.opts.slotsToSubscribeBeforeAggregatorDuty) {
      // aggregator duty is not expired, track time to stable mesh if this is the 1st time we see mesh peers>=Dlo (6)
      for (const [subnet, timeToFormMesh] of dutiedInfo.entries()) {
        if (timeToFormMesh === null) {
          const topicStr = stringifyGossipTopic(this.config, {
            type: gossipType,
            boundary: this.config.getForkBoundaryAtEpoch(computeEpochAtSlot(dutiedSlot)),
            subnet,
          });
          const numMeshPeers = this.gossip.mesh.get(topicStr)?.size ?? 0;
          if (numMeshPeers >= GOSSIP_D_LOW) {
            const timeToStableMeshSec = this.clock.secFromSlot(
              dutiedSlot - this.opts.slotsToSubscribeBeforeAggregatorDuty
            );
            // set to dutiedInfo so we'll not set to metrics again
            dutiedInfo.set(subnet, timeToStableMeshSec);
            this.metrics?.attnetsService.subscriptionsCommitteeTimeToStableMesh.observe({subnet}, timeToStableMeshSec);
          }
        }
      }
    }
  }

  /**
   * Run per epoch, clean-up operations that are not urgent
   * Subscribe to new random subnets every EPOCHS_PER_SUBNET_SUBSCRIPTION epochs
   */
  private onEpoch = (epoch: Epoch): void => {
    try {
      if (epoch % this.config.EPOCHS_PER_SUBNET_SUBSCRIPTION === 0 || epoch === this.config.IZAR_FORK_EPOCH) {
        this.recomputeLongLivedSubnets();
      }
      this.snapshotAttnetSubscriptions(epoch);
    } catch (e) {
      this.logger.error("Error on AttnetsService.onEpoch", {epoch}, e as Error);
    }
  };

  recordAttnetSubscription(boundary: ForkBoundary, operation: "subscribe" | "unsubscribe", subnet: number): void {
    if (!this.subscriptionTelemetry) return;
    const {guard, streams} = this.subscriptionTelemetry;
    guard.run("attnets.recordSubscription", () => {
      const forkDigest = `0x${this.config.forkBoundary2ForkDigestHex(boundary)}`;
      if (operation === "unsubscribe" && !streams.has(forkDigest)) return;
      const stream = this.getAttnetSubscriptionStream(streams, forkDigest);
      const changed = operation === "subscribe" ? !stream.subnets.has(subnet) : stream.subnets.has(subnet);
      if (!changed) return;
      if (operation === "subscribe") {
        stream.subnets.add(subnet);
      } else {
        stream.subnets.delete(subnet);
      }
      this.emitAttnetSubscription(forkDigest, stream, operation, [subnet]);
    });
  }

  private getAttnetSubscriptionStream(
    streams: Map<string, AttnetSubscriptionStream>,
    forkDigest: string,
    epoch = this.clock.currentEpoch
  ): AttnetSubscriptionStream {
    let stream = streams.get(forkDigest);
    if (stream === undefined) {
      stream = {
        seq: this.subscriptionTelemetry?.resumeSeqs.get(forkDigest) ?? 0,
        subnets: this.transportAttnetSubnets(forkDigest),
        snapshotEpoch: epoch,
      };
      streams.set(forkDigest, stream);
      this.emitAttnetSubscription(
        forkDigest,
        stream,
        "snapshot",
        Array.from(stream.subnets).sort((a, b) => a - b)
      );
    }
    return stream;
  }

  /** The beacon_attestation subnets of `forkDigest` the transport itself says it subscribes */
  private transportAttnetSubnets(forkDigest: string): Set<number> {
    const prefix = `/eth2/${forkDigest.slice(2)}/beacon_attestation_`;
    const subnets = new Set<number>();
    for (const topic of this.gossip.getTopics()) {
      if (!topic.startsWith(prefix)) continue;
      const subnet = parseInt(topic.slice(prefix.length), 10);
      if (Number.isInteger(subnet) && subnet >= 0 && subnet < ATTESTATION_SUBNET_COUNT) subnets.add(subnet);
    }
    return subnets;
  }

  private snapshotAttnetSubscriptions(epoch: Epoch): void {
    if (!this.subscriptionTelemetry) return;
    const {guard, streams, resumeSeqs} = this.subscriptionTelemetry;
    guard.run("attnets.snapshotSubscriptions", () => {
      const activeDigests = new Set(
        getActiveForkBoundaries(this.config, epoch).map(
          (boundary) => `0x${this.config.forkBoundary2ForkDigestHex(boundary)}`
        )
      );
      for (const forkDigest of activeDigests) this.getAttnetSubscriptionStream(streams, forkDigest, epoch);
      for (const [forkDigest, stream] of streams) {
        if (stream.snapshotEpoch === epoch) continue;
        const transportSubnets = this.transportAttnetSubnets(forkDigest);
        if (!activeDigests.has(forkDigest) && stream.subnets.size === 0 && transportSubnets.size === 0) {
          resumeSeqs.set(forkDigest, stream.seq);
          streams.delete(forkDigest);
          continue;
        }
        stream.snapshotEpoch = epoch;
        const drifted =
          transportSubnets.size !== stream.subnets.size ||
          Array.from(transportSubnets).some((subnet) => !stream.subnets.has(subnet));
        if (drifted) stream.seq++;
        stream.subnets = transportSubnets;
        this.emitAttnetSubscription(
          forkDigest,
          stream,
          "snapshot",
          Array.from(stream.subnets).sort((a, b) => a - b)
        );
      }
    });
  }

  private emitAttnetSubscription(
    forkDigest: string,
    stream: {seq: number},
    operation: "snapshot" | "subscribe" | "unsubscribe",
    subnets: number[]
  ): void {
    this.events?.emit(NetworkEvent.clAttnetSubscription, {
      forkDigest,
      subscriptionSeq: stream.seq++,
      operation,
      subnets,
      wallNs: String(BigInt(Date.now()) * 1_000_000n),
      hrtimeNs: String(process.hrtime.bigint()),
    });
  }

  private recomputeLongLivedSubnets(): void {
    if (this.nodeId === null) {
      this.logger.verbose("Cannot recompute long-lived subscriptions, no nodeId");
      return;
    }

    const oldSubnets = this.longLivedSubscriptions;
    const newSubnets = computeSubscribedSubnet(this.config, this.nodeId, this.clock.currentEpoch);
    this.logger.verbose("Recomputing long-lived subscriptions", {
      epoch: this.clock.currentEpoch,
      oldSubnets: Array.from(oldSubnets).join(","),
      newSubnets: newSubnets.join(","),
    });

    const toRemoveSubnets = [];
    for (const subnet of oldSubnets) {
      if (!newSubnets.includes(subnet)) {
        toRemoveSubnets.push(subnet);
      }
    }

    // First, tell gossip to subscribe to the subnets if not connected already
    this.subscribeToSubnets(newSubnets, SubnetSource.longLived);

    // then update longLivedSubscriptions
    for (const subnet of toRemoveSubnets) {
      this.longLivedSubscriptions.delete(subnet);
    }

    for (const subnet of newSubnets) {
      //  this.longLivedSubscriptions is a set so it'll handle duplicates
      this.longLivedSubscriptions.add(subnet);
    }

    // Only tell gossip to unsubsribe last, longLivedSubscriptions has the latest state
    this.unsubscribeSubnets(toRemoveSubnets, this.clock.currentSlot, SubnetSource.longLived);
    this.updateMetadata();
  }

  /**
   * Unsubscribe from short-lived subnets whose subscription expired.
   * If a long-lived subnet is present, we do not unsubscribe from it.
   */
  private unsubscribeExpiredCommitteeSubnets(slot: Slot): void {
    const expired = this.shortLivedSubscriptions.getExpired(slot);
    if (expired.length > 0) {
      this.unsubscribeSubnets(expired, slot, SubnetSource.committee);
    }
  }

  /**
   * No need to track aggregator for past slots.
   * @param currentSlot
   */
  private pruneExpiredAggregator(currentSlot: Slot): void {
    for (const dutiedSlot of this.aggregatorSlotSubnet.keys()) {
      if (currentSlot > dutiedSlot) {
        this.aggregatorSlotSubnet.delete(dutiedSlot);
      }
    }
  }

  private pruneExpiredLocalProposals(currentSlot: Slot): void {
    for (const proposalSlot of this.localProposalSlots) {
      if (currentSlot > proposalSlot) {
        this.localProposalSlots.delete(proposalSlot);
      }
    }
  }

  /** Update ENR */
  private updateMetadata(): void {
    const subnets = ssz.phase0.AttestationSubnets.defaultValue();
    for (const subnet of this.longLivedSubscriptions) {
      subnets.set(subnet, true);
    }

    // Only update metadata if necessary, setting `metadata.[key]` triggers a write to disk
    if (!ssz.phase0.AttestationSubnets.equals(subnets, this.metadata.attnets)) {
      this.metadata.attnets = subnets;
    }
  }

  /**
   * Trigger a gossip subcription only if not already subscribed
   * shortLivedSubscriptions or longLivedSubscriptions should be updated right AFTER this called
   **/
  private subscribeToSubnets(subnets: number[], src: SubnetSource): void {
    const boundaries = this.getSubnetForkBoundaries();

    for (const subnet of subnets) {
      if (!this.shortLivedSubscriptions.has(subnet) && !this.longLivedSubscriptions.has(subnet)) {
        for (const boundary of boundaries) {
          this.gossip.subscribeTopic({type: gossipType, subnet, boundary});
          this.recordAttnetSubscription(boundary, "subscribe", subnet);
        }
        this.metrics?.attnetsService.subscribeSubnets.inc({subnet, src});
      }
    }
  }

  /**
   * Trigger a gossip un-subscription only if no-one is still subscribed
   * If unsubscribe long lived subnets, longLivedSubscriptions should be updated right BEFORE this called
   **/
  private unsubscribeSubnets(subnets: number[], slot: Slot, src: SubnetSource): void {
    // No need to unsubscribeTopic(). Return early to prevent repetitive extra work
    if (this.opts.subscribeAllSubnets) return;

    const boundaries = this.getSubnetForkBoundaries();

    for (const subnet of subnets) {
      if (!this.shortLivedSubscriptions.isActiveAtSlot(subnet, slot) && !this.longLivedSubscriptions.has(subnet)) {
        for (const boundary of boundaries) {
          this.gossip.unsubscribeTopic({type: gossipType, subnet, boundary});
          this.recordAttnetSubscription(boundary, "unsubscribe", subnet);
        }
        this.metrics?.attnetsService.unsubscribeSubnets.inc({subnet, src});
      }
    }
  }

  /** Every node subscribes to the attestation subnets from Izar, as core topics */
  private getSubnetForkBoundaries(): ForkBoundary[] {
    return getActiveForkBoundaries(this.config, this.clock.currentEpoch).filter(
      (boundary) => !isForkPostIzar(boundary.fork)
    );
  }

  private onScrapeLodestarMetrics(metrics: NetworkCoreMetrics): void {
    metrics.attnetsService.committeeSubnets.set(this.committeeSubnets.size);
    metrics.attnetsService.subscriptionsCommittee.set(this.shortLivedSubscriptions.size);
    // track short lived subnet status, >= 6 (Dlo) means healthy, otherwise unhealthy
    const currentSlot = this.clock.currentSlot;
    for (const {subnet} of this.shortLivedSubscriptions.getActiveTtl(currentSlot)) {
      const topicStr = stringifyGossipTopic(this.config, {
        type: gossipType,
        boundary: this.config.getForkBoundaryAtEpoch(this.clock.currentEpoch),
        subnet,
      });
      const numMeshPeers = this.gossip.mesh.get(topicStr)?.size ?? 0;
      metrics.attnetsService.subscriptionsCommitteeMeshPeers.observe({subnet}, numMeshPeers);
    }
    metrics.attnetsService.longLivedSubscriptions.set(this.longLivedSubscriptions.size);
    let aggregatorCount = 0;
    for (const subnets of this.aggregatorSlotSubnet.values()) {
      aggregatorCount += subnets.size;
    }
    metrics.attnetsService.aggregatorSlotSubnetCount.set(aggregatorCount);
  }
}
