import type {Message} from "@libp2p/gossipsub";
import type {NativeAttestationResults} from "@lodestar/native/gossip-validation";
import {ForkName} from "@lodestar/params";
import {Slot, SlotOptionalRoot} from "@lodestar/types";
import {PeerIdStr} from "../../util/peerId.js";
import {GossipTopic, GossipType} from "../gossip/index.js";

export type GossipAttestationsWork = {
  messages: PendingGossipsubMessage[];
};

export type PendingGossipsubMessage = {
  topic: GossipTopic;
  msg: Message;
  // set for every topic with a slot, held messages expire by it
  msgSlot?: Slot;
  msgId: string;
  propagationSource: PeerIdStr;
  clientAgent: string;
  clientVersion: string;
  seenTimestampSec: number;
  startProcessUnixSec: number | null;
  // specific properties for IndexedGossipQueueMinSize, for beacon_attestation topic only
  indexed?: string;
  queueAddedMs?: number;
  /** Set when a native worker already validated this beacon_attestation. */
  nativeAttestation?: NativeAttestationRef;
};

/** Message `index` of a batch validated by native gossip validation. */
export type NativeAttestationRef = {results: NativeAttestationResults; index: number};

export type ExtractSlotRootFns = {
  [K in GossipType]?: (data: Uint8Array, forkName: ForkName) => SlotOptionalRoot | null;
};
