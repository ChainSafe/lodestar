import {EventEmitter} from "node:events";
import type {TopicValidatorResult} from "@libp2p/gossipsub";
import type {PeerId} from "@libp2p/interface";
import {CustodyIndex, Status} from "@lodestar/types";
import type {PqTrafficBatch} from "../chain/pq/telemetry/traffic.js";
import type {WaggleCompletedTelemetry, WaggleIncompleteEvent} from "../chain/pq/telemetry/types.js";
import type {AttnetSubscriptionUpdate} from "../chain/pq/telemetry/votes.js";
import {PeerIdStr} from "../util/peerId.js";
import {StrictEventEmitterSingleArg} from "../util/strictEvents.js";
import {PendingGossipsubMessage} from "./processor/types.js";
import {RequestTypedContainer} from "./reqresp/ReqRespBeaconNode.js";

export enum NetworkEvent {
  /** A relevant peer has connected or has been re-STATUS'd */
  peerConnected = "peer-manager.peer-connected",
  /** A peer has been disconnected */
  peerDisconnected = "peer-manager.peer-disconnected",
  reqRespRequest = "req-resp.request",

  // Network processor events
  /** (Network -> App) A gossip message is ready for validation */
  pendingGossipsubMessage = "gossip.pendingGossipsubMessage",
  /** (App -> Network) A gossip message has been validated */
  gossipMessageValidationResult = "gossip.messageValidationResult",
  /** (Network -> App) The copies of pq aggregates gossip received and sent, by the second */
  pqAggregateTraffic = "gossip.pqAggregateTraffic",

  // Waggle aggregate dissemination events
  /** (Network -> App) An aggregate header arrived with a first chunk and needs validation */
  pqAggregateHeaderToValidate = "waggle.pqAggregateHeaderToValidate",
  /** (App -> Network) The verdict on a header */
  pqAggregateHeaderValidationResult = "waggle.pqAggregateHeaderValidationResult",
  /** (Network -> App) Every chunk of an aggregate arrived and its proof reassembled */
  pqAggregateCompleted = "waggle.pqAggregateCompleted",
  /** (Network -> App) A tracked waggle aggregate ended without complete delivery */
  pqAggregateIncomplete = "waggle.pqAggregateIncomplete",
  /** (App -> Network) A reassembled aggregate failed its full checks */
  pqAggregateInvalid = "waggle.pqAggregateInvalid",
  /** (Network -> App) An effective attestation subnet subscription change or snapshot */
  clAttnetSubscription = "gossip.clAttnetSubscription",
}

export type NetworkEventData = {
  [NetworkEvent.peerConnected]: {
    peer: PeerIdStr;
    status: Status;
    custodyColumns: CustodyIndex[];
    clientAgent: string;
  };
  [NetworkEvent.peerDisconnected]: {peer: PeerIdStr};
  [NetworkEvent.reqRespRequest]: {request: RequestTypedContainer; peer: PeerId; peerClient: string};
  [NetworkEvent.pendingGossipsubMessage]: PendingGossipsubMessage;
  [NetworkEvent.gossipMessageValidationResult]: {
    msgId: string;
    propagationSource: PeerIdStr;
    acceptance: TopicValidatorResult;
  };
  [NetworkEvent.pqAggregateTraffic]: PqTrafficBatch;
  [NetworkEvent.pqAggregateHeaderToValidate]: {aggregateKey: string; headerBytes: Uint8Array; from: PeerIdStr};
  [NetworkEvent.pqAggregateHeaderValidationResult]: {aggregateKey: string; valid: boolean; reject: boolean};
  [NetworkEvent.pqAggregateCompleted]: {
    aggregateKey: string;
    headerBytes: Uint8Array;
    proofBytes: Uint8Array;
    from: PeerIdStr;
    telemetry?: WaggleCompletedTelemetry & {topic: string};
  };
  [NetworkEvent.pqAggregateIncomplete]: WaggleIncompleteEvent;
  [NetworkEvent.pqAggregateInvalid]: {aggregateKey: string};
  [NetworkEvent.clAttnetSubscription]: AttnetSubscriptionUpdate;
};

export enum EventDirection {
  workerToMain,
  mainToWorker,
  /** Event not emitted through worker boundary */
  none,
}

export const networkEventDirection: Record<NetworkEvent, EventDirection> = {
  [NetworkEvent.peerConnected]: EventDirection.workerToMain,
  [NetworkEvent.peerDisconnected]: EventDirection.workerToMain,
  [NetworkEvent.reqRespRequest]: EventDirection.none, // Only used internally in NetworkCore
  [NetworkEvent.pendingGossipsubMessage]: EventDirection.workerToMain,
  [NetworkEvent.gossipMessageValidationResult]: EventDirection.mainToWorker,
  [NetworkEvent.pqAggregateTraffic]: EventDirection.workerToMain,
  [NetworkEvent.pqAggregateHeaderToValidate]: EventDirection.workerToMain,
  [NetworkEvent.pqAggregateHeaderValidationResult]: EventDirection.mainToWorker,
  [NetworkEvent.pqAggregateCompleted]: EventDirection.workerToMain,
  [NetworkEvent.pqAggregateIncomplete]: EventDirection.workerToMain,
  [NetworkEvent.pqAggregateInvalid]: EventDirection.mainToWorker,
  [NetworkEvent.clAttnetSubscription]: EventDirection.workerToMain,
};

export type INetworkEventBus = StrictEventEmitterSingleArg<NetworkEventData>;

export class NetworkEventBus extends (EventEmitter as {new (): INetworkEventBus}) {}
