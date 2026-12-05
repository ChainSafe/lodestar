import type {PeerId} from "@libp2p/interface";
import snappyWasm from "@chainsafe/snappy-wasm";
import {BitArray} from "@chainsafe/ssz";
import {BeaconConfig} from "@lodestar/config";
import {
  MAX_PROOF_CHUNK_SIZE,
  MAX_SIGNED_AGGREGATE_HEADER_SIZE,
  MIN_ATTESTATION_INCLUSION_DELAY_PQ,
  PROOF_CHUNK_INCLUSION_PROOF_DEPTH,
  TOTAL_PROOF_CHUNKS,
} from "@lodestar/params";
import {buildProofChunks, proofFromChunks, verifyProofChunkInclusionProof} from "@lodestar/state-transition";
import {Slot, pq, ssz} from "@lodestar/types";
import {Logger, toRootHex} from "@lodestar/utils";
import {IClock} from "../../util/clock.js";

export const PUSH_PHASE_MS = 250;
export const ANNOUNCE_INTERVAL_MS = 50;
export const REQUEST_DELAY_MS = 100;
export const REQUEST_TIMEOUT_MS = 500;
export const REQUEST_TIMEOUT_PER_BYTE_US = 16;
export const TICK_INTERVAL_MS = 50;

/** A request not answered within this is re-advertised, sized for the largest chunk */
export function requestRefreshMs(): number {
  return REQUEST_TIMEOUT_MS + Math.ceil((REQUEST_TIMEOUT_PER_BYTE_US * MAX_PROOF_CHUNK_SIZE) / 1000);
}

/**
 * The largest valid `AggregatePiece` serialization: three offsets, a header of
 * `MAX_SIGNED_AGGREGATE_HEADER_SIZE` bytes and a chunk of `MAX_PROOF_CHUNK_SIZE` bytes with its
 * index, offset and inclusion proof. 23,276 bytes in the mainnet preset.
 */
export function maxPieceLength(): number {
  return (
    3 * 4 + MAX_SIGNED_AGGREGATE_HEADER_SIZE + 1 + 4 + 32 * PROOF_CHUNK_INCLUSION_PROOF_DEPTH + MAX_PROOF_CHUNK_SIZE
  );
}

const encoder = new snappyWasm.Encoder();
const decoder = new snappyWasm.Decoder();

export type AggregateKey = string;

export type HeaderVerdict = {valid: boolean; reject: boolean};

export interface AggregateDisseminationCallbacks {
  validateHeader(key: AggregateKey, headerBytes: Uint8Array, from: string): void;
  onCompleted(key: AggregateKey, headerBytes: Uint8Array, proofBytes: Uint8Array, from: string): void;
  publish(objectId: Uint8Array): void;
  advertise(objectId: Uint8Array, fanout?: number): void;
  forget(objectId: Uint8Array): void;
}

type PeerAggregateState = {
  have: boolean[];
  sentChunks: Set<number>;
  sentHeader: boolean;
  receivedChunks: Set<number>;
  request: boolean[];
};

type TrackedAggregate = {
  id: pq.AggregateId;
  objectId: Uint8Array;
  signedHeader: pq.SignedAggregateHeader | null;
  headerStatus: "none" | "pending" | "valid" | "invalid";
  chunks: Array<pq.ProofChunk | null>;
  chunkCount: number;
  peers: Map<string, PeerAggregateState>;
  pendingPieces: Array<{piece: pq.AggregatePiece; from: string}>;
  firstChunkValidAtMs: number | null;
  publishedLocally: boolean;
  completed: boolean;
  invalid: boolean;
  announceDirty: boolean;
  announceAtMs: number;
  requestAtMs: number;
  expiresAtMs: number;
};

type ChunkOutcome = "gained" | "duplicate" | "invalid";

/**
 * The WOOF aggregate engine of one waggle topic, one per fork digest:
 * https://notes.ethereum.org/9UKySJrWQSiChqHlPDlLwg
 *
 * Tracks each aggregate from the first valid message about it. The header travels with the first
 * chunk a peer gets and is checked out of band before any of its chunks count; chunks verify
 * individually against the signed `proofChunksRoot`. Chunks are pushed for `PUSH_PHASE_MS` after
 * the first one, then only announced through the metadata bitmaps and served on request. A node
 * holding no chunk still advertises an empty `have` with its wants, which is how a first chunk is
 * requested.
 */
export class AggregateDissemination {
  private readonly config: BeaconConfig;
  private readonly clock: IClock;
  private readonly logger: Logger;
  private readonly callbacks: AggregateDisseminationCallbacks;
  private readonly tracked = new Map<AggregateKey, TrackedAggregate>();
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config: BeaconConfig, clock: IClock, logger: Logger, callbacks: AggregateDisseminationCallbacks) {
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
    this.tracked.clear();
  }

  /** The aggregator's own aggregate: every chunk is held and pushing is not phase-limited */
  publishLocalAggregate(signedHeader: pq.SignedAggregateHeader, proof: Uint8Array): void {
    const {chunks} = buildProofChunks(proof);
    const id = aggregateIdOf(signedHeader);
    const key = keyOf(id);

    const aggregate = this.getOrCreateTracked(key, id);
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
    aggregate.announceDirty = true;

    this.callbacks.publish(aggregate.objectId);
  }

  onHeaderVerdict(key: AggregateKey, verdict: HeaderVerdict): void {
    const aggregate = this.tracked.get(key);
    if (aggregate == null || aggregate.headerStatus !== "pending") {
      return;
    }

    if (!verdict.valid) {
      aggregate.signedHeader = null;
      aggregate.headerStatus = verdict.reject ? "invalid" : "none";
      aggregate.pendingPieces = [];
      return;
    }

    aggregate.headerStatus = "valid";
    const pending = aggregate.pendingPieces;
    aggregate.pendingPieces = [];
    for (const {piece, from} of pending) {
      this.processChunk(aggregate, piece.chunk, from);
    }
    this.logger.debug("Aggregate header valid", {key, replayed: pending.length, chunks: aggregate.chunkCount});

    if (aggregate.chunkCount === 0) {
      aggregate.signedHeader = null;
      aggregate.headerStatus = "none";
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

  getMetadata = (objectId: Uint8Array): Uint8Array | undefined => {
    const aggregate = this.tracked.get(keyOfBytes(objectId));
    if (aggregate == null || aggregate.invalid) {
      return undefined;
    }

    const have = BitArray.fromBoolArray(aggregate.chunks.map((chunk) => chunk !== null));
    const wants = !aggregate.completed;
    const request = BitArray.fromBoolArray(aggregate.chunks.map((chunk) => wants && chunk === null));
    return ssz.pq.ProofChunkMetadata.serialize({have, request});
  };

  getPieces = (
    objectId: Uint8Array,
    remoteMetadata: Uint8Array | undefined,
    peer: PeerId
  ): {pieces: Uint8Array; remoteMetadataAfter?: Uint8Array} | undefined => {
    const aggregate = this.tracked.get(keyOfBytes(objectId));
    if (
      aggregate == null ||
      aggregate.invalid ||
      aggregate.signedHeader == null ||
      aggregate.headerStatus !== "valid"
    ) {
      return undefined;
    }

    const peerState = this.getOrCreatePeerState(aggregate, peer.toString());
    if (remoteMetadata != null) {
      applyRemoteMetadata(peerState, remoteMetadata);
    }

    const index = this.selectChunkFor(aggregate, peerState);
    if (index === null) {
      return undefined;
    }

    const chunk = aggregate.chunks[index];
    if (chunk == null) {
      return undefined;
    }

    const includeHeader = !peerState.sentHeader && !peerState.have.some(Boolean) && peerState.receivedChunks.size === 0;
    const piece: pq.AggregatePiece = {
      signedHeader: includeHeader ? [aggregate.signedHeader] : [],
      chunk,
    };

    peerState.sentChunks.add(index);
    peerState.have[index] = true;
    peerState.request[index] = false;
    if (includeHeader) {
      peerState.sentHeader = true;
    }

    return {
      pieces: compressPiece(ssz.pq.AggregatePiece.serialize(piece)),
      remoteMetadataAfter: ssz.pq.ProofChunkMetadata.serialize({
        have: BitArray.fromBoolArray(peerState.have),
        request: BitArray.fromBoolArray(peerState.request),
      }),
    };
  };

  onPieces = (evt: {
    from: PeerId;
    objectId: Uint8Array;
    pieces: Uint8Array;
    metadata?: Uint8Array;
  }): {verdict: "accept" | "ignore" | "reject"; gainedPieces: boolean; senderMetadata?: Uint8Array} => {
    const from = evt.from.toString();
    const key = keyOfBytes(evt.objectId);
    let aggregate = this.tracked.get(key);
    if (aggregate == null) {
      let id: pq.AggregateId;
      try {
        id = ssz.pq.AggregateId.deserialize(evt.objectId);
      } catch (_e) {
        return {verdict: "reject", gainedPieces: false};
      }
      if (!this.isTrackableSlot(id.slot) || this.holdsOtherHeaderFor(id)) {
        return {verdict: "ignore", gainedPieces: false};
      }
      aggregate = this.getOrCreateTracked(key, id);
    }
    if (aggregate.invalid) {
      return {verdict: "ignore", gainedPieces: false};
    }

    let piece: pq.AggregatePiece;
    try {
      piece = decompressPiece(evt.pieces);
    } catch (e) {
      this.logger.debug("Invalid aggregate piece", {key}, e as Error);
      return {verdict: "reject", gainedPieces: false};
    }

    const peerState = this.getOrCreatePeerState(aggregate, from);
    if (evt.metadata != null && applyRemoteMetadata(peerState, evt.metadata) === "violation") {
      return {verdict: "reject", gainedPieces: false};
    }

    if (piece.chunk.index >= TOTAL_PROOF_CHUNKS) {
      return {verdict: "reject", gainedPieces: false};
    }

    if (aggregate.headerStatus === "invalid") {
      return {verdict: "ignore", gainedPieces: false};
    }

    if (aggregate.headerStatus === "valid") {
      if (peerState.receivedChunks.has(piece.chunk.index)) {
        return {verdict: "reject", gainedPieces: false};
      }
      peerState.receivedChunks.add(piece.chunk.index);
      peerState.have[piece.chunk.index] = true;

      const outcome = this.processChunk(aggregate, piece.chunk, from);
      if (outcome === "invalid") {
        return {verdict: "reject", gainedPieces: false};
      }
      return {verdict: "accept", gainedPieces: outcome === "gained", senderMetadata: this.peerMetadataOf(peerState)};
    }

    const header = piece.signedHeader[0];
    if (header == null && aggregate.headerStatus === "none") {
      if (peerState.receivedChunks.has(piece.chunk.index)) {
        return {verdict: "ignore", gainedPieces: false};
      }
      peerState.receivedChunks.add(piece.chunk.index);
      peerState.have[piece.chunk.index] = true;
      return {verdict: "ignore", gainedPieces: false};
    }

    if (header != null && aggregate.headerStatus === "none") {
      const headerRoot = ssz.pq.AggregateHeader.hashTreeRoot(header.message);
      if (toRootHex(headerRoot) !== toRootHex(aggregate.id.headerRoot)) {
        return {verdict: "reject", gainedPieces: false};
      }
      if (header.message.aggregate.data.slot !== aggregate.id.slot) {
        return {verdict: "reject", gainedPieces: false};
      }
      if (header.message.aggregatorIndex !== aggregate.id.aggregatorIndex) {
        return {verdict: "reject", gainedPieces: false};
      }
      aggregate.signedHeader = header;
      aggregate.headerStatus = "pending";
      this.logger.debug("Aggregate header pending validation", {key, slot: aggregate.id.slot});
      this.callbacks.validateHeader(key, ssz.pq.SignedAggregateHeader.serialize(header), from);
    }

    if (!peerState.receivedChunks.has(piece.chunk.index)) {
      peerState.receivedChunks.add(piece.chunk.index);
      peerState.have[piece.chunk.index] = true;
      if (aggregate.pendingPieces.length < TOTAL_PROOF_CHUNKS) {
        aggregate.pendingPieces.push({piece, from});
      }
    }
    return {verdict: "accept", gainedPieces: false, senderMetadata: this.peerMetadataOf(peerState)};
  };

  onMetadata = (evt: {from: PeerId; objectId: Uint8Array; metadata: Uint8Array}): "track" | "ignore" => {
    let id: pq.AggregateId;
    try {
      id = ssz.pq.AggregateId.deserialize(evt.objectId);
    } catch (_e) {
      return "ignore";
    }

    if (!this.isTrackableSlot(id.slot)) {
      return "ignore";
    }

    const key = keyOfBytes(evt.objectId);
    if (!this.tracked.has(key) && this.holdsOtherHeaderFor(id)) {
      return "ignore";
    }

    this.getOrCreateTracked(key, id);
    return "track";
  };

  private processChunk(aggregate: TrackedAggregate, chunk: pq.ProofChunk, from: string): ChunkOutcome {
    const header = requireHeader(aggregate);
    if (!verifyProofChunkInclusionProof(chunk, header.message.proofChunksRoot)) {
      return "invalid";
    }
    if (aggregate.chunks[chunk.index] !== null) {
      return "duplicate";
    }

    aggregate.chunks[chunk.index] = chunk;
    aggregate.chunkCount++;
    aggregate.announceDirty = true;
    if (aggregate.firstChunkValidAtMs === null) {
      aggregate.firstChunkValidAtMs = Date.now();
    }

    if (aggregate.chunkCount === TOTAL_PROOF_CHUNKS && !aggregate.completed) {
      aggregate.completed = true;
      const proof = proofFromChunks(aggregate.chunks.map((held) => (held as pq.ProofChunk).chunk));
      if (proof === null) {
        aggregate.invalid = true;
      } else {
        this.logger.debug("Aggregate proof complete", {key: keyOf(aggregate.id), slot: aggregate.id.slot});
        this.callbacks.onCompleted(keyOf(aggregate.id), ssz.pq.SignedAggregateHeader.serialize(header), proof, from);
        this.callbacks.advertise(aggregate.objectId, Number.POSITIVE_INFINITY);
      }
    }

    if (this.inPushPhase(aggregate)) {
      this.callbacks.publish(aggregate.objectId);
    }
    return "gained";
  }

  private onTick(): void {
    const nowMs = Date.now();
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
        this.tracked.delete(key);
        this.callbacks.forget(aggregate.objectId);
        continue;
      }
      if (aggregate.invalid) {
        continue;
      }
      if (aggregate.announceDirty && nowMs >= aggregate.announceAtMs && aggregate.headerStatus === "valid") {
        aggregate.announceDirty = false;
        aggregate.announceAtMs = nowMs + ANNOUNCE_INTERVAL_MS;
        this.callbacks.advertise(aggregate.objectId);
      }
      if (!aggregate.completed && nowMs >= aggregate.requestAtMs) {
        aggregate.requestAtMs = nowMs + requestRefreshMs();
        this.callbacks.advertise(aggregate.objectId);
      }
    }
  }

  private selectChunkFor(aggregate: TrackedAggregate, peerState: PeerAggregateState): number | null {
    for (let index = 0; index < TOTAL_PROOF_CHUNKS; index++) {
      if (peerState.request[index] && aggregate.chunks[index] !== null && !peerState.sentChunks.has(index)) {
        return index;
      }
    }

    if (!this.inPushPhase(aggregate)) {
      return null;
    }
    for (let index = 0; index < TOTAL_PROOF_CHUNKS; index++) {
      if (aggregate.chunks[index] !== null && !peerState.have[index] && !peerState.sentChunks.has(index)) {
        return index;
      }
    }
    return null;
  }

  private inPushPhase(aggregate: TrackedAggregate): boolean {
    if (aggregate.publishedLocally) {
      return true;
    }
    return aggregate.firstChunkValidAtMs !== null && Date.now() - aggregate.firstChunkValidAtMs < PUSH_PHASE_MS;
  }

  private peerMetadataOf(peerState: PeerAggregateState): Uint8Array {
    return ssz.pq.ProofChunkMetadata.serialize({
      have: BitArray.fromBoolArray(peerState.have),
      request: BitArray.fromBoolArray(peerState.request),
    });
  }

  private getOrCreateTracked(key: AggregateKey, id: pq.AggregateId): TrackedAggregate {
    let aggregate = this.tracked.get(key);
    if (aggregate == null) {
      aggregate = {
        id,
        objectId: ssz.pq.AggregateId.serialize(id),
        signedHeader: null,
        headerStatus: "none",
        chunks: Array.from({length: TOTAL_PROOF_CHUNKS}, () => null),
        chunkCount: 0,
        peers: new Map(),
        pendingPieces: [],
        firstChunkValidAtMs: null,
        publishedLocally: false,
        completed: false,
        invalid: false,
        announceDirty: false,
        announceAtMs: 0,
        requestAtMs: Date.now() + REQUEST_DELAY_MS,
        expiresAtMs: this.trackingEndMs(id.slot),
      };
      this.tracked.set(key, aggregate);
    }
    return aggregate;
  }

  private getOrCreatePeerState(aggregate: TrackedAggregate, peer: string): PeerAggregateState {
    let state = aggregate.peers.get(peer);
    if (state == null) {
      state = {
        have: Array.from({length: TOTAL_PROOF_CHUNKS}, () => false),
        sentChunks: new Set(),
        sentHeader: false,
        receivedChunks: new Set(),
        request: Array.from({length: TOTAL_PROOF_CHUNKS}, () => false),
      };
      aggregate.peers.set(peer, state);
    }
    return state;
  }

  /** A node holds the header of at most one aggregate per slot and aggregator: the first valid one */
  private holdsOtherHeaderFor(id: pq.AggregateId): boolean {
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

function aggregateIdOf(signedHeader: pq.SignedAggregateHeader): pq.AggregateId {
  return {
    slot: signedHeader.message.aggregate.data.slot,
    aggregatorIndex: signedHeader.message.aggregatorIndex,
    headerRoot: ssz.pq.AggregateHeader.hashTreeRoot(signedHeader.message),
  };
}

function requireHeader(aggregate: TrackedAggregate): pq.SignedAggregateHeader {
  const header = aggregate.signedHeader;
  if (header == null) {
    throw Error("Tracked aggregate has no header");
  }
  return header;
}

export function keyOf(id: pq.AggregateId): AggregateKey {
  return toRootHex(ssz.pq.AggregateId.hashTreeRoot(id));
}

function keyOfBytes(objectId: Uint8Array): AggregateKey {
  return toRootHex(ssz.pq.AggregateId.hashTreeRoot(ssz.pq.AggregateId.deserialize(objectId)));
}

/**
 * Merges a peer's advertised metadata into its tracked state. `have` only ever grows; a peer whose
 * advertisement regresses its `have`, requests chunks it claims to hold, or does not decode is a
 * protocol violation.
 */
function applyRemoteMetadata(peerState: PeerAggregateState, metadata: Uint8Array): "ok" | "violation" {
  let decoded: pq.ProofChunkMetadata;
  try {
    decoded = ssz.pq.ProofChunkMetadata.deserialize(metadata);
  } catch (_e) {
    return "violation";
  }

  let violation = false;
  for (let index = 0; index < TOTAL_PROOF_CHUNKS; index++) {
    const has = decoded.have.get(index);
    const requests = decoded.request.get(index);
    if (peerState.have[index] && !has) {
      violation = true;
    }
    if (requests && (has || peerState.receivedChunks.has(index))) {
      violation = true;
    }
    if (has) {
      peerState.have[index] = true;
    }
    peerState.request[index] = requests && !peerState.have[index];
  }
  return violation ? "violation" : "ok";
}

function compressPiece(data: Uint8Array): Uint8Array {
  const compressed = Buffer.alloc(snappyWasm.max_compress_len(data.length));
  const length = encoder.compress_into(data, compressed);
  return compressed.subarray(0, length);
}

function decompressPiece(data: Uint8Array): pq.AggregatePiece {
  const uncompressedLength = snappyWasm.decompress_len(data);
  if (uncompressedLength > maxPieceLength()) {
    throw Error(`Piece decompresses to ${uncompressedLength} bytes, more than the largest valid piece`);
  }
  if (data.length > snappyWasm.max_compress_len(uncompressedLength)) {
    throw Error(`Compressed piece of ${data.length} bytes is longer than its worst case compression`);
  }
  const uncompressed = Buffer.alloc(uncompressedLength);
  decoder.decompress_into(data, uncompressed);
  return ssz.pq.AggregatePiece.deserialize(uncompressed);
}
