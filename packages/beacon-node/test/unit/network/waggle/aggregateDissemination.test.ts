import {generateKeyPair} from "@libp2p/crypto/keys";
import type {PeerId} from "@libp2p/interface";
import {peerIdFromPrivateKey} from "@libp2p/peer-id";
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from "vitest";
import snappyWasm from "@chainsafe/snappy-wasm";
import {BitArray} from "@chainsafe/ssz";
import {createBeaconConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {TOTAL_PROOF_CHUNKS} from "@lodestar/params";
import {buildProofChunks} from "@lodestar/state-transition";
import {pq, ssz} from "@lodestar/types";
import {
  ANNOUNCE_INTERVAL_MS,
  AggregateDissemination,
  AggregateDisseminationCallbacks,
  PUSH_PEERS,
  REQUEST_DELAY_MS,
  TICK_INTERVAL_MS,
  requestRefreshMs,
} from "../../../../src/network/waggle/aggregateDissemination.js";
import {ClockStatic} from "../../../utils/clock.js";

const SLOT = 10;
// ClockStatic has six second slots from a genesis at zero
const SLOT_START_MS = SLOT * 6000;

const snappyDecoder = new snappyWasm.Decoder();

function decodePiece(pieces: Uint8Array): pq.AggregatePiece {
  const uncompressed = Buffer.alloc(snappyWasm.decompress_len(pieces));
  snappyDecoder.decompress_into(pieces, uncompressed);
  return ssz.pq.AggregatePiece.deserialize(uncompressed);
}

function decodeMetadata(metadata: Uint8Array | undefined): {have: number[]; request: number[]} {
  if (metadata === undefined) {
    return {have: [], request: []};
  }
  const {have, request} = ssz.pq.ProofChunkMetadata.deserialize(metadata);
  return {have: have.getTrueBitIndexes(), request: request.getTrueBitIndexes()};
}

function encodeMetadata(have: number[], request: number[] = []): Uint8Array {
  const haveBits = BitArray.fromBitLen(TOTAL_PROOF_CHUNKS);
  const requestBits = BitArray.fromBitLen(TOTAL_PROOF_CHUNKS);
  for (const index of have) haveBits.set(index, true);
  for (const index of request) requestBits.set(index, true);
  return ssz.pq.ProofChunkMetadata.serialize({have: haveBits, request: requestBits});
}

const allChunks = Array.from({length: TOTAL_PROOF_CHUNKS}, (_, index) => index);

type Node = {
  engine: AggregateDissemination;
  callbacks: {[K in keyof AggregateDisseminationCallbacks]: ReturnType<typeof vi.fn>};
  /** Applies the header verdicts asked for, which the beacon node gives asynchronously */
  validateHeaders: () => void;
  completed: Uint8Array[];
};

function createNode(): Node {
  const config = createBeaconConfig({}, Buffer.alloc(32));
  const pendingVerdicts: string[] = [];
  const completed: Uint8Array[] = [];
  const callbacks = {
    validateHeader: vi.fn((key: string) => {
      pendingVerdicts.push(key);
    }),
    onCompleted: vi.fn((_key: string, _headerBytes: Uint8Array, proofBytes: Uint8Array) => {
      completed.push(proofBytes);
    }),
    push: vi.fn(),
    advertise: vi.fn(),
    forget: vi.fn(),
    penalize: vi.fn(),
  };
  const engine = new AggregateDissemination(config, new ClockStatic(SLOT), testLogger(), callbacks);
  engine.start();
  return {
    engine,
    callbacks,
    completed,
    validateHeaders: () => {
      for (const key of pendingVerdicts.splice(0)) {
        engine.onHeaderVerdict(key, {valid: true, reject: false});
      }
    },
  };
}

describe("network / waggle / AggregateDissemination", () => {
  const proof = Uint8Array.from({length: 200_000}, (_, i) => i % 251);
  const signedHeader = ssz.pq.SignedAggregateHeader.defaultValue();
  signedHeader.message.aggregatorIndex = 7;
  signedHeader.message.aggregate.data.slot = SLOT;
  signedHeader.message.proofChunksRoot = buildProofChunks(proof).proofChunksRoot;
  const objectId = ssz.pq.AggregateId.serialize({
    slot: SLOT,
    aggregatorIndex: 7,
    headerRoot: ssz.pq.AggregateHeader.hashTreeRoot(signedHeader.message),
  });

  let peers: PeerId[];
  const nodes: Node[] = [];

  function node(): Node {
    const created = createNode();
    nodes.push(created);
    return created;
  }

  beforeAll(async () => {
    peers = await Promise.all(
      Array.from({length: 4}, async () => peerIdFromPrivateKey(await generateKeyPair("secp256k1")))
    );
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
    const origin = node();
    const receiver = node();
    const [originPeer, receiverPeer] = peers;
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
      vi.advanceTimersByTime(TICK_INTERVAL_MS);
    }

    expect(receiver.completed.length).toBe(1);
    expect(Buffer.from(receiver.completed[0]).equals(Buffer.from(proof))).toBe(true);
    expect(receiver.callbacks.penalize).not.toHaveBeenCalled();
    expect(decodeMetadata(receiver.engine.getMetadata(objectId, originPeer))).toEqual({have: allChunks, request: []});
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
    const tampered = ssz.pq.AggregatePiece.serialize(second);
    const compressed = Buffer.alloc(snappyWasm.max_compress_len(tampered.length));
    const length = new snappyWasm.Encoder().compress_into(tampered, compressed);

    const result = receiver.engine.onPieces({from: originPeer, objectId, pieces: compressed.subarray(0, length)});
    expect(result.verdict).toBe("reject");
    expect(receiver.callbacks.penalize).toHaveBeenCalledWith(originPeer.toString(), "invalid_proof_chunk");
  });
});
