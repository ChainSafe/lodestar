import type {PeerId} from "@libp2p/interface";
import snappyWasm from "@chainsafe/snappy-wasm";
import {BitArray} from "@chainsafe/ssz";
import {BeaconConfig} from "@lodestar/config";
import {
  MAX_PROOF_CHUNK_SIZE,
  MIN_ATTESTATION_INCLUSION_DELAY_PQ,
  PROOF_CHUNK_INCLUSION_PROOF_DEPTH,
  TOTAL_PROOF_CHUNKS,
} from "@lodestar/params";
import {buildProofChunks, proofFromChunks, verifyProofChunkInclusionProof} from "@lodestar/state-transition";
import {Slot, izar, ssz} from "@lodestar/types";
import {Logger, toHex, toRootHex} from "@lodestar/utils";

/** The largest valid `SignedAggregateHeader` serialization: 6,543 bytes in the mainnet preset */
const MAX_SIGNED_AGGREGATE_HEADER_SIZE = ssz.izar.SignedAggregateHeader.maxSize;

import {
  RawTimePoint,
  WAGGLE_PIECE_MISSING,
  WaggleCompletedTelemetry,
  WaggleIncompleteEvent,
  WaggleIncompleteOutcome,
  WaggleIncompleteReason,
  WaggleProgressRaw,
  captureRawTimePoint,
} from "../../chain/pq/telemetry/types.js";
import {IClock} from "../../util/clock.js";

export const PUSH_PEERS = 2;
export const PUSH_PHASE_MS = 0;
export const ANNOUNCE_INTERVAL_MS = 50;
export const REQUEST_DELAY_MS = 0;
export const REQUEST_TIMEOUT_MS = 500;
export const REQUEST_TIMEOUT_PER_BYTE_US = 16;
export const TICK_INTERVAL_MS = 50;
/** A peer is pushed at most this many times its even share of the chunks of an aggregate */
export const MAX_PUSH_SHARE = 2;
/** How many peers an aggregate is announced to in one round, rounds being `ANNOUNCE_INTERVAL_MS` apart */
export const ANNOUNCE_PEERS = 6;

/** How long a requested chunk is waited for before it is requested again, sized for the largest chunk */
export function requestRefreshMs(): number {
  return REQUEST_TIMEOUT_MS + Math.ceil((REQUEST_TIMEOUT_PER_BYTE_US * MAX_PROOF_CHUNK_SIZE) / 1000);
}

/**
 * The largest valid `AggregatePiece` serialization: three offsets, a header of
 * `MAX_SIGNED_AGGREGATE_HEADER_SIZE` bytes and a chunk of `MAX_PROOF_CHUNK_SIZE` bytes with its
 * index, offset and inclusion proof. 23,136 bytes in the mainnet preset.
 */
export function maxPieceLength(): number {
  return (
    3 * 4 + MAX_SIGNED_AGGREGATE_HEADER_SIZE + 1 + 4 + 32 * PROOF_CHUNK_INCLUSION_PROOF_DEPTH + MAX_PROOF_CHUNK_SIZE
  );
}

const encoder = new snappyWasm.Encoder();
const decoder = new snappyWasm.Decoder();
let nextTrackingSeq = 0;

export type AggregateKey = string;

export type HeaderVerdict = {valid: boolean; reject: boolean};

export type AggregateIncompleteNotification = Omit<WaggleIncompleteEvent, "topic">;

export interface AggregateDisseminationCallbacks {
  validateHeader(key: AggregateKey, headerBytes: Uint8Array, from: string): void;
  onCompleted(
    key: AggregateKey,
    headerBytes: Uint8Array,
    proofBytes: Uint8Array,
    from: string,
    telemetry?: WaggleCompletedTelemetry
  ): void;
  onIncomplete?(event: AggregateIncompleteNotification): void;
  /** Offer every peer the chunk `getPieces` has for it, again and again until none is left to send */
  push(objectId: Uint8Array): void;
  /** Send every peer the metadata `getMetadata` has for it, if it differs from what the peer was last sent */
  advertise(objectId: Uint8Array): void;
  /** Drop what waggle keeps for the object: the engine does not track it, or stopped tracking it */
  forget(objectId: Uint8Array): void;
  /** How many peers are subscribed to the topic */
  peerCount(): number;
  /** The peers subscribed to the topic */
  peers(): string[];
  /** The peer sent data that cannot come from an honest node */
  penalize(peer: string, reason: string): void;
}

type PeerAggregateState = {
  /** Chunks the peer announced in its `have` */
  announced: boolean[];
  /** Chunks the peer is known to hold: those it announced, sent to us, or got from us */
  have: boolean[];
  sentChunks: Set<number>;
  /** How many chunks were pushed to the peer, not counting those it asked for */
  pushed: number;
  sentHeader: boolean;
  receivedChunks: Set<number>;
  /** Chunks the peer asked us for and has not got yet */
  request: boolean[];
  /** The one chunk we asked the peer for and wait on */
  requested: {index: number; atMs: number} | null;
};

type TrackedAggregate = {
  id: izar.AggregateId;
  objectId: Uint8Array;
  signedHeader: izar.SignedAggregateHeader | null;
  headerStatus: "none" | "pending" | "valid" | "invalid";
  headerFrom: string | null;
  chunks: Array<izar.ProofChunk | null>;
  chunkCount: number;
  /** How many peers each chunk was pushed to */
  pushCount: number[];
  /** The `have` peers are told, which follows `chunks` once every `ANNOUNCE_INTERVAL_MS` */
  announcedHave: boolean[];
  announcedCount: number;
  /** Counts the changes of `announcedHave` */
  announceVersion: number;
  /** The `announceVersion` each peer was told */
  told: Map<string, number>;
  /** Peers that are told `announcedHave` in the current round */
  announceDue: Set<string>;
  /** Where the next round goes on in the list of peers, from a random start */
  announceCursor: number;
  /** Whether some peer may not have been told `announcedHave` yet */
  announcing: boolean;
  peers: Map<string, PeerAggregateState>;
  pendingPieces: Array<{piece: izar.AggregatePiece; from: string}>;
  firstChunkValidAtMs: number | null;
  publishedLocally: boolean;
  completed: boolean;
  invalid: boolean;
  moreToServe: boolean;
  announceAtMs: number;
  requestAtMs: number;
  expiresAtMs: number;
  receiveTelemetry: ReceiveTelemetry | null;
};

type ReceiveTelemetry = {
  trackingId: string;
  progress?: WaggleProgressRaw;
};

type ChunkOutcome = "gained" | "duplicate" | "invalid";

/**
 * The WOOF aggregate engine of one waggle topic, one per fork digest (EIP-8529).
 *
 * Tracks each aggregate from the first valid message about it. The header travels with the first
 * chunk a peer gets and is checked out of band before any of its chunks count; chunks verify
 * individually against the signed `proofChunksRoot`.
 *
 * - Push: each chunk goes to `PUSH_PEERS` peers that are not known to hold it. The aggregator
 *   pushes all of its chunks, every other node only those it gets within `PUSH_PHASE_MS` of the
 *   first one. No peer is pushed more than `MAX_PUSH_SHARE` times its even share of the chunks,
 *   so that they spread over the peers.
 * - Announce: every peer not known to hold every chunk is told our `have`, `ANNOUNCE_PEERS` peers
 *   per round in turn, rounds being `ANNOUNCE_INTERVAL_MS` apart. A request to a peer tells it too.
 * - Request: each peer is asked for one chunk at a time among those it announced, the chunk the
 *   fewest peers announced first, and never a chunk another peer is being asked for.
 * - Serve: a chunk a peer asked for is sent unless the peer got it from us before.
 */
export class AggregateDissemination {
  private readonly config: BeaconConfig;
  private readonly clock: IClock;
  private readonly logger: Logger;
  private readonly callbacks: AggregateDisseminationCallbacks;
  private readonly tracked = new Map<AggregateKey, TrackedAggregate>();
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    config: BeaconConfig,
    clock: IClock,
    logger: Logger,
    callbacks: AggregateDisseminationCallbacks,
    private readonly telemetryEnabled = false
  ) {
    this.config = config;
    this.clock = clock;
    this.logger = logger;
    this.callbacks = callbacks;
  }

  start(): void {
    this.tickTimer = setInterval(() => {
      this.onTick();
    }, TICK_INTERVAL_MS);
  }

  stop(): void {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    for (const aggregate of this.tracked.values()) {
      this.reportIncomplete(aggregate, "cancelled", "cancelled", null);
    }
    this.tracked.clear();
  }

  /** The aggregator's own aggregate: every chunk is held and pushing is not phase-limited */
  publishLocalAggregate(signedHeader: izar.SignedAggregateHeader, proof: Uint8Array): void {
    const {chunks} = buildProofChunks(proof);
    const id = aggregateIdOf(signedHeader);
    const key = keyOf(id);

    const aggregate = this.getOrCreateTracked(key, id, true);
    aggregate.signedHeader = signedHeader;
    aggregate.headerStatus = "valid";
    aggregate.publishedLocally = true;
    for (const chunk of chunks) {
      if (aggregate.chunks[chunk.index] === null) {
        aggregate.chunks[chunk.index] = chunk;
        aggregate.chunkCount++;
      }
    }
    aggregate.completed = true;
    this.reportIncomplete(aggregate, "cancelled", "cancelled", null);
    this.announceNow(aggregate, this.callbacks.peers());

    this.callbacks.push(aggregate.objectId);
  }

  onHeaderVerdict(key: AggregateKey, verdict: HeaderVerdict): void {
    const aggregate = this.tracked.get(key);
    if (aggregate == null || aggregate.headerStatus !== "pending") {
      return;
    }

    if (!verdict.valid) {
      if (verdict.reject && aggregate.headerFrom !== null) {
        this.callbacks.penalize(aggregate.headerFrom, "invalid_aggregate_header");
      }
      aggregate.signedHeader = null;
      aggregate.headerFrom = null;
      aggregate.headerStatus = verdict.reject ? "invalid" : "none";
      aggregate.pendingPieces = [];
      if (verdict.reject) {
        this.reportIncomplete(aggregate, "failed", "invalid", null);
      }
      return;
    }

    aggregate.headerStatus = "valid";
    const progress = aggregate.receiveTelemetry?.progress;
    if (progress) progress.headerReady = captureRawTimePoint();
    const pending = aggregate.pendingPieces;
    aggregate.pendingPieces = [];
    for (const {piece, from} of pending) {
      if (this.processChunk(aggregate, piece.chunk, from) === "invalid") {
        this.callbacks.penalize(from, "invalid_proof_chunk");
      }
    }
    this.logger.debug("Aggregate header valid", {key, replayed: pending.length, chunks: aggregate.chunkCount});

    if (aggregate.chunkCount === 0) {
      aggregate.signedHeader = null;
      aggregate.headerFrom = null;
      aggregate.headerStatus = "none";
      if (progress) progress.headerReady = null;
      return;
    }

    this.dropCompetingAggregates(aggregate);
  }

  /** The reassembled proof failed its full checks: stop pushing, requesting and serving */
  onAggregateInvalid(key: AggregateKey): void {
    const aggregate = this.tracked.get(key);
    if (aggregate != null) {
      aggregate.invalid = true;
    }
  }

  /**
   * What `peer` is told about the aggregate: the chunks we hold, and the one chunk we ask it for.
   * Nothing while we hold no chunk and ask the peer for none.
   *
   * Nothing either, unless we ask it for a chunk, while the peer is known to hold every chunk of
   * the aggregate, the announce omission the WOOF spec allows: a complete peer requests nothing,
   * pushes nothing, and learns nothing from our `have`. A peer merely covering the chunks we
   * announce still hears from us, so its push phase does not push us chunks we already hold.
   */
  getMetadata = (objectId: Uint8Array, peer?: PeerId): Uint8Array | undefined => {
    const aggregate = this.tracked.get(aggregateKeyOf(objectId));
    if (aggregate == null || aggregate.invalid) {
      return undefined;
    }

    const peerId = peer?.toString();
    const peerState = peerId != null ? aggregate.peers.get(peerId) : undefined;
    const requested = peerState?.requested;
    const requestIndex = requested != null && aggregate.chunks[requested.index] === null ? requested.index : null;
    if (
      requestIndex === null &&
      (aggregate.announcedCount === 0 ||
        peerId == null ||
        !aggregate.announceDue.has(peerId) ||
        (peerState != null && confirmedEveryChunk(peerState)))
    ) {
      return undefined;
    }
    if (peerId != null) {
      aggregate.told.set(peerId, aggregate.announceVersion);
    }

    const have = BitArray.fromBoolArray(aggregate.announcedHave);
    const request = BitArray.fromBitLen(TOTAL_PROOF_CHUNKS);
    if (requestIndex !== null) {
      request.set(requestIndex, true);
    }
    return ssz.izar.ProofChunkMetadata.serialize({have, request});
  };

  /**
   * The next chunk for `peer`, one per call: a chunk it asked for, or else a chunk to push to it.
   * What the peer holds comes from `onPeerMetadata` and `onPieces`, not from the view passed here,
   * which also holds what this node assumed about the peer.
   */
  getPieces = (
    objectId: Uint8Array,
    _remoteMetadata: Uint8Array | undefined,
    peer: PeerId
  ): {pieces: Uint8Array; remoteMetadataAfter?: Uint8Array} | undefined => {
    const aggregate = this.tracked.get(aggregateKeyOf(objectId));
    if (
      aggregate == null ||
      aggregate.invalid ||
      aggregate.signedHeader == null ||
      aggregate.headerStatus !== "valid"
    ) {
      return undefined;
    }

    const peerState = this.getOrCreatePeerState(aggregate, peer.toString());
    let index = nextRequestedChunk(aggregate, peerState);
    if (index === null) {
      index = this.inPushPhase(aggregate) ? nextChunkToPush(aggregate, peerState) : null;
      if (index === null) {
        return undefined;
      }
      const maxPushes = Math.ceil(
        (TOTAL_PROOF_CHUNKS * PUSH_PEERS * MAX_PUSH_SHARE) / Math.max(1, this.callbacks.peerCount())
      );
      if (peerState.pushed >= maxPushes) {
        return undefined;
      }
      aggregate.pushCount[index]++;
      peerState.pushed++;
    }

    const chunk = aggregate.chunks[index];
    if (chunk == null) {
      return undefined;
    }

    const includeHeader = !peerState.sentHeader && !peerState.have.some(Boolean);
    const piece: izar.AggregatePiece = {
      signedHeader: includeHeader ? [aggregate.signedHeader] : [],
      chunk,
    };

    peerState.sentChunks.add(index);
    peerState.have[index] = true;
    peerState.request[index] = false;
    if (includeHeader) {
      peerState.sentHeader = true;
    }
    if (nextRequestedChunk(aggregate, peerState) !== null) {
      aggregate.moreToServe = true;
    }

    return {
      pieces: compressPiece(ssz.izar.AggregatePiece.serialize(piece)),
      remoteMetadataAfter: peerViewOf(peerState),
    };
  };

  onPieces = (evt: {
    from: PeerId;
    objectId: Uint8Array;
    pieces: Uint8Array;
    metadata?: Uint8Array;
  }): {verdict: "accept" | "ignore" | "reject"; gainedPieces: boolean; senderMetadata?: Uint8Array} => {
    const from = evt.from.toString();
    const key = aggregateKeyOf(evt.objectId);
    let aggregate = this.tracked.get(key);
    if (aggregate == null) {
      let id: izar.AggregateId;
      try {
        id = ssz.izar.AggregateId.deserialize(evt.objectId);
      } catch (_e) {
        this.callbacks.forget(evt.objectId);
        return {verdict: "reject", gainedPieces: false};
      }
      if (!this.isTrackableSlot(id.slot) || this.holdsOtherHeaderFor(id)) {
        this.callbacks.forget(evt.objectId);
        return {verdict: "ignore", gainedPieces: false};
      }
      aggregate = this.getOrCreateTracked(key, id);
    }
    if (aggregate.invalid) {
      return {verdict: "ignore", gainedPieces: false};
    }

    let piece: izar.AggregatePiece;
    try {
      piece = decompressPiece(evt.pieces);
    } catch (e) {
      this.logger.debug("Invalid aggregate piece", {key}, e as Error);
      this.callbacks.penalize(from, "malformed_aggregate_piece");
      return {verdict: "reject", gainedPieces: false};
    }

    const peerState = this.getOrCreatePeerState(aggregate, from);
    if (evt.metadata != null && applyPeerMetadata(peerState, evt.metadata) === "violation") {
      return {verdict: "reject", gainedPieces: false};
    }

    const index = piece.chunk.index;
    if (index >= TOTAL_PROOF_CHUNKS) {
      this.callbacks.penalize(from, "invalid_proof_chunk");
      return {verdict: "reject", gainedPieces: false};
    }

    if (aggregate.headerStatus === "invalid") {
      return {verdict: "ignore", gainedPieces: false};
    }

    if (aggregate.headerStatus === "valid") {
      if (peerState.receivedChunks.has(index)) {
        return {verdict: "reject", gainedPieces: false};
      }
      markReceived(peerState, index);

      const outcome = this.processChunk(aggregate, piece.chunk, from);
      if (outcome === "invalid") {
        this.callbacks.penalize(from, "invalid_proof_chunk");
        return {verdict: "reject", gainedPieces: false};
      }
      if (this.scheduleRequests(aggregate, Date.now())) {
        this.callbacks.advertise(aggregate.objectId);
      }
      return {verdict: "accept", gainedPieces: outcome === "gained", senderMetadata: peerViewOf(peerState)};
    }

    const header = piece.signedHeader[0];
    if (header == null && aggregate.headerStatus === "none") {
      if (!peerState.receivedChunks.has(index)) {
        markReceived(peerState, index);
      }
      return {verdict: "ignore", gainedPieces: false};
    }

    if (header != null && aggregate.headerStatus === "none") {
      const headerRoot = ssz.izar.AggregateHeader.hashTreeRoot(header.message);
      if (
        toRootHex(headerRoot) !== toRootHex(aggregate.id.headerRoot) ||
        header.message.aggregate.data.slot !== aggregate.id.slot ||
        header.message.aggregatorIndex !== aggregate.id.aggregatorIndex
      ) {
        this.callbacks.penalize(from, "aggregate_header_mismatch");
        return {verdict: "reject", gainedPieces: false};
      }
      aggregate.signedHeader = header;
      aggregate.headerFrom = from;
      aggregate.headerStatus = "pending";
      this.logger.debug("Aggregate header pending validation", {key, slot: aggregate.id.slot});
      this.callbacks.validateHeader(key, ssz.izar.SignedAggregateHeader.serialize(header), from);
    }

    if (!peerState.receivedChunks.has(index)) {
      markReceived(peerState, index);
      if (aggregate.pendingPieces.length < TOTAL_PROOF_CHUNKS) {
        aggregate.pendingPieces.push({piece, from});
      }
    }
    return {verdict: "accept", gainedPieces: false, senderMetadata: peerViewOf(peerState)};
  };

  /** Whether to start tracking an aggregate a peer told us about */
  onMetadata = (evt: {from: PeerId; objectId: Uint8Array; metadata: Uint8Array}): "track" | "ignore" => {
    let id: izar.AggregateId;
    try {
      id = ssz.izar.AggregateId.deserialize(evt.objectId);
    } catch (_e) {
      return "ignore";
    }

    if (!this.isTrackableSlot(id.slot)) {
      return "ignore";
    }

    const key = aggregateKeyOf(evt.objectId);
    if (!this.tracked.has(key) && this.holdsOtherHeaderFor(id)) {
      return "ignore";
    }

    this.getOrCreateTracked(key, id);
    return "track";
  };

  /** A peer told us what it holds of a tracked aggregate, and what it asks us for */
  onPeerMetadata = (evt: {from: PeerId; objectId: Uint8Array; metadata: Uint8Array}): "track" | "ignore" | "reject" => {
    const aggregate = this.tracked.get(aggregateKeyOf(evt.objectId));
    if (aggregate == null) {
      this.callbacks.forget(evt.objectId);
      return "ignore";
    }
    if (aggregate.invalid) {
      return "ignore";
    }

    const peerState = this.getOrCreatePeerState(aggregate, evt.from.toString());
    if (applyPeerMetadata(peerState, evt.metadata) === "violation") {
      return "reject";
    }

    if (this.scheduleRequests(aggregate, Date.now())) {
      this.callbacks.advertise(aggregate.objectId);
    }
    return "track";
  };

  private processChunk(aggregate: TrackedAggregate, chunk: izar.ProofChunk, from: string): ChunkOutcome {
    const header = requireHeader(aggregate);
    if (!verifyProofChunkInclusionProof(chunk, header.message.proofChunksRoot)) {
      return "invalid";
    }
    if (aggregate.chunks[chunk.index] !== null) {
      return "duplicate";
    }

    aggregate.chunks[chunk.index] = chunk;
    aggregate.chunkCount++;
    if (aggregate.firstChunkValidAtMs === null) {
      aggregate.firstChunkValidAtMs = Date.now();
    }

    const receiveTelemetry = aggregate.receiveTelemetry;
    let retainedAt: RawTimePoint | null = null;
    if (receiveTelemetry) {
      retainedAt = captureRawTimePoint();
      const {progress} = receiveTelemetry;
      if (progress) {
        progress.firstValidPiece ??= retainedAt;
        const deltaNs = retainedAt.monoNs - progress.firstValidPiece.monoNs;
        const offsetUs = Number(deltaNs / 1000n);
        if (deltaNs < 0n || offsetUs >= WAGGLE_PIECE_MISSING) {
          receiveTelemetry.progress = undefined;
        } else {
          progress.pieceOffsetsUs[chunk.index] = offsetUs;
        }
      }
    }

    if (aggregate.chunkCount === TOTAL_PROOF_CHUNKS && !aggregate.completed) {
      aggregate.completed = true;
      const proof = proofFromChunks(aggregate.chunks.map((held) => (held as izar.ProofChunk).chunk));
      if (proof === null) {
        aggregate.invalid = true;
        this.reportIncomplete(aggregate, "failed", "assembly_error", retainedAt);
      } else {
        aggregate.receiveTelemetry = null;
        this.logger.debug("Aggregate proof complete", {key: keyOf(aggregate.id), slot: aggregate.id.slot});
        const telemetry =
          receiveTelemetry && retainedAt
            ? {...receiveTelemetry, id: aggregate.id, reconstructionReady: retainedAt}
            : undefined;
        this.callbacks.onCompleted(
          keyOf(aggregate.id),
          ssz.izar.SignedAggregateHeader.serialize(header),
          proof,
          from,
          telemetry
        );
        this.announceNow(aggregate, this.callbacks.peers());
        this.callbacks.advertise(aggregate.objectId);
      }
    }

    if (this.inPushPhase(aggregate)) {
      this.callbacks.push(aggregate.objectId);
    }
    return "gained";
  }

  private onTick(): void {
    const nowMs = Date.now();
    let peers: string[] | null = null;
    for (const [key, aggregate] of this.tracked) {
      if (nowMs >= aggregate.expiresAtMs) {
        if (!aggregate.completed && !aggregate.invalid) {
          this.logger.debug("Aggregate expired incomplete", {
            key,
            slot: aggregate.id.slot,
            chunks: aggregate.chunkCount,
            headerStatus: aggregate.headerStatus,
          });
        }
        this.reportIncomplete(aggregate, "expired", "timeout", null);
        this.tracked.delete(key);
        this.callbacks.forget(aggregate.objectId);
        continue;
      }
      if (aggregate.invalid) {
        continue;
      }

      let advertise = false;
      if (nowMs >= aggregate.announceAtMs) {
        if (aggregate.announcedCount !== aggregate.chunkCount) {
          peers ??= this.callbacks.peers();
          this.announceNow(aggregate, peers);
          aggregate.announceAtMs = nowMs + ANNOUNCE_INTERVAL_MS;
          advertise = true;
        } else if (aggregate.announcing) {
          peers ??= this.callbacks.peers();
          advertise = this.startAnnounceRound(aggregate, peers);
          aggregate.announceAtMs = nowMs + ANNOUNCE_INTERVAL_MS;
        } else {
          aggregate.announceDue.clear();
        }
      }
      if (this.scheduleRequests(aggregate, nowMs)) {
        advertise = true;
      }
      if (advertise) {
        this.callbacks.advertise(aggregate.objectId);
      }
      if (aggregate.moreToServe) {
        aggregate.moreToServe = false;
        this.callbacks.push(aggregate.objectId);
      }
    }
  }

  /** From now on peers are told every chunk held */
  private announceNow(aggregate: TrackedAggregate, peers: string[]): void {
    aggregate.announcedHave = aggregate.chunks.map((chunk) => chunk !== null);
    aggregate.announcedCount = aggregate.chunkCount;
    aggregate.announceVersion++;
    this.startAnnounceRound(aggregate, peers);
  }

  /**
   * Picks the next `ANNOUNCE_PEERS` peers that were not told `announcedHave` yet, going on from
   * where the last round stopped. Peers known to hold every chunk are skipped and do not count.
   * Returns whether there is a peer to tell.
   */
  private startAnnounceRound(aggregate: TrackedAggregate, peers: string[]): boolean {
    aggregate.announceDue.clear();
    let scanned = 0;
    while (scanned < peers.length && aggregate.announceDue.size < ANNOUNCE_PEERS) {
      const peer = peers[(aggregate.announceCursor + scanned) % peers.length];
      scanned++;
      if (aggregate.told.get(peer) === aggregate.announceVersion) {
        continue;
      }
      const peerState = aggregate.peers.get(peer);
      if (peerState != null && confirmedEveryChunk(peerState)) {
        continue;
      }
      aggregate.announceDue.add(peer);
    }
    aggregate.announceCursor = (aggregate.announceCursor + scanned) % Math.max(1, peers.length);
    aggregate.announcing = aggregate.announceDue.size === ANNOUNCE_PEERS;
    return aggregate.announceDue.size > 0;
  }

  /**
   * Gives every peer that is not being waited on one chunk to be asked for. Returns whether what
   * any peer is asked for changed, in which case the peers have to be told.
   */
  private scheduleRequests(aggregate: TrackedAggregate, nowMs: number): boolean {
    if (
      aggregate.completed ||
      aggregate.invalid ||
      aggregate.headerStatus === "pending" ||
      aggregate.headerStatus === "invalid" ||
      nowMs < aggregate.requestAtMs
    ) {
      return false;
    }

    let changed = false;
    const inFlight = new Set<number>();
    const timedOut = new Map<PeerAggregateState, number>();
    for (const peerState of aggregate.peers.values()) {
      const requested = peerState.requested;
      if (requested === null) {
        continue;
      }
      if (aggregate.chunks[requested.index] !== null) {
        peerState.requested = null;
        changed = true;
      } else if (nowMs - requested.atMs >= requestRefreshMs()) {
        peerState.requested = null;
        timedOut.set(peerState, requested.index);
        changed = true;
      } else {
        inFlight.add(requested.index);
      }
    }

    const announcers = new Array<number>(TOTAL_PROOF_CHUNKS).fill(0);
    for (const peerState of aggregate.peers.values()) {
      for (let index = 0; index < TOTAL_PROOF_CHUNKS; index++) {
        if (peerState.have[index]) {
          announcers[index]++;
        }
      }
    }

    for (const peerState of aggregate.peers.values()) {
      if (peerState.requested !== null) {
        continue;
      }

      let best: number | null = null;
      for (let index = 0; index < TOTAL_PROOF_CHUNKS; index++) {
        if (
          aggregate.chunks[index] !== null ||
          !peerState.have[index] ||
          inFlight.has(index) ||
          peerState.receivedChunks.has(index) ||
          // A chunk the peer did not send in time is left to the other peers first
          timedOut.get(peerState) === index
        ) {
          continue;
        }
        if (best === null || announcers[index] < announcers[best]) {
          best = index;
        }
      }

      if (best !== null) {
        peerState.requested = {index: best, atMs: nowMs};
        inFlight.add(best);
        changed = true;
      }
    }

    for (const [peerState, index] of timedOut) {
      if (peerState.requested === null && !inFlight.has(index)) {
        peerState.requested = {index, atMs: nowMs};
        inFlight.add(index);
      }
    }

    return changed;
  }

  private inPushPhase(aggregate: TrackedAggregate): boolean {
    if (aggregate.publishedLocally) {
      return true;
    }
    return aggregate.firstChunkValidAtMs !== null && Date.now() - aggregate.firstChunkValidAtMs < PUSH_PHASE_MS;
  }

  private getOrCreateTracked(key: AggregateKey, id: izar.AggregateId, publishedLocally = false): TrackedAggregate {
    let aggregate = this.tracked.get(key);
    if (aggregate == null) {
      aggregate = {
        id,
        objectId: ssz.izar.AggregateId.serialize(id),
        signedHeader: null,
        headerStatus: "none",
        headerFrom: null,
        chunks: Array.from({length: TOTAL_PROOF_CHUNKS}, () => null),
        chunkCount: 0,
        pushCount: new Array<number>(TOTAL_PROOF_CHUNKS).fill(0),
        announcedHave: new Array<boolean>(TOTAL_PROOF_CHUNKS).fill(false),
        announcedCount: 0,
        announceVersion: 0,
        told: new Map(),
        announceDue: new Set(),
        announceCursor: Math.floor(Math.random() * 0x10000),
        announcing: false,
        peers: new Map(),
        pendingPieces: [],
        firstChunkValidAtMs: null,
        publishedLocally,
        completed: false,
        invalid: false,
        moreToServe: false,
        announceAtMs: 0,
        requestAtMs: Date.now() + REQUEST_DELAY_MS,
        expiresAtMs: this.trackingEndMs(id.slot),
        receiveTelemetry:
          this.telemetryEnabled && !publishedLocally
            ? {
                trackingId: `waggle-track-${++nextTrackingSeq}`,
                progress: {
                  headerReady: null,
                  firstValidPiece: null,
                  pieceOffsetsUs: new Array<number>(TOTAL_PROOF_CHUNKS).fill(WAGGLE_PIECE_MISSING),
                },
              }
            : null,
      };
      this.tracked.set(key, aggregate);
    }
    return aggregate;
  }

  private reportIncomplete(
    aggregate: TrackedAggregate,
    outcome: WaggleIncompleteOutcome,
    reason: WaggleIncompleteReason,
    reconstructionReady: RawTimePoint | null
  ): void {
    const telemetry = aggregate.receiveTelemetry;
    if (!telemetry) return;
    aggregate.receiveTelemetry = null;
    this.callbacks.onIncomplete?.({
      ...telemetry,
      id: aggregate.id,
      terminal: captureRawTimePoint(),
      outcome,
      reason,
      reconstructionReady,
    });
  }

  private getOrCreatePeerState(aggregate: TrackedAggregate, peer: string): PeerAggregateState {
    let state = aggregate.peers.get(peer);
    if (state == null) {
      state = {
        announced: new Array<boolean>(TOTAL_PROOF_CHUNKS).fill(false),
        have: new Array<boolean>(TOTAL_PROOF_CHUNKS).fill(false),
        sentChunks: new Set(),
        pushed: 0,
        sentHeader: false,
        receivedChunks: new Set(),
        request: new Array<boolean>(TOTAL_PROOF_CHUNKS).fill(false),
        requested: null,
      };
      aggregate.peers.set(peer, state);
    }
    return state;
  }

  /** A node holds the header of at most one aggregate per slot and aggregator: the first valid one */
  private holdsOtherHeaderFor(id: izar.AggregateId): boolean {
    for (const aggregate of this.tracked.values()) {
      if (
        aggregate.headerStatus === "valid" &&
        aggregate.id.slot === id.slot &&
        aggregate.id.aggregatorIndex === id.aggregatorIndex &&
        toRootHex(aggregate.id.headerRoot) !== toRootHex(id.headerRoot)
      ) {
        return true;
      }
    }
    return false;
  }

  /** Once a header is held, competing aggregates of its slot and aggregator stop being tracked */
  private dropCompetingAggregates(winner: TrackedAggregate): void {
    for (const [key, aggregate] of this.tracked) {
      if (
        aggregate !== winner &&
        aggregate.id.slot === winner.id.slot &&
        aggregate.id.aggregatorIndex === winner.id.aggregatorIndex
      ) {
        this.reportIncomplete(aggregate, "cancelled", "cancelled", null);
        this.tracked.delete(key);
        this.callbacks.forget(aggregate.objectId);
      }
    }
  }

  private isTrackableSlot(slot: Slot): boolean {
    if (slot > this.clock.currentSlotWithGossipDisparity) {
      return false;
    }
    return Date.now() < this.trackingEndMs(slot);
  }

  /** Dissemination ends when the aggregate can no longer make a block, clock disparity allowed */
  private trackingEndMs(slot: Slot): number {
    const endSlotStartMs = Date.now() - this.clock.secFromSlot(slot + MIN_ATTESTATION_INCLUSION_DELAY_PQ + 1) * 1000;
    return endSlotStartMs + this.config.MAXIMUM_GOSSIP_CLOCK_DISPARITY;
  }
}

function aggregateIdOf(signedHeader: izar.SignedAggregateHeader): izar.AggregateId {
  return {
    slot: signedHeader.message.aggregate.data.slot,
    aggregatorIndex: signedHeader.message.aggregatorIndex,
    headerRoot: ssz.izar.AggregateHeader.hashTreeRoot(signedHeader.message),
  };
}

function requireHeader(aggregate: TrackedAggregate): izar.SignedAggregateHeader {
  const header = aggregate.signedHeader;
  if (header == null) {
    throw Error("Tracked aggregate has no header");
  }
  return header;
}

/** The aggregate's object ID in hex: the same key for an `AggregateId` and for its serialized bytes */
export function keyOf(id: izar.AggregateId): AggregateKey {
  return toHex(ssz.izar.AggregateId.serialize(id));
}

/** The key of an aggregate by its waggle object id */
export function aggregateKeyOf(objectId: Uint8Array): AggregateKey {
  return toHex(objectId);
}

/** A chunk the peer asked for that it did not get from us yet */
function nextRequestedChunk(aggregate: TrackedAggregate, peerState: PeerAggregateState): number | null {
  for (let index = 0; index < TOTAL_PROOF_CHUNKS; index++) {
    if (peerState.request[index] && aggregate.chunks[index] !== null && !peerState.sentChunks.has(index)) {
      return index;
    }
  }
  return null;
}

/** The chunk pushed to the fewest peers among those the peer is not known to hold */
function nextChunkToPush(aggregate: TrackedAggregate, peerState: PeerAggregateState): number | null {
  let best: number | null = null;
  for (let index = 0; index < TOTAL_PROOF_CHUNKS; index++) {
    if (
      aggregate.chunks[index] !== null &&
      !peerState.have[index] &&
      aggregate.pushCount[index] < PUSH_PEERS &&
      (best === null || aggregate.pushCount[index] < aggregate.pushCount[best])
    ) {
      best = index;
    }
  }
  return best;
}

function markReceived(peerState: PeerAggregateState, index: number): void {
  peerState.receivedChunks.add(index);
  peerState.have[index] = true;
  if (peerState.requested?.index === index) {
    peerState.requested = null;
  }
}

/**
 * Whether the peer announced or sent us every chunk. A chunk this node sent the peer does not
 * count, since that send may have been dropped before delivery.
 */
function confirmedEveryChunk(peerState: PeerAggregateState): boolean {
  for (let index = 0; index < TOTAL_PROOF_CHUNKS; index++) {
    if (!peerState.announced[index] && !peerState.receivedChunks.has(index)) {
      return false;
    }
  }
  return true;
}

/** What this node assumes the peer holds and still waits for, in the peer's own format */
function peerViewOf(peerState: PeerAggregateState): Uint8Array {
  return ssz.izar.ProofChunkMetadata.serialize({
    have: BitArray.fromBoolArray(peerState.have),
    request: BitArray.fromBoolArray(peerState.request),
  });
}

/**
 * Takes in what a peer announced. Its `have` only ever grows, and it does not ask for a chunk it
 * announced or sent, so anything else is a protocol violation. A chunk this node sent the peer is
 * not one the peer announced: its metadata may have been on the way when the chunk was.
 */
function applyPeerMetadata(peerState: PeerAggregateState, metadata: Uint8Array): "ok" | "violation" {
  let decoded: izar.ProofChunkMetadata;
  try {
    decoded = ssz.izar.ProofChunkMetadata.deserialize(metadata);
  } catch (_e) {
    return "violation";
  }

  let violation = false;
  for (let index = 0; index < TOTAL_PROOF_CHUNKS; index++) {
    const has = decoded.have.get(index);
    const requests = decoded.request.get(index);
    if (peerState.announced[index] && !has) {
      violation = true;
    }
    if (requests && (has || peerState.announced[index] || peerState.receivedChunks.has(index))) {
      violation = true;
    }
    if (has) {
      peerState.announced[index] = true;
      peerState.have[index] = true;
    }
    peerState.request[index] = requests && !peerState.sentChunks.has(index);
  }
  return violation ? "violation" : "ok";
}

function compressPiece(data: Uint8Array): Uint8Array {
  const compressed = Buffer.alloc(snappyWasm.max_compress_len(data.length));
  const length = encoder.compress_into(data, compressed);
  return compressed.subarray(0, length);
}

function decompressPiece(data: Uint8Array): izar.AggregatePiece {
  const uncompressedLength = snappyWasm.decompress_len(data);
  if (uncompressedLength > maxPieceLength()) {
    throw Error(`Piece decompresses to ${uncompressedLength} bytes, more than the largest valid piece`);
  }
  if (data.length > snappyWasm.max_compress_len(uncompressedLength)) {
    throw Error(`Compressed piece of ${data.length} bytes is longer than its worst case compression`);
  }
  const uncompressed = Buffer.alloc(uncompressedLength);
  decoder.decompress_into(data, uncompressed);
  return ssz.izar.AggregatePiece.deserialize(uncompressed);
}
