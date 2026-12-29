import type {RPC} from "@libp2p/gossipsub/message";
import type {Connection, Stream} from "@libp2p/interface";
import {Logger, sleep} from "@lodestar/utils";
import {PeerIdStr} from "../../util/peerId.js";
import {Libp2p} from "../interface.js";
import type {GossipSubInternal} from "./gossipsub.js";
import type {Eth2GossipsubMetrics} from "./metrics.js";

/** 1 Mbit/s in bytes per ms */
const MBIT_PER_SEC = 125;

/** 8 copies of a smaller block leave within a third of a second, even with an uplink of 50 Mbit/s */
const MIN_BLOCK_SIZE = 256 * 1024;

/** A peer has to be the first to deliver 3 blocks. gossipsub counts each of them twice, but the count decays every slot */
const MIN_FIRST_DELIVERIES = 5;

/**
 * The other copies wait as long as the first one keeps moving, they would only slow it down. The copy to a dead or very
 * slow peer soon falls behind this rate, and even a block of 1 MB can not take longer than a second.
 */
const MIN_FIRST_COPY_RATE = 10 * MBIT_PER_SEC;
const FIRST_COPY_GRACE_MS = 200;
const POLL_INTERVAL_MS = 5;

/** If the first copy failed, the others get this time before the payload and the columns compete with them */
const HEAD_START_MS = 250;

/** Native connection of the QUIC transport, a TCP connection does not tell how much data has left the node */
type QuicConnection = {
  rtt(): number;
  stats(): {udpTxBytes: number; pathLostBytes: number};
};

type FirstPeer = {
  peerId: PeerIdStr;
  stream: Stream;
  connection: QuicConnection;
  sentBytes: number;
  rttMs: number;
  firstDeliveries: number;
};

/**
 * Sends our own large blocks to one fast peer first, and to all others as soon as that copy has left the node.
 *
 * All copies share our uplink. If it is slow and they are sent at once, all of them arrive late and nobody can forward the
 * block until then. A single copy arrives early, and a peer with a fast uplink spreads it before we have sent the rest.
 *
 * Relies on internals of gossipsub and the QUIC transport. If they change, blocks are sent to all peers at once.
 */
export class BlockFirstCopy {
  /** Resolves when all copies of the last block are on their way */
  allSent: Promise<void> = Promise.resolve();
  private readonly sendRpcInBatch!: NonNullable<GossipSubInternal["sendRpcInBatch"]>;

  constructor(
    private readonly gossipsub: GossipSubInternal,
    private readonly libp2p: Libp2p,
    private readonly isBlockTopic: (topic: string) => boolean,
    private readonly metrics: Eth2GossipsubMetrics | null,
    private readonly logger: Logger
  ) {
    // gossipsub publishes messages with this function, but it does not forward them with it
    if (gossipsub.sendRpcInBatch) {
      this.sendRpcInBatch = gossipsub.sendRpcInBatch.bind(gossipsub);
      gossipsub.sendRpcInBatch = this.onSendRpcInBatch.bind(this);
    }
  }

  private onSendRpcInBatch(tosend: Set<PeerIdStr>, rpc: RPC): void {
    const {topic, data} = rpc.messages[0] ?? {};
    const isLargeBlock = data !== undefined && data.length >= MIN_BLOCK_SIZE && this.isBlockTopic(topic);
    if (!isLargeBlock || !this.sendFirstCopy(tosend, rpc, topic, data.length)) {
      this.sendRpcInBatch(tosend, rpc);
    }
  }

  /** Returns false if the block has to be sent to all peers at once */
  private sendFirstCopy(tosend: Set<PeerIdStr>, rpc: RPC, topic: string, size: number): boolean {
    let peer: FirstPeer | null = null;
    try {
      peer = this.pickFirstPeer(topic);
    } catch (e) {
      this.logger.warn("Unable to pick a peer for the first copy of the block", {}, e as Error);
    }
    if (!peer) return false;

    const first = new Set([peer.peerId]);
    this.sendRpcInBatch(first, rpc);
    if (first.size === 0) return false;

    const others = new Set(tosend);
    others.delete(peer.peerId);
    // gossipsub returns these as the recipients
    tosend.add(peer.peerId);
    this.allSent = this.sendOthers(peer, others, rpc, size).catch((e) =>
      this.logger.warn("Unable to send the block to all peers", {}, e as Error)
    );
    return true;
  }

  private async sendOthers(peer: FirstPeer, others: Set<PeerIdStr>, rpc: RPC, size: number): Promise<void> {
    const startMs = performance.now();
    const hasLeft = await this.waitForFirstCopy(peer, size).catch(() => false);
    const durationMs = performance.now() - startMs;
    this.sendRpcInBatch(others, rpc);

    this.metrics?.blockFirstCopy.observe({status: hasLeft ? "sent" : "too_slow"}, durationMs / 1000);
    this.logger.debug("Sent block to one peer before the others", {
      peer: peer.peerId,
      firstDeliveries: peer.firstDeliveries,
      rttMs: peer.rttMs,
      size,
      hasLeft,
      durationMs: Math.round(durationMs),
      others: others.size,
    });

    if (!hasLeft) await sleep(HEAD_START_MS);
  }

  /** Resolves with true when the copy has left the node, with false if the peer is gone or too slow */
  private async waitForFirstCopy(peer: FirstPeer, size: number): Promise<boolean> {
    const startMs = performance.now();
    while (this.gossipsub.streamsOutbound.get(peer.peerId)?.rawStream === peer.stream) {
      const sentBytes = subtractCounter(getSentBytes(peer.connection), peer.sentBytes);
      if (sentBytes >= size) return true;
      if (sentBytes < (performance.now() - startMs - FIRST_COPY_GRACE_MS) * MIN_FIRST_COPY_RATE) return false;
      await sleep(POLL_INTERVAL_MS);
    }
    return false;
  }

  /** The peer that most often delivers blocks first is well connected and has a fast uplink. It can be outside the mesh */
  private pickFirstPeer(topic: string): FirstPeer | null {
    const stats = this.gossipsub.dumpPeerScoreStats();
    const peers: FirstPeer[] = [];
    for (const peerId of this.gossipsub.topics.get(topic) ?? []) {
      const firstDeliveries = stats[peerId]?.topics[topic]?.firstMessageDeliveries ?? 0;
      if (firstDeliveries < MIN_FIRST_DELIVERIES || this.gossipsub.getScore(peerId) < 0) continue;

      const stream = this.gossipsub.streamsOutbound.get(peerId)?.rawStream;
      if (!stream) continue;
      const connections = this.libp2p.getConnections(this.gossipsub.peers.get(peerId));
      const connection = getQuicConnection(connections.find(({streams}) => streams.includes(stream)));
      if (!connection) continue;

      const sentBytes = getSentBytes(connection);
      peers.push({peerId, stream, connection, sentBytes, rttMs: connection.rtt(), firstDeliveries});
    }

    // The counts of equal peers differ by what decayed since their last delivery
    const most = Math.max(...peers.map((peer) => peer.firstDeliveries));
    const best = peers.filter((peer) => peer.firstDeliveries > most - 1);
    return best.sort((a, b) => a.rttMs - b.rttMs)[0] ?? null;
  }
}

export function getQuicConnection(connection?: Connection): QuicConnection | null {
  const {muxer} = (connection ?? {}) as {muxer?: {init?: {connection?: Partial<QuicConnection>}}};
  const quic = muxer?.init?.connection;
  return typeof quic?.stats === "function" && typeof quic.rtt === "function" ? (quic as QuicConnection) : null;
}

/** Of all streams, so other data that is sent at the same time makes the wait shorter. Lost data is sent again */
function getSentBytes(connection: QuicConnection): number {
  const {udpTxBytes, pathLostBytes} = connection.stats();
  return udpTxBytes - pathLostBytes;
}

/** The counters of the transport have 32 bits and wrap around */
function subtractCounter(a: number, b: number): number {
  return (a - b) | 0;
}
