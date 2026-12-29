import type {Identify} from "@libp2p/identify";
import type {
  ComponentLogger,
  ConnectionGater,
  ConnectionProtector,
  ContentRouting,
  Libp2pEvents,
  Metrics,
  NodeInfo,
  PeerId,
  PeerRouting,
  PeerStore,
  PrivateKey,
  TypedEventTarget,
  Upgrader,
} from "@libp2p/interface";
import type {AddressManager, ConnectionManager, Registrar, TransportManager} from "@libp2p/interface-internal";
import type {Datastore} from "interface-datastore";
import type {Libp2p as ILibp2p} from "libp2p";
import {ForkAll, ForkName} from "@lodestar/params";
import {
  AttesterSlashing,
  DataColumnSidecar,
  LightClientFinalityUpdate,
  LightClientOptimisticUpdate,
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
  phase0,
} from "@lodestar/types";
import {BlockInputSource} from "../chain/blocks/blockInput/types.js";
import {PqPublishObserver} from "../chain/pq/telemetry/types.js";
import {GoodByeReasonCode} from "../constants/index.js";
import {CustodyConfig} from "../util/dataColumns.js";
import {PeerIdStr} from "../util/peerId.js";
import {
  BeaconBlocksByRootRequest,
  DataColumnSidecarsByRootRequest,
  ExecutionPayloadEnvelopesByRootRequest,
} from "../util/types.js";
import {INetworkCorePublic} from "./core/types.js";
import {INetworkEventBus} from "./events.js";
import {GossipType, GossipTypeMap} from "./gossip/interface.js";
import {PeerAction} from "./peers/index.js";
import {PeerSyncMeta} from "./peers/peersData.js";
import {PendingGossipsubMessage} from "./processor/types.js";

/**
 * The architecture of the network looks like so:
 * - core:
 *   - INetworkCore - This interface encapsulates all functionality from BaseNetwork, its meant to act as an wrapper that makes multiple implementations more simple
 *   - NetworkCore - This _implementation_ contains all libp2p and dependent modules
 *   - WorkerNetworkCore - This _implementation_ wraps a NetworkCore in a Worker thread
 * - INetwork - This interface extends INetworkCore and crucially allows for a connection to the BeaconChain module.
 */

export interface INetwork extends INetworkCorePublic {
  readonly peerId: PeerId;
  readonly custodyConfig: CustodyConfig;
  readonly closed: boolean;
  events: INetworkEventBus;

  getConnectedPeers(): PeerIdStr[];
  getConnectedPeerSyncMeta(peerId: PeerIdStr): PeerSyncMeta;
  getConnectedPeerCount(): number;
  isSubscribedToGossipCoreTopics(): boolean;
  reportPeer(peer: PeerIdStr, action: PeerAction, actionName: string): void;
  shouldAggregate(subnet: SubnetID, slot: Slot): boolean;
  reStatusPeers(peers: PeerIdStr[]): Promise<void>;
  goodbyeAndDisconnect(peer: PeerIdStr, reason: GoodByeReasonCode): Promise<void>;
  searchUnknownBlock(slotRoot: SlotRootHex, source: BlockInputSource, peer?: PeerIdStr): void;
  searchUnknownEnvelope(slotRoot: SlotRootHex, source: BlockInputSource, peer?: PeerIdStr): void;
  // ReqResp
  sendBeaconBlocksByRange(
    peerId: PeerIdStr,
    request: phase0.BeaconBlocksByRangeRequest
  ): Promise<SignedBeaconBlock<ForkAll>[]>;
  sendBeaconBlocksByRoot(peerId: PeerIdStr, request: BeaconBlocksByRootRequest): Promise<SignedBeaconBlock<ForkAll>[]>;
  sendBeaconBlocksByHead(
    peerId: PeerIdStr,
    request: fulu.BeaconBlocksByHeadRequest
  ): Promise<SignedBeaconBlock<ForkAll>[]>;
  sendDataColumnSidecarsByRange(
    peerId: PeerIdStr,
    request: fulu.DataColumnSidecarsByRangeRequest
  ): Promise<DataColumnSidecar[]>;
  sendDataColumnSidecarsByRoot(
    peerId: PeerIdStr,
    request: DataColumnSidecarsByRootRequest
  ): Promise<DataColumnSidecar[]>;
  sendExecutionPayloadEnvelopesByRange(
    peerId: PeerIdStr,
    request: gloas.ExecutionPayloadEnvelopesByRangeRequest
  ): Promise<gloas.SignedExecutionPayloadEnvelope[]>;
  sendExecutionPayloadEnvelopesByRoot(
    peerId: PeerIdStr,
    request: ExecutionPayloadEnvelopesByRootRequest
  ): Promise<gloas.SignedExecutionPayloadEnvelope[]>;

  // Gossip
  publishBeaconBlock(signedBlock: SignedBeaconBlock<ForkAll>): Promise<number>;
  /** ADVERSARIAL (devnet test only): split peers into disjoint sets, gossiping one of the blocks to each (no import) */
  publishBeaconBlockPartition(
    majorityBlock: SignedBeaconBlock<ForkAll>,
    minorityBlocks: SignedBeaconBlock<ForkAll>[],
    minorityBps: number
  ): Promise<{majorityPeers: number; minorityPeers: number[]}>;
  /**
   * ADVERSARIAL (devnet test only): gossip an own block or envelope to `firstPeersBps` of the peers at once, to all
   * others after `delayMs`
   */
  publishToFirstPeers<K extends GossipType.beacon_block | GossipType.execution_payload>(
    type: K,
    object: GossipTypeMap[K],
    slot: Slot,
    firstPeersBps: number,
    delayMs: number
  ): Promise<{firstPeers: number; otherPeers: number}>;
  publishBeaconAggregateAndProof(aggregateAndProof: SignedAggregateAndProof): Promise<number>;
  publishBeaconAttestation(
    attestation: SingleAttestation,
    subnet: SubnetID,
    observer?: PqPublishObserver
  ): Promise<number>;
  publishDataColumnSidecar(
    dataColumnSideCar: DataColumnSidecar
  ): Promise<{sentPeers: number; alreadyPublished: boolean}>;
  publishVoluntaryExit(voluntaryExit: phase0.SignedVoluntaryExit): Promise<number>;
  publishBlsToExecutionChange(blsToExecutionChange: capella.SignedBLSToExecutionChange): Promise<number>;
  publishProposerSlashing(proposerSlashing: phase0.ProposerSlashing): Promise<number>;
  publishAttesterSlashing(attesterSlashing: AttesterSlashing<ForkAll>): Promise<number>;
  publishSyncCommitteeSignature(signature: altair.SyncCommitteeMessage, subnet: SubnetID): Promise<number>;
  publishContributionAndProof(contributionAndProof: altair.SignedContributionAndProof): Promise<number>;
  publishLightClientFinalityUpdate(update: LightClientFinalityUpdate): Promise<number>;
  publishLightClientOptimisticUpdate(update: LightClientOptimisticUpdate): Promise<number>;
  publishSignedExecutionPayloadEnvelope(signedEnvelope: SignedExecutionPayloadEnvelope): Promise<number>;
  /**
   * ADVERSARIAL (devnet test only): gossip an envelope on the topic of the next fork, encoded with the types of that
   * fork. Returns null if there is no next fork or its topics are not open yet.
   */
  publishSignedExecutionPayloadEnvelopeOnNextForkTopic(
    signedEnvelope: SignedExecutionPayloadEnvelope
  ): Promise<{fork: ForkName; sentPeers: number} | null>;
  /** ADVERSARIAL (devnet test only): gossip envelopes to the given peers only, never cached or advertised */
  publishSignedExecutionPayloadEnvelopesToPeers(
    signedEnvelopes: SignedExecutionPayloadEnvelope[],
    peerIds: string[]
  ): Promise<number>;
  publishSignedExecutionPayloadBid(signedBid: gloas.SignedExecutionPayloadBid): Promise<number>;
  publishPayloadAttestationMessage(payloadAttestationMessage: gloas.PayloadAttestationMessage): Promise<number>;
  publishProposerPreferences(signedProposerPreferences: gloas.SignedProposerPreferences): Promise<number>;

  // Debug
  dumpGossipQueue(gossipType: GossipType): Promise<PendingGossipsubMessage[]>;
  writeNetworkThreadProfile(durationMs: number, dirpath: string): Promise<string>;
  writeDiscv5Profile(durationMs: number, dirpath: string): Promise<string>;
  writeNetworkHeapSnapshot(prefix: string, dirpath: string): Promise<string>;
  writeDiscv5HeapSnapshot(prefix: string, dirpath: string): Promise<string>;
}

export type LodestarComponents = {
  peerId: PeerId;
  privateKey: PrivateKey;
  nodeInfo: NodeInfo;
  logger: ComponentLogger;
  events: TypedEventTarget<Libp2pEvents>;
  addressManager: AddressManager;
  peerStore: PeerStore;
  upgrader: Upgrader;
  registrar: Registrar;
  connectionManager: ConnectionManager;
  transportManager: TransportManager;
  connectionGater: ConnectionGater;
  contentRouting: ContentRouting;
  peerRouting: PeerRouting;
  datastore: Datastore;
  connectionProtector?: ConnectionProtector;
  metrics?: Metrics;
};

export type Libp2p = ILibp2p<{components: LodestarComponents; identify: Identify}>;
