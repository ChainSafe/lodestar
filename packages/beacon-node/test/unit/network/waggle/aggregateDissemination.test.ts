import {createHash} from "node:crypto";
import {generateKeyPair} from "@libp2p/crypto/keys";
import type {PeerId} from "@libp2p/interface";
import {peerIdFromPrivateKey} from "@libp2p/peer-id";
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from "vitest";
import snappyWasm from "@chainsafe/snappy-wasm";
import {BitArray} from "@chainsafe/ssz";
import {createBeaconConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {PROOF_CHUNK_INCLUSION_PROOF_DEPTH, TOTAL_PROOF_CHUNKS} from "@lodestar/params";
import {buildProofChunks} from "@lodestar/state-transition";
import {izar, ssz} from "@lodestar/types";
import {WAGGLE_PIECE_MISSING, WaggleCompletedTelemetry} from "../../../../src/chain/pq/telemetry/types.js";
import {
  ANNOUNCE_INTERVAL_MS,
  ANNOUNCE_PEERS,
  AggregateDissemination,
  AggregateDisseminationCallbacks,
  AggregateIncompleteNotification,
  MAX_PUSH_SHARE,
  PUSH_PEERS,
  REQUEST_DELAY_MS,
  TICK_INTERVAL_MS,
  aggregateKeyOf,
  requestRefreshMs,
} from "../../../../src/network/waggle/aggregateDissemination.js";
import {ClockStatic} from "../../../utils/clock.js";

const SLOT = 10;
// ClockStatic has six second slots from a genesis at zero
const SLOT_START_MS = SLOT * 6000;

const snappyDecoder = new snappyWasm.Decoder();

function decodePiece(pieces: Uint8Array): izar.AggregatePiece {
  const uncompressed = Buffer.alloc(snappyWasm.decompress_len(pieces));
  snappyDecoder.decompress_into(pieces, uncompressed);
  return ssz.izar.AggregatePiece.deserialize(uncompressed);
}

function decodeMetadata(metadata: Uint8Array | undefined): {have: number[]; request: number[]} {
  if (metadata === undefined) {
    return {have: [], request: []};
  }
  const {have, request} = ssz.izar.ProofChunkMetadata.deserialize(metadata);
  return {have: have.getTrueBitIndexes(), request: request.getTrueBitIndexes()};
}

function encodeMetadata(have: number[], request: number[] = []): Uint8Array {
  const haveBits = BitArray.fromBitLen(TOTAL_PROOF_CHUNKS);
  const requestBits = BitArray.fromBitLen(TOTAL_PROOF_CHUNKS);
  for (const index of have) haveBits.set(index, true);
  for (const index of request) requestBits.set(index, true);
  return ssz.izar.ProofChunkMetadata.serialize({have: haveBits, request: requestBits});
}

const allChunks = Array.from({length: TOTAL_PROOF_CHUNKS}, (_, index) => index);

/** The peers every node of a test is told are subscribed, unless the test sets its own */
let subscribedPeers: string[] = [];

type Node = {
  engine: AggregateDissemination;
  callbacks: {
    validateHeader: ReturnType<typeof vi.fn>;
    onCompleted: ReturnType<typeof vi.fn>;
    onIncomplete: ReturnType<typeof vi.fn>;
    push: ReturnType<typeof vi.fn>;
    advertise: ReturnType<typeof vi.fn>;
    forget: ReturnType<typeof vi.fn>;
    peerCount: ReturnType<typeof vi.fn>;
    peers: ReturnType<typeof vi.fn>;
    penalize: ReturnType<typeof vi.fn>;
  };
  /** Applies the header verdicts asked for, which the beacon node gives asynchronously */
  validateHeaders: (verdict?: {valid: boolean; reject: boolean}) => void;
  completed: Uint8Array[];
  completedTelemetry: Array<WaggleCompletedTelemetry | undefined>;
  incomplete: AggregateIncompleteNotification[];
};

function createNode(telemetryEnabled = false): Node {
  const config = createBeaconConfig({}, Buffer.alloc(32));
  const pendingVerdicts: string[] = [];
  const completed: Uint8Array[] = [];
  const completedTelemetry: Array<WaggleCompletedTelemetry | undefined> = [];
  const incomplete: AggregateIncompleteNotification[] = [];
  const callbacks = {
    validateHeader: vi.fn((key: string) => {
      pendingVerdicts.push(key);
    }),
    onCompleted: vi.fn(
      (
        _key: string,
        _headerBytes: Uint8Array,
        proofBytes: Uint8Array,
        _from: string,
        telemetry?: WaggleCompletedTelemetry
      ) => {
        completed.push(proofBytes);
        completedTelemetry.push(telemetry);
      }
    ),
    onIncomplete: vi.fn((event: AggregateIncompleteNotification) => {
      incomplete.push(event);
    }),
    push: vi.fn(),
    advertise: vi.fn(),
    forget: vi.fn(),
    peerCount: vi.fn(() => 4),
    peers: vi.fn(() => subscribedPeers),
    penalize: vi.fn(),
  };
  const engine = new AggregateDissemination(
    config,
    new ClockStatic(SLOT),
    testLogger(),
    callbacks as AggregateDisseminationCallbacks,
    telemetryEnabled
  );
  engine.start();
  return {
    engine,
    callbacks,
    completed,
    completedTelemetry,
    incomplete,
    validateHeaders: (verdict = {valid: true, reject: false}) => {
      for (const key of pendingVerdicts.splice(0)) {
        engine.onHeaderVerdict(key, verdict);
      }
    },
  };
}

describe("network / waggle / AggregateDissemination", () => {
  const proof = Uint8Array.from({length: 200_000}, (_, i) => i % 251);
  const signedHeader = ssz.izar.SignedAggregateHeader.defaultValue();
  signedHeader.message.aggregatorIndex = 7;
  signedHeader.message.aggregate.data.slot = SLOT;
  signedHeader.message.proofChunksRoot = buildProofChunks(proof).proofChunksRoot;
  const objectId = ssz.izar.AggregateId.serialize({
    slot: SLOT,
    aggregatorIndex: 7,
    headerRoot: ssz.izar.AggregateHeader.hashTreeRoot(signedHeader.message),
  });

  let peers: PeerId[];
  const nodes: Node[] = [];

  function node(telemetryEnabled = false): Node {
    const created = createNode(telemetryEnabled);
    nodes.push(created);
    return created;
  }

  beforeAll(async () => {
    peers = await Promise.all(
      Array.from({length: 4}, async () => peerIdFromPrivateKey(await generateKeyPair("secp256k1")))
    );
    subscribedPeers = peers.map((peer) => peer.toString());
  });

  beforeEach(() => {
    vi.useFakeTimers({now: SLOT_START_MS + 1000});
  });

  afterEach(() => {
    for (const created of nodes.splice(0)) {
      created.engine.stop();
    }
    vi.useRealTimers();
  });

  it("the aggregator pushes every chunk to PUSH_PEERS peers and the header once per peer", () => {
    const origin = node();
    origin.engine.publishLocalAggregate(signedHeader, proof);
    expect(origin.callbacks.push).toHaveBeenCalledOnce();

    const pushes = new Array<number>(TOTAL_PROOF_CHUNKS).fill(0);
    const targets = peers.slice(0, 3);
    for (const peer of targets) {
      let first = true;
      for (;;) {
        const sent = origin.engine.getPieces(objectId, undefined, peer);
        if (sent === undefined) break;
        const piece = decodePiece(sent.pieces);
        expect(piece.signedHeader.length, "the header goes with the first chunk only").toBe(first ? 1 : 0);
        pushes[piece.chunk.index]++;
        first = false;
      }
    }

    for (const [index, count] of pushes.entries()) {
      expect(count, `pushes of chunk ${index}`).toBe(PUSH_PEERS);
    }
    expect(decodeMetadata(origin.engine.getMetadata(objectId, peers[3]))).toEqual({have: allChunks, request: []});
  });

  it("a peer is pushed at most MAX_PUSH_SHARE times its even share and still gets the chunk it asks for", () => {
    const peerCount = 32;
    const origin = node();
    origin.callbacks.peerCount.mockReturnValue(peerCount);
    origin.engine.publishLocalAggregate(signedHeader, proof);
    const [peer, other] = peers;

    const pushed: number[] = [];
    for (;;) {
      const sent = origin.engine.getPieces(objectId, undefined, peer);
      if (sent === undefined) break;
      pushed.push(decodePiece(sent.pieces).chunk.index);
    }
    expect(pushed).toHaveLength((TOTAL_PROOF_CHUNKS * PUSH_PEERS * MAX_PUSH_SHARE) / peerCount);
    expect(origin.engine.getPieces(objectId, undefined, other), "another peer is still pushed chunks").toBeDefined();

    const asked = allChunks.find((index) => !pushed.includes(index)) as number;
    expect(origin.engine.onPeerMetadata({from: peer, objectId, metadata: encodeMetadata(pushed, [asked])})).toBe(
      "track"
    );
    const served = origin.engine.getPieces(objectId, undefined, peer);
    expect(decodePiece((served as {pieces: Uint8Array}).pieces).chunk.index).toBe(asked);
  });

  it("a node that pushes nothing serves the chunk it is asked for", () => {
    const origin = node();
    origin.engine.publishLocalAggregate(signedHeader, proof);
    const [peer] = peers;
    while (origin.engine.getPieces(objectId, undefined, peer) !== undefined) {
      // exhaust what is pushed
    }
    for (const other of peers.slice(1, 3)) {
      while (origin.engine.getPieces(objectId, undefined, other) !== undefined) {
        // exhaust what is pushed
      }
    }

    const asker = peers[3];
    expect(origin.engine.getPieces(objectId, undefined, asker)).toBeUndefined();
    expect(origin.engine.onPeerMetadata({from: asker, objectId, metadata: encodeMetadata([], [42])})).toBe("track");
    const served = origin.engine.getPieces(objectId, undefined, asker);
    expect(served).toBeDefined();
    const piece = decodePiece((served as {pieces: Uint8Array}).pieces);
    expect(piece.chunk.index).toBe(42);
    expect(piece.signedHeader.length).toBe(1);
    expect(origin.engine.getPieces(objectId, undefined, asker)).toBeUndefined();
  });

  it("a receiver asks a peer for one chunk at a time and reassembles the proof", () => {
    const origin = node(true);
    const receiver = node(true);
    const [originPeer, receiverPeer, bystander] = peers;
    origin.engine.publishLocalAggregate(signedHeader, proof);

    const announcement = origin.engine.getMetadata(objectId, receiverPeer) as Uint8Array;
    expect(receiver.engine.onMetadata({from: originPeer, objectId, metadata: announcement})).toBe("track");
    expect(receiver.engine.onPeerMetadata({from: originPeer, objectId, metadata: announcement})).toBe("track");
    expect(
      decodeMetadata(receiver.engine.getMetadata(objectId, originPeer)).request.length,
      "outstanding requests before the delay"
    ).toBe(REQUEST_DELAY_MS > 0 ? 0 : 1);

    vi.advanceTimersByTime(REQUEST_DELAY_MS + TICK_INTERVAL_MS);

    for (let step = 0; step < TOTAL_PROOF_CHUNKS && receiver.completed.length === 0; step++) {
      const asked = decodeMetadata(receiver.engine.getMetadata(objectId, originPeer));
      expect(asked.request.length, `outstanding requests at step ${step}`).toBe(1);

      expect(
        origin.engine.onPeerMetadata({
          from: receiverPeer,
          objectId,
          metadata: receiver.engine.getMetadata(objectId, originPeer) as Uint8Array,
        })
      ).toBe("track");
      const served = origin.engine.getPieces(objectId, undefined, receiverPeer) as {pieces: Uint8Array};
      expect(decodePiece(served.pieces).chunk.index, `chunk served at step ${step}`).toBe(asked.request[0]);

      const result = receiver.engine.onPieces({from: originPeer, objectId, pieces: served.pieces});
      expect(result.verdict, `verdict at step ${step}`).toBe("accept");
      receiver.validateHeaders();
      // The round that follows completion is the one that tells the bystander below
      if (receiver.completed.length === 0) {
        vi.advanceTimersByTime(TICK_INTERVAL_MS);
      }
    }

    expect(receiver.completed.length).toBe(1);
    expect(Buffer.from(receiver.completed[0]).equals(Buffer.from(proof))).toBe(true);
    expect(receiver.callbacks.penalize).not.toHaveBeenCalled();
    expect(decodeMetadata(receiver.engine.getMetadata(objectId, bystander))).toEqual({have: allChunks, request: []});
    expect(receiver.engine.getMetadata(objectId, originPeer)).toBeUndefined();

    const telemetry = receiver.completedTelemetry[0];
    expect(telemetry).toBeDefined();
    expect(telemetry?.id).toEqual(ssz.izar.AggregateId.deserialize(objectId));
    expect(telemetry?.progress?.headerReady).not.toBeNull();
    expect(telemetry?.progress?.firstValidPiece).not.toBeNull();
    const offsets = telemetry?.progress?.pieceOffsetsUs ?? [];
    expect(offsets).toHaveLength(TOTAL_PROOF_CHUNKS);
    expect(offsets.every((v) => v < WAGGLE_PIECE_MISSING)).toBe(true);
    expect(Math.min(...offsets)).toBe(0);
    const expectedMax = Number(
      ((telemetry?.reconstructionReady.monoNs ?? 0n) - (telemetry?.progress?.firstValidPiece?.monoNs ?? 0n)) / 1000n
    );
    expect(Math.max(...offsets)).toBe(expectedMax);

    // Expiring after completion or origin publish does not emit incomplete
    vi.advanceTimersByTime(60_000);
    expect(receiver.incomplete).toHaveLength(0);
    expect(origin.incomplete).toHaveLength(0);
  });

  it("an expired aggregate is forgotten by the key its header was validated under", () => {
    const origin = node();
    const receiver = node();
    const [originPeer, receiverPeer] = peers;
    origin.engine.publishLocalAggregate(signedHeader, proof);

    const announcement = origin.engine.getMetadata(objectId, receiverPeer) as Uint8Array;
    receiver.engine.onMetadata({from: originPeer, objectId, metadata: announcement});
    receiver.engine.onPeerMetadata({from: originPeer, objectId, metadata: announcement});
    vi.advanceTimersByTime(REQUEST_DELAY_MS + TICK_INTERVAL_MS);
    origin.engine.onPeerMetadata({
      from: receiverPeer,
      objectId,
      metadata: receiver.engine.getMetadata(objectId, originPeer) as Uint8Array,
    });
    const served = origin.engine.getPieces(objectId, undefined, receiverPeer) as {pieces: Uint8Array};
    receiver.engine.onPieces({from: originPeer, objectId, pieces: served.pieces});
    expect(receiver.callbacks.validateHeader).toHaveBeenCalledOnce();
    const [[validatedKey]] = receiver.callbacks.validateHeader.mock.calls;

    vi.advanceTimersByTime(60_000);
    expect(receiver.callbacks.forget).toHaveBeenCalledOnce();
    const [[forgottenObjectId]] = receiver.callbacks.forget.mock.calls;
    // Eth2Waggle drops the engine of the aggregate from its lookup by this key
    expect(aggregateKeyOf(forgottenObjectId)).toBe(validatedKey);
  });

  it("two peers that announced the same chunks are asked for different ones", () => {
    const receiver = node();
    const [first, second] = peers;
    const announcement = encodeMetadata(allChunks);
    expect(receiver.engine.onMetadata({from: first, objectId, metadata: announcement})).toBe("track");
    receiver.engine.onPeerMetadata({from: first, objectId, metadata: announcement});
    receiver.engine.onPeerMetadata({from: second, objectId, metadata: announcement});

    vi.advanceTimersByTime(REQUEST_DELAY_MS + TICK_INTERVAL_MS);

    const askedFirst = decodeMetadata(receiver.engine.getMetadata(objectId, first)).request;
    const askedSecond = decodeMetadata(receiver.engine.getMetadata(objectId, second)).request;
    expect(askedFirst.length).toBe(1);
    expect(askedSecond.length).toBe(1);
    expect(askedFirst[0]).not.toBe(askedSecond[0]);
    expect(receiver.callbacks.advertise).toHaveBeenCalled();
  });

  it("a chunk a peer does not send in time is asked of another peer that announced it", () => {
    const receiver = node();
    const [slow, other] = peers;
    receiver.engine.onMetadata({from: slow, objectId, metadata: encodeMetadata([3])});
    receiver.engine.onPeerMetadata({from: slow, objectId, metadata: encodeMetadata([3])});
    receiver.engine.onPeerMetadata({from: other, objectId, metadata: encodeMetadata([3])});

    vi.advanceTimersByTime(REQUEST_DELAY_MS + TICK_INTERVAL_MS);
    expect(decodeMetadata(receiver.engine.getMetadata(objectId, slow)).request).toEqual([3]);
    expect(decodeMetadata(receiver.engine.getMetadata(objectId, other)).request).toEqual([]);

    vi.advanceTimersByTime(requestRefreshMs() + TICK_INTERVAL_MS);
    expect(decodeMetadata(receiver.engine.getMetadata(objectId, slow)).request).toEqual([]);
    expect(decodeMetadata(receiver.engine.getMetadata(objectId, other)).request).toEqual([3]);
  });

  it("chunks held are announced once per interval, not once per chunk", () => {
    const origin = node();
    const receiver = node();
    const [originPeer, receiverPeer, bystander] = peers;
    origin.engine.publishLocalAggregate(signedHeader, proof);

    for (let count = 0; count < 3; count++) {
      const sent = origin.engine.getPieces(objectId, undefined, receiverPeer) as {pieces: Uint8Array};
      receiver.engine.onPieces({from: originPeer, objectId, pieces: sent.pieces});
      receiver.validateHeaders();
    }
    expect(receiver.engine.getMetadata(objectId, bystander), "before the interval").toBeUndefined();

    vi.advanceTimersByTime(ANNOUNCE_INTERVAL_MS);
    expect(decodeMetadata(receiver.engine.getMetadata(objectId, bystander)).have.length).toBe(3);
  });

  it("an aggregate is announced to ANNOUNCE_PEERS peers per round, each peer once", async () => {
    const subscribers = await Promise.all(
      Array.from({length: 2 * ANNOUNCE_PEERS + 2}, async () => peerIdFromPrivateKey(await generateKeyPair("secp256k1")))
    );
    const origin = node();
    origin.callbacks.peers.mockReturnValue(subscribers.map((peer) => peer.toString()));
    origin.engine.publishLocalAggregate(signedHeader, proof);

    const told = new Set<string>();
    for (const [round, expected] of [ANNOUNCE_PEERS, ANNOUNCE_PEERS, 2, 0].entries()) {
      const toldNow = subscribers.filter((peer) => origin.engine.getMetadata(objectId, peer) !== undefined);
      expect(toldNow, `peers told in round ${round}`).toHaveLength(expected);
      for (const peer of toldNow) {
        expect(told.has(peer.toString()), `peer told again in round ${round}`).toBe(false);
        told.add(peer.toString());
      }
      vi.advanceTimersByTime(ANNOUNCE_INTERVAL_MS);
    }
    expect(told.size).toBe(subscribers.length);
  });

  it("nothing is announced to a peer known to hold every chunk of the aggregate", () => {
    const origin = node();
    origin.engine.publishLocalAggregate(signedHeader, proof);
    const [holding, behind, unknown] = peers;

    origin.engine.onPeerMetadata({from: holding, objectId, metadata: encodeMetadata(allChunks)});
    origin.engine.onPeerMetadata({from: behind, objectId, metadata: encodeMetadata([0, 1])});

    expect(origin.engine.getMetadata(objectId, holding)).toBeUndefined();
    expect(decodeMetadata(origin.engine.getMetadata(objectId, behind)).have).toEqual(allChunks);
    expect(decodeMetadata(origin.engine.getMetadata(objectId, unknown)).have).toEqual(allChunks);
  });

  it("a peer that holds the same chunks as this node and no more is still told", () => {
    const origin = node();
    const receiver = node();
    const [originPeer, receiverPeer, sameChunks] = peers;
    origin.engine.publishLocalAggregate(signedHeader, proof);

    const sent = origin.engine.getPieces(objectId, undefined, receiverPeer) as {pieces: Uint8Array};
    receiver.engine.onPieces({from: originPeer, objectId, pieces: sent.pieces});
    receiver.validateHeaders();
    const held = [decodePiece(sent.pieces).chunk.index];
    receiver.engine.onPeerMetadata({from: sameChunks, objectId, metadata: encodeMetadata(held)});
    vi.advanceTimersByTime(ANNOUNCE_INTERVAL_MS);

    expect(decodeMetadata(receiver.engine.getMetadata(objectId, sameChunks))).toEqual({have: held, request: []});
  });

  it("a chunk only this node sent the peer does not enable omission until the peer confirms it", () => {
    const origin = node();
    origin.engine.publishLocalAggregate(signedHeader, proof);
    const [peer] = peers;
    const allButOne = allChunks.filter((index) => index !== 5);

    origin.engine.onPeerMetadata({from: peer, objectId, metadata: encodeMetadata(allButOne)});
    const served = origin.engine.getPieces(objectId, undefined, peer);
    expect(decodePiece((served as {pieces: Uint8Array}).pieces).chunk.index).toBe(5);
    expect(origin.engine.getMetadata(objectId, peer)).toBeDefined();

    origin.engine.onPeerMetadata({from: peer, objectId, metadata: encodeMetadata(allChunks)});
    expect(origin.engine.getMetadata(objectId, peer)).toBeUndefined();
  });

  it("a pending request keeps metadata flowing to a peer that holds everything", () => {
    const receiver = node();
    const [originPeer] = peers;

    const announcement = encodeMetadata(allChunks);
    expect(receiver.engine.onMetadata({from: originPeer, objectId, metadata: announcement})).toBe("track");
    expect(receiver.engine.onPeerMetadata({from: originPeer, objectId, metadata: announcement})).toBe("track");
    vi.advanceTimersByTime(REQUEST_DELAY_MS + TICK_INTERVAL_MS);

    expect(decodeMetadata(receiver.engine.getMetadata(objectId, originPeer)).request.length).toBe(1);
  });

  it("a peer whose have shrinks or that asks for a chunk it announced breaks the rules", () => {
    const origin = node();
    const [peer, other] = peers;
    origin.engine.publishLocalAggregate(signedHeader, proof);

    expect(origin.engine.onPeerMetadata({from: peer, objectId, metadata: encodeMetadata([0, 1])})).toBe("track");
    expect(origin.engine.onPeerMetadata({from: peer, objectId, metadata: encodeMetadata([0])})).toBe("reject");
    expect(origin.engine.onPeerMetadata({from: other, objectId, metadata: encodeMetadata([5], [5])})).toBe("reject");
  });

  it("a peer that has not announced a chunk pushed to it breaks no rule", () => {
    const origin = node();
    const [peer] = peers;
    origin.engine.publishLocalAggregate(signedHeader, proof);

    const pushed = decodePiece((origin.engine.getPieces(objectId, undefined, peer) as {pieces: Uint8Array}).pieces);
    const notYetSeen = encodeMetadata([], [pushed.chunk.index === 0 ? 1 : 0]);
    expect(origin.engine.onPeerMetadata({from: peer, objectId, metadata: notYetSeen})).toBe("track");
  });

  it("a chunk that does not belong to the proof is rejected and its sender penalized", () => {
    const origin = node();
    const receiver = node();
    const [originPeer, receiverPeer] = peers;
    origin.engine.publishLocalAggregate(signedHeader, proof);

    const first = origin.engine.getPieces(objectId, undefined, receiverPeer) as {pieces: Uint8Array};
    receiver.engine.onPieces({from: originPeer, objectId, pieces: first.pieces});
    receiver.validateHeaders();

    const second = decodePiece(
      (origin.engine.getPieces(objectId, undefined, receiverPeer) as {pieces: Uint8Array}).pieces
    );
    second.chunk.chunk = Uint8Array.from(second.chunk.chunk, (byte) => byte ^ 1);
    const tampered = ssz.izar.AggregatePiece.serialize(second);
    const compressed = Buffer.alloc(snappyWasm.max_compress_len(tampered.length));
    const length = new snappyWasm.Encoder().compress_into(tampered, compressed);

    const result = receiver.engine.onPieces({from: originPeer, objectId, pieces: compressed.subarray(0, length)});
    expect(result.verdict).toBe("reject");
    expect(receiver.callbacks.penalize).toHaveBeenCalledWith(originPeer.toString(), "invalid_proof_chunk");
  });

  it("an object ID that is no aggregate ID matches nothing and its pieces are rejected", () => {
    const origin = node();
    const [peer] = peers;
    origin.engine.publishLocalAggregate(signedHeader, proof);
    const malformed = objectId.subarray(0, objectId.length - 1);

    expect(origin.engine.getMetadata(malformed, peer)).toBeUndefined();
    expect(origin.engine.getPieces(malformed, undefined, peer)).toBeUndefined();
    expect(origin.engine.onPeerMetadata({from: peer, objectId: malformed, metadata: encodeMetadata([0])})).toBe(
      "ignore"
    );
    expect(origin.engine.onMetadata({from: peer, objectId: malformed, metadata: encodeMetadata([0])})).toBe("ignore");
    expect(origin.engine.onPieces({from: peer, objectId: malformed, pieces: new Uint8Array(8)}).verdict).toBe("reject");
  });

  it("reports incomplete receive on expiry", () => {
    const origin = node(true);
    const receiver = node(true);
    const [originPeer, receiverPeer] = peers;
    origin.engine.publishLocalAggregate(signedHeader, proof);

    const first = origin.engine.getPieces(objectId, undefined, receiverPeer) as {pieces: Uint8Array};
    receiver.engine.onPieces({from: originPeer, objectId, pieces: first.pieces});
    receiver.validateHeaders();
    vi.advanceTimersByTime(60_000);
    expect(receiver.incomplete).toHaveLength(1);
    expect(receiver.incomplete[0]).toMatchObject({
      id: {slot: SLOT, aggregatorIndex: 7},
      outcome: "expired",
      reason: "timeout",
      reconstructionReady: null,
    });
    expect(receiver.incomplete[0].progress?.pieceOffsetsUs.filter((v) => v !== WAGGLE_PIECE_MISSING)).toHaveLength(1);
  });

  it("waggle is told to forget an aggregate that pieces or metadata arrive for after tracking ended", () => {
    const origin = node();
    const receiver = node();
    const [originPeer, receiverPeer] = peers;
    origin.engine.publishLocalAggregate(signedHeader, proof);

    const first = origin.engine.getPieces(objectId, undefined, receiverPeer) as {pieces: Uint8Array};
    const late = origin.engine.getPieces(objectId, undefined, receiverPeer) as {pieces: Uint8Array};
    receiver.engine.onPieces({from: originPeer, objectId, pieces: first.pieces});
    receiver.validateHeaders();
    expect(receiver.engine.onPeerMetadata({from: originPeer, objectId, metadata: encodeMetadata([0])})).toBe("track");
    expect(receiver.callbacks.forget).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60_000);
    expect(receiver.callbacks.forget).toHaveBeenCalledTimes(1);

    expect(receiver.engine.onPieces({from: originPeer, objectId, pieces: late.pieces}).verdict).toBe("ignore");
    expect(receiver.callbacks.forget).toHaveBeenCalledTimes(2);
    expect(receiver.engine.onPeerMetadata({from: originPeer, objectId, metadata: encodeMetadata([0, 1])})).toBe(
      "ignore"
    );
    expect(receiver.callbacks.forget).toHaveBeenCalledTimes(3);
    expect(receiver.callbacks.forget).toHaveBeenLastCalledWith(objectId);
  });

  it("cancels an open receive when the same aggregate is published locally", () => {
    const origin = node(true);
    const receiver = node(true);
    const [originPeer, receiverPeer] = peers;
    origin.engine.publishLocalAggregate(signedHeader, proof);

    const first = origin.engine.getPieces(objectId, undefined, receiverPeer) as {pieces: Uint8Array};
    receiver.engine.onPieces({from: originPeer, objectId, pieces: first.pieces});
    receiver.validateHeaders();
    receiver.engine.publishLocalAggregate(signedHeader, proof);
    expect(receiver.incomplete).toHaveLength(1);
    expect(receiver.incomplete[0]).toMatchObject({
      outcome: "cancelled",
      reason: "cancelled",
      reconstructionReady: null,
    });

    vi.advanceTimersByTime(60_000);
    expect(receiver.incomplete).toHaveLength(1);
    expect(receiver.completed).toHaveLength(0);
  });

  it("cancels an open receive when the engine stops", () => {
    const origin = node(true);
    const receiver = node(true);
    const [originPeer, receiverPeer] = peers;
    origin.engine.publishLocalAggregate(signedHeader, proof);

    const first = origin.engine.getPieces(objectId, undefined, receiverPeer) as {pieces: Uint8Array};
    receiver.engine.onPieces({from: originPeer, objectId, pieces: first.pieces});
    receiver.validateHeaders();
    receiver.engine.stop();
    origin.engine.stop();
    expect(receiver.incomplete).toHaveLength(1);
    expect(receiver.incomplete[0]).toMatchObject({
      outcome: "cancelled",
      reason: "cancelled",
      reconstructionReady: null,
    });
    expect(origin.incomplete).toHaveLength(0);
  });

  it("reports incomplete receive once on rejected header and on competing header drop", () => {
    const origin = node(true);
    const [originPeer, receiverPeer] = peers;
    origin.engine.publishLocalAggregate(signedHeader, proof);
    const first = origin.engine.getPieces(objectId, undefined, receiverPeer) as {pieces: Uint8Array};

    // 1. Rejected header reports failed/invalid once (not again on expiry)
    const receiver = node(true);
    receiver.engine.onPieces({from: originPeer, objectId, pieces: first.pieces});
    receiver.validateHeaders({valid: false, reject: true});
    expect(receiver.incomplete).toHaveLength(1);
    expect(receiver.incomplete[0]).toMatchObject({
      outcome: "failed",
      reason: "invalid",
      reconstructionReady: null,
    });

    // 2. Competing aggregate dropped when another header for the same (slot, aggregator) validates
    const competingHeader = ssz.izar.SignedAggregateHeader.clone(signedHeader);
    competingHeader.message.proofChunksRoot = Buffer.alloc(32, 0xee);
    const competingId = ssz.izar.AggregateId.serialize({
      slot: SLOT,
      aggregatorIndex: 7,
      headerRoot: ssz.izar.AggregateHeader.hashTreeRoot(competingHeader.message),
    });
    const receiver2 = node(true);
    receiver2.engine.onMetadata({from: originPeer, objectId: competingId, metadata: encodeMetadata([0])});
    receiver2.engine.onPieces({from: originPeer, objectId, pieces: first.pieces});
    receiver2.validateHeaders();
    expect(receiver2.incomplete).toHaveLength(1);
    expect(receiver2.incomplete[0]).toMatchObject({
      outcome: "cancelled",
      reason: "cancelled",
      reconstructionReady: null,
    });

    // Expiring after failed/invalid does not emit a duplicate incomplete record
    vi.advanceTimersByTime(60_000);
    expect(receiver.incomplete).toHaveLength(1);
  });

  it("reports failed/assembly_error with reconstruction readiness when proof reassembly fails", () => {
    const receiver = node(true);
    const [originPeer] = peers;
    // Non-canonical chunk lengths: chunk 0 has 1 byte, chunk 1 has 2 bytes, rest empty.
    // All 64 chunks verify against their Merkle root, but proofFromChunks rejects the non-canonical split.
    const rawChunks = Array.from({length: TOTAL_PROOF_CHUNKS}, (_, i) =>
      i === 0 ? Uint8Array.from([1]) : i === 1 ? Uint8Array.from([2, 3]) : new Uint8Array(0)
    );
    const sha256 = (bytes: Uint8Array): Uint8Array => Uint8Array.from(createHash("sha256").update(bytes).digest());
    const layers: Uint8Array[][] = [rawChunks.map(sha256)];
    for (let depth = 0; depth < PROOF_CHUNK_INCLUSION_PROOF_DEPTH; depth++) {
      const prev = layers[depth];
      const next: Uint8Array[] = [];
      for (let i = 0; i < prev.length; i += 2) {
        next.push(sha256(Buffer.concat([prev[i], prev[i + 1]])));
      }
      layers.push(next);
    }
    const badHeader = ssz.izar.SignedAggregateHeader.clone(signedHeader);
    badHeader.message.proofChunksRoot = layers[PROOF_CHUNK_INCLUSION_PROOF_DEPTH][0];
    const badObjectId = ssz.izar.AggregateId.serialize({
      slot: SLOT,
      aggregatorIndex: 7,
      headerRoot: ssz.izar.AggregateHeader.hashTreeRoot(badHeader.message),
    });

    const encoder = new snappyWasm.Encoder();
    for (let index = 0; index < TOTAL_PROOF_CHUNKS; index++) {
      const chunkInclusionProof = Array.from(
        {length: PROOF_CHUNK_INCLUSION_PROOF_DEPTH},
        (_, depth) => layers[depth][(index >> depth) ^ 1]
      );
      const pieceBytes = ssz.izar.AggregatePiece.serialize({
        signedHeader: index === 0 ? [badHeader] : [],
        chunk: {index, chunk: rawChunks[index], chunkInclusionProof},
      });
      const compressed = Buffer.alloc(snappyWasm.max_compress_len(pieceBytes.length));
      const len = encoder.compress_into(pieceBytes, compressed);
      receiver.engine.onPieces({from: originPeer, objectId: badObjectId, pieces: compressed.subarray(0, len)});
      if (index === 0) receiver.validateHeaders();
    }

    expect(receiver.completed).toHaveLength(0);
    expect(receiver.incomplete).toHaveLength(1);
    expect(receiver.incomplete[0]).toMatchObject({
      id: {slot: SLOT, aggregatorIndex: 7},
      outcome: "failed",
      reason: "assembly_error",
    });
    expect(receiver.incomplete[0].reconstructionReady).not.toBeNull();
    const offsets = receiver.incomplete[0].progress?.pieceOffsetsUs ?? [];
    expect(offsets).toHaveLength(TOTAL_PROOF_CHUNKS);
    expect(offsets.every((v) => v < WAGGLE_PIECE_MISSING)).toBe(true);
    const expectedMax = Number(
      ((receiver.incomplete[0].reconstructionReady?.monoNs ?? 0n) -
        (receiver.incomplete[0].progress?.firstValidPiece?.monoNs ?? 0n)) /
        1000n
    );
    expect(Math.max(...offsets)).toBe(expectedMax);

    // Expiring later does not emit a second incomplete record
    vi.advanceTimersByTime(60_000);
    expect(receiver.incomplete).toHaveLength(1);
  });
});
