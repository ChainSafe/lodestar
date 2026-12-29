import type {PeerScoreStatsDump} from "@libp2p/gossipsub/score";
import type {PublishOpts} from "@libp2p/gossipsub/types";
import {routes} from "@lodestar/api";
import {SpecJson} from "@lodestar/config";
import {LoggerNodeOpts} from "@lodestar/logger/node";
import {ResponseIncoming} from "@lodestar/reqresp";
import {Slot, Status} from "@lodestar/types";
import type {ObservedGossipPublish} from "../../chain/pq/telemetry/types.js";
import {GoodByeReasonCode} from "../../constants/index.js";
import {PeerIdStr} from "../../util/peerId.js";
import {NetworkOptions} from "../options.js";
import {PeerAction, PeerScoreStats} from "../peers/index.js";
import {OutgoingRequestArgs} from "../reqresp/types.js";
import {CommitteeSubscription} from "../subnets/interface.js";

export type MultiaddrStr = string;

// Interface shared by main Network class, and all backends
export interface INetworkCorePublic {
  // Peer manager control
  prepareBeaconCommitteeSubnets(subscriptions: CommitteeSubscription[]): Promise<void>;
  prepareSyncCommitteeSubnets(subscriptions: CommitteeSubscription[]): Promise<void>;
  // reportPeer - Different interface depending on the backend

  // REST API getters
  getNetworkIdentity(): Promise<routes.node.NetworkIdentity>;

  // Gossip control
  subscribeGossipCoreTopics(): Promise<void>;
  unsubscribeGossipCoreTopics(): Promise<void>;

  // Debug
  connectToPeer(peer: PeerIdStr, multiaddr: MultiaddrStr[]): Promise<void>;
  disconnectPeer(peer: PeerIdStr): Promise<void>;

  // Direct peers management
  addDirectPeer(peer: routes.lodestar.DirectPeer): Promise<string | null>;
  removeDirectPeer(peerId: PeerIdStr): Promise<boolean>;
  getDirectPeers(): Promise<string[]>;

  dumpPeers(): Promise<routes.lodestar.LodestarNodePeer[]>;
  dumpPeer(peerIdStr: PeerIdStr): Promise<routes.lodestar.LodestarNodePeer | undefined>;
  dumpPeerScoreStats(): Promise<PeerScoreStats>;
  dumpGossipPeerScoreStats(): Promise<PeerScoreStatsDump>;
  dumpDiscv5KadValues(): Promise<string[]>;
  dumpMeshPeers(): Promise<Record<string, string[]>>;
}

/**
 * Contains core network functionality (libp2p and dependent modules)
 *
 * All properties/methods should be async to allow for a worker implementation
 */
export interface INetworkCore extends INetworkCorePublic {
  // Sync method
  reportPeer(peer: PeerIdStr, action: PeerAction, actionName: string): void;
  reStatusPeers(peers: PeerIdStr[]): Promise<void>;
  goodbyeAndDisconnect(peer: PeerIdStr, reason: GoodByeReasonCode): Promise<void>;

  // TODO: Duplicated methods with INetwork interface
  getConnectedPeers(): Promise<PeerIdStr[]>;
  getConnectedPeerCount(): Promise<number>;

  /** Chain must push status updates to the network core */
  updateStatus(status: Status): Promise<void>;
  /** Block proposal slots of connected validators, used to subscribe to all attestation subnets before them */
  addLocalProposalSlots(slots: Slot[]): Promise<void>;

  setTargetGroupCount(count: number): Promise<void>;
  /** Opens stream to handle ReqResp outgoing request */
  sendReqRespRequest(data: OutgoingRequestArgs): AsyncIterable<ResponseIncoming>;
  /** Publish gossip message to peers */
  publishGossip(topic: string, data: Uint8Array, opts?: PublishOpts): Promise<number>;
  /** As `publishGossip`, with what the network thread observed of the publish for the telemetry */
  publishGossipObserved(topic: string, data: Uint8Array, opts?: PublishOpts): Promise<ObservedGossipPublish>;
  /** ADVERSARIAL (devnet test only): split the topic's flood peers, sending majority/minority data to disjoint sets */
  publishGossipPartition(
    topic: string,
    majorityData: Uint8Array,
    minorityData: Uint8Array[],
    minorityBps: number
  ): Promise<{majorityPeers: number; minorityPeers: number[]}>;
  /** ADVERSARIAL (devnet test only): send the message to a share of the topic's flood peers at once, to all others later */
  publishGossipToFirstPeers(
    topic: string,
    data: Uint8Array,
    firstPeersBps: number,
    delayMs: number
  ): Promise<{firstPeers: number; otherPeers: number}>;
  /** ADVERSARIAL (devnet test only): send messages to the given peers only, never cached or advertised */
  publishGossipToPeers(topic: string, dataList: Uint8Array[], peerIds: string[]): Promise<number>;

  close(): Promise<void>;
  scrapeMetrics(): Promise<string>;
  writeNetworkThreadProfile(durationMs: number, dirpath: string): Promise<string>;
  writeDiscv5Profile(durationMs: number, dirpath: string): Promise<string>;
  writeNetworkHeapSnapshot(prefix: string, dirpath: string): Promise<string>;
  writeDiscv5HeapSnapshot(prefix: string, dirpath: string): Promise<string>;
}

/**
 * libp2p worker contructor (start-up) data
 */
export type NetworkWorkerData = {
  // TODO: Review if NetworkOptions is safe for passing
  opts: NetworkOptions;
  chainConfigJson: SpecJson;
  genesisValidatorsRoot: Uint8Array;
  genesisTime: number;
  activeValidatorCount: number;
  initialStatus: Status;
  initialCustodyGroupCount: number;
  privateKeyProto: Uint8Array;
  localMultiaddrs: string[];
  metricsEnabled: boolean;
  peerStoreDir?: string;
  metadataFile?: string;
  loggerOpts: LoggerNodeOpts;
};

/**
 * API exposed by the libp2p worker
 */
export type NetworkWorkerApi = INetworkCorePublic & {
  // To satisfy the constraint of `ModuleThread` type
  // biome-ignore lint/suspicious/noExplicitAny: Explicitly needed the `any` type here
  [string: string]: (...args: any[]) => Promise<any> | any;
  // Async method through worker boundary
  reportPeer(peer: PeerIdStr, action: PeerAction, actionName: string): Promise<void>;
  reStatusPeers(peers: PeerIdStr[]): Promise<void>;

  // TODO: Duplicated methods with INetwork interface
  getConnectedPeers(): Promise<PeerIdStr[]>;
  getConnectedPeerCount(): Promise<number>;
  updateStatus(status: Status): Promise<void>;
  addLocalProposalSlots(slots: Slot[]): Promise<void>;

  setTargetGroupCount(count: number): Promise<void>;

  // sendReqRespRequest - implemented via events
  publishGossip(topic: string, data: Uint8Array, opts?: PublishOpts): Promise<number>;
  publishGossipObserved(topic: string, data: Uint8Array, opts?: PublishOpts): Promise<ObservedGossipPublish>;
  publishGossipPartition(
    topic: string,
    majorityData: Uint8Array,
    minorityData: Uint8Array[],
    minorityBps: number
  ): Promise<{majorityPeers: number; minorityPeers: number[]}>;
  /** ADVERSARIAL (devnet test only): send the message to a share of the topic's flood peers at once, to all others later */
  publishGossipToFirstPeers(
    topic: string,
    data: Uint8Array,
    firstPeersBps: number,
    delayMs: number
  ): Promise<{firstPeers: number; otherPeers: number}>;
  /** ADVERSARIAL (devnet test only): send messages to the given peers only, never cached or advertised */
  publishGossipToPeers(topic: string, dataList: Uint8Array[], peerIds: string[]): Promise<number>;

  close(): Promise<void>;
  scrapeMetrics(): Promise<string>;
  writeProfile(durationMs: number, dirpath: string): Promise<string>;
  writeDiscv5Profile(durationMs: number, dirpath: string): Promise<string>;

  // TODO: ReqResp outgoing
  // TODO: ReqResp incoming
};
