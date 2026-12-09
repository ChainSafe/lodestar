import type {PeerId, PrivateKey} from "@libp2p/interface";
import {peerIdFromPrivateKey} from "@libp2p/peer-id";
import {getV4Crypto} from "@chainsafe/enr";
import {ForkBoundary} from "@lodestar/config";
import {Bytes32, Slot, SubnetID, ValidatorIndex} from "@lodestar/types";
import {fromHex} from "@lodestar/utils";
import {GossipTopic} from "../gossip/interface.js";
import {RequestedSubnet} from "../peers/utils/index.js";

/** Generic CommitteeSubscription for both beacon attnets subs and syncnets subs */
export type CommitteeSubscription = {
  validatorIndex: ValidatorIndex;
  subnet: SubnetID;
  slot: Slot;
  isAggregator: boolean;
};

export type SubnetsService = {
  close(): void;
  addCommitteeSubscriptions(subscriptions: CommitteeSubscription[]): void;
  getActiveSubnets(): RequestedSubnet[];
  subscribeSubnetsNextBoundary(boundary: ForkBoundary): void;
  unsubscribeSubnetsPrevBoundary(boundary: ForkBoundary): void;
};

export interface IAttnetsService extends SubnetsService {
  shouldProcess(subnet: SubnetID, slot: Slot): boolean;
  /** Block proposal slots of validators connected to this node, see `slotsToSubscribeBeforeProposalDuty` */
  addLocalProposalSlots(slots: Slot[]): void;
  /** An accepted beacon_attestation subscribe or unsubscribe, for the subscription history */
  recordAttnetSubscription(boundary: ForkBoundary, operation: "subscribe" | "unsubscribe", subnet: number): void;
}

export type RandBetweenFn = (min: number, max: number) => number;
export type ShuffleFn = <T>(arr: T[]) => T[];

export type SubnetsServiceOpts = {
  subscribeAllSubnets?: boolean;
  /** Record the effective beacon_attestation subscriptions for the `cl-attestation` telemetry */
  clAttnetSubscriptions?: boolean;
  slotsToSubscribeBeforeAggregatorDuty: number;
  /**
   * Subscribe to all attestation subnets this many slots before a block proposal of a connected validator, so that
   * its single attestations can be packed into the block. In `[0, SLOTS_PER_EPOCH]`, 0 disables
   */
  slotsToSubscribeBeforeProposalDuty: number;
};

export type SubnetsServiceTestOpts = {
  // For deterministic randomness in unit test after ESM prevents simple import mocking
  randBetweenFn?: RandBetweenFn;
  shuffleFn?: ShuffleFn;
};

type TopicStr = string;
type PeerIdStr = string;

export type GossipSubscriber = {
  subscribeTopic(topic: GossipTopic): void;
  unsubscribeTopic(topic: GossipTopic): void;
  getTopics(): string[];
  mesh: Map<TopicStr, Set<PeerIdStr>>;
};

// uint256 in the spec
export type NodeId = Bytes32;
export function computeNodeIdFromPrivateKey(privateKey: PrivateKey): NodeId {
  const peerId = peerIdFromPrivateKey(privateKey);
  return computeNodeId(peerId);
}

export function computeNodeId(peerId: PeerId): Uint8Array {
  if (peerId.publicKey === undefined) {
    throw Error(`Undefined publicKey peerId=${peerId.toString()}`);
  }
  const nodeIdHex = getV4Crypto().nodeId(peerId.publicKey.raw);
  return fromHex(nodeIdHex);
}
