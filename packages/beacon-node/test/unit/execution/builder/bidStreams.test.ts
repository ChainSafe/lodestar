import http, {type IncomingMessage, type Server} from "node:http";
import type {AddressInfo} from "node:net";
import {afterEach, describe, expect, it, vi} from "vitest";
import WebSocket, {WebSocketServer} from "ws";
import {ApiError, routes} from "@lodestar/api";
import {createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {MAX_BUILDER_ENTRIES, SLOTS_PER_EPOCH} from "@lodestar/params";
import {gloas, ssz} from "@lodestar/types";
import {toPubkeyHex, toRootHex} from "@lodestar/utils";
import type {IBlsVerifier} from "../../../../src/chain/bls/index.js";
import {BuilderApiClient} from "../../../../src/execution/builder/apiClient.js";
import {BuilderBidStreams, buildBidStreamUrl, getBidRequestKey} from "../../../../src/execution/builder/bidStreams.js";
import {IClock} from "../../../../src/util/clock.js";
import {getMockedLogger} from "../../../mocks/loggerMock.js";

const {getExecutionPayloadBid, submitBuilderPreferences, submitSignedBeaconBlock, status, verifySignatureSets} =
  vi.hoisted(() => ({
    getExecutionPayloadBid: vi.fn(),
    submitBuilderPreferences: vi.fn(),
    submitSignedBeaconBlock: vi.fn(),
    status: vi.fn(),
    verifySignatureSets: vi.fn().mockResolvedValue(true),
  }));

vi.mock("@lodestar/api/builder", () => ({
  getClient: () => ({getExecutionPayloadBid, submitBuilderPreferences, submitSignedBeaconBlock, status}),
}));

const gloasConfig = createChainForkConfig({
  ...defaultChainConfig,
  ALTAIR_FORK_EPOCH: 0,
  BELLATRIX_FORK_EPOCH: 0,
  CAPELLA_FORK_EPOCH: 0,
  DENEB_FORK_EPOCH: 0,
  ELECTRA_FORK_EPOCH: 0,
  FULU_FORK_EPOCH: 0,
  GLOAS_FORK_EPOCH: 0,
});

const hezeConfig = createChainForkConfig({
  ...defaultChainConfig,
  ALTAIR_FORK_EPOCH: 0,
  BELLATRIX_FORK_EPOCH: 0,
  CAPELLA_FORK_EPOCH: 0,
  DENEB_FORK_EPOCH: 0,
  ELECTRA_FORK_EPOCH: 0,
  FULU_FORK_EPOCH: 0,
  GLOAS_FORK_EPOCH: 0,
  HEZE_FORK_EPOCH: 0,
});

/** Pinned Gloas wire fork byte per Commit-Boost PR #509 and Lighthouse PR #10418. */
const WIRE_FORK_GLOAS = 0x07;
const WIRE_FORK_FULU = 0x06;
const SLOT_MS = gloasConfig.SLOT_DURATION_MS;

const bls = {
  verifySignatureSets,
  verifySignatureSetsSameMessage: vi.fn(),
  close: vi.fn(),
  canAcceptWork: vi.fn(),
} satisfies IBlsVerifier;

function makeClock(targetSlot: number, targetSlotStartMs: number, currentSlot = targetSlot): IClock {
  return {
    currentSlot,
    msFromSlot: (slot: number, toMs = Date.now()) => {
      const slotStartMs = targetSlotStartMs + (slot - targetSlot) * SLOT_MS;
      return toMs - slotStartMs;
    },
  } as unknown as IClock;
}

function makeSignedAuth(slot: number, data: Uint8Array = new Uint8Array([1, 2, 3])): gloas.SignedBuilderRequestAuth {
  const auth = ssz.gloas.SignedBuilderRequestAuth.defaultValue();
  auth.message.slot = slot;
  auth.message.data = data;
  auth.signature = Uint8Array.from({length: 96}, (_, i) => (i + slot) & 0xff);
  return auth;
}

function makeSignedBid(
  slot: number,
  parentHash: Uint8Array,
  parentRoot: Uint8Array,
  value: number,
  builderIndex = 7
): gloas.SignedExecutionPayloadBid {
  const bid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
  bid.message.slot = slot;
  bid.message.parentBlockHash = parentHash;
  bid.message.parentBlockRoot = parentRoot;
  bid.message.blockHash = new Uint8Array(32).fill((value & 0xfe) | 0x01);
  bid.message.value = value;
  bid.message.builderIndex = builderIndex;
  return bid;
}

function encodeBidFrame(bid: gloas.SignedExecutionPayloadBid, forkByte = WIRE_FORK_GLOAS): Buffer {
  const body = ssz.gloas.SignedExecutionPayloadBid.serialize(bid);
  return Buffer.concat([Buffer.from([0x01, forkByte]), body]);
}

function makeBuilderEntry(url: string, auth: gloas.SignedBuilderRequestAuth): routes.validator.BuilderEntry {
  return {
    url: new TextEncoder().encode(url),
    auth,
    builderPubkeys: [],
    maxExecutionPayment: 0n,
    minBid: 0n,
    builderBoostFactor: 100n,
  };
}

type TestServer = {
  url: string;
  close: () => Promise<void>;
};

async function startWsServer(
  onConnection: (ws: WebSocket, req: IncomingMessage) => void
): Promise<TestServer & {wss: WebSocketServer}> {
  const wss = new WebSocketServer({host: "127.0.0.1", port: 0});
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  wss.on("connection", onConnection);
  const {port} = wss.address() as AddressInfo;
  return {
    wss,
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

async function startHttpServer(
  handler: (req: IncomingMessage, res: http.ServerResponse) => void
): Promise<TestServer & {server: Server}> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const {port} = server.address() as AddressInfo;
  return {
    server,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("execution/builder/bidStreams", () => {
  const cleanup: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.clearAllMocks();
    while (cleanup.length > 0) {
      await cleanup.pop()?.();
    }
  });

  describe("buildBidStreamUrl", () => {
    const parentHashHex = toRootHex(new Uint8Array(32).fill(0x11));
    const parentRootHex = toRootHex(new Uint8Array(32).fill(0x22));
    const pubkeyHex = toPubkeyHex(new Uint8Array(48).fill(0x33));

    it("converts http/https to ws/wss, preserves path prefix and query, and strips fragment", () => {
      expect(
        buildBidStreamUrl("https://builder-hoodi.nflaig.dev#frag", 42, parentHashHex, parentRootHex, pubkeyHex)
      ).toBe(
        `wss://builder-hoodi.nflaig.dev/eth/v1/builder/execution_payload_bid_stream/42/${parentHashHex}/${parentRootHex}/${pubkeyHex}`
      );

      expect(
        buildBidStreamUrl(
          "http://127.0.0.1:18550/prefix/?token=abc#section",
          42,
          parentHashHex,
          parentRootHex,
          pubkeyHex
        )
      ).toBe(
        `ws://127.0.0.1:18550/prefix/eth/v1/builder/execution_payload_bid_stream/42/${parentHashHex}/${parentRootHex}/${pubkeyHex}?token=abc`
      );
    });

    it("rejects non-http(s) protocols", () => {
      expect(() => buildBidStreamUrl("ftp://builder.example.com", 42, parentHashHex, parentRootHex, pubkeyHex)).toThrow(
        "Unsupported builder url protocol"
      );
    });
  });

  it("sends handshake path/headers, receives immediate retained bid, and returns latest valid revision", async () => {
    const slot = 10;
    const parentHash = new Uint8Array(32).fill(0xaa);
    const parentRoot = new Uint8Array(32).fill(0xbb);
    const proposerPubkey = new Uint8Array(48).fill(0xcc);
    const auth = makeSignedAuth(slot, new TextEncoder().encode("builder-hoodi.nflaig.dev"));

    let seenUrl = "";
    let seenHeaders: IncomingMessage["headers"] = {};
    let sendSecondBid!: () => void;
    const secondBidGate = new Promise<void>((resolve) => {
      sendSecondBid = resolve;
    });
    const server = await startWsServer((ws, req) => {
      seenUrl = req.url ?? "";
      seenHeaders = req.headers;
      // Send retained bid immediately in the same turn as upgrade, then a lower revision once gated
      ws.send(encodeBidFrame(makeSignedBid(slot, parentHash, parentRoot, 500)));
      void secondBidGate.then(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(encodeBidFrame(makeSignedBid(slot, parentHash, parentRoot, 300)));
          ws.close();
        }
      });
    });
    cleanup.push(() => server.close());

    const slotStartMs = Date.now() + 100;
    const bidDeadline = 800;
    const streams = new BuilderBidStreams(
      {bidDeadline, userAgent: "Lodestar/test", streamLeadMs: 1000, minStreamWindowMs: 50},
      gloasConfig,
      makeClock(slot, slotStartMs, slot - 1)
    );
    cleanup.push(() => streams.close());

    expect(streams.storePreference(server.url, proposerPubkey, auth)).toBe(true);
    expect(streams.openStreams({slot, parentHash, parentRoot, proposerPubkey})).toBe(1);

    const taken = streams.takeProposalStreams(slot, proposerPubkey);
    expect(taken.size).toBe(1);
    const [session] = Array.from(taken.values());
    // Wait until the client receives the 101 + immediate retained bid before sending the revision
    await vi.waitFor(() => expect(session.latest?.signedBid.message.value).toBe(500));
    const resultPromise = session.waitAndTake(auth, parentHash, parentRoot);
    sendSecondBid();
    const result = await resultPromise;

    expect(result.ok).toBe(true);
    if (!result.ok) throw Error("expected ok");
    // Latest bid supersedes earlier higher bid
    expect(result.bid.signedBid.message.value).toBe(300);

    expect(seenUrl).toBe(
      `/eth/v1/builder/execution_payload_bid_stream/${slot}/${toRootHex(parentHash)}/${toRootHex(parentRoot)}/${toPubkeyHex(proposerPubkey)}`
    );
    expect(seenHeaders["eth-consensus-version"]).toBe("gloas");
    expect(seenHeaders["x-request-auth"]).toBe(
      Buffer.from(ssz.gloas.SignedBuilderRequestAuth.serialize(auth)).toString("base64")
    );
    expect(seenHeaders["user-agent"]).toBe("Lodestar/test");
    const sentAtMs = Number(seenHeaders["date-milliseconds"]);
    const timeoutMs = Number(seenHeaders["x-timeout-ms"]);
    expect(Math.abs(sentAtMs + timeoutMs - (slotStartMs + bidDeadline))).toBeLessThan(100);
  });

  it("ignores malformed, wrong-fork, off-target, and stateless-invalid frames without clobbering prior valid bid", async () => {
    const slot = 11;
    const parentHash = new Uint8Array(32).fill(0x11);
    const parentRoot = new Uint8Array(32).fill(0x22);
    const otherParentRoot = new Uint8Array(32).fill(0x99);
    const proposerPubkey = new Uint8Array(48).fill(0x33);
    const auth = makeSignedAuth(slot);

    const sameBlockHashBid = makeSignedBid(slot, parentHash, parentRoot, 999);
    sameBlockHashBid.message.blockHash = parentHash;

    let doneSending!: () => void;
    const sentPromise = new Promise<void>((resolve) => {
      doneSending = resolve;
    });
    const server = await startWsServer((ws) => {
      ws.send(encodeBidFrame(makeSignedBid(slot, parentHash, parentRoot, 123)));
      ws.send(Buffer.from([0x01])); // too_short
      ws.send(Buffer.from([0x02, WIRE_FORK_GLOAS, 1, 2])); // unknown_type
      ws.send(encodeBidFrame(makeSignedBid(slot, parentHash, parentRoot, 999), WIRE_FORK_FULU)); // wrong_fork
      ws.send(Buffer.from([0x01, WIRE_FORK_GLOAS, 0xff, 0xff])); // decode_failed
      ws.send(encodeBidFrame(makeSignedBid(slot + 1, parentHash, parentRoot, 999))); // wrong slot
      ws.send(encodeBidFrame(makeSignedBid(slot, parentHash, otherParentRoot, 999))); // wrong parent
      ws.send(encodeBidFrame(sameBlockHashBid)); // invalid_bid: blockHash == parentBlockHash
      ws.send("text frame"); // text
      ws.close();
      doneSending();
    });
    cleanup.push(() => server.close());

    const streams = new BuilderBidStreams(
      {bidDeadline: 600, streamLeadMs: 1000, minStreamWindowMs: 50},
      gloasConfig,
      makeClock(slot, Date.now(), slot)
    );
    cleanup.push(() => streams.close());

    streams.storePreference(server.url, proposerPubkey, auth);
    streams.openStreams({slot, parentHash, parentRoot, proposerPubkey});
    await sentPromise;

    const [session] = Array.from(streams.takeProposalStreams(slot, proposerPubkey).values());
    await vi.waitFor(() => expect(session.done).toBe(true));
    const result = await session.waitAndTake(auth, parentHash, parentRoot);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bid.signedBid.message.value).toBe(123);
    }
  });

  it("does not open streams on unsupported future forks", () => {
    const slot = 12;
    const parentHash = new Uint8Array(32).fill(0x11);
    const parentRoot = new Uint8Array(32).fill(0x22);
    const proposerPubkey = new Uint8Array(48).fill(0x33);
    const auth = makeSignedAuth(slot);

    const streams = new BuilderBidStreams(
      {bidDeadline: 400, streamLeadMs: 1000, minStreamWindowMs: 50},
      hezeConfig,
      makeClock(slot, Date.now(), slot)
    );
    cleanup.push(() => streams.close());

    streams.storePreference("http://127.0.0.1:18550", proposerPubkey, auth);
    expect(streams.openStreams({slot, parentHash, parentRoot, proposerPubkey})).toBe(0);
  });

  it("enforces maxMessageSize, maxMessagesPerStream, and maxBytesPerStream while preserving prior valid bid", async () => {
    const slot = 13;
    const parentHash = new Uint8Array(32).fill(0x11);
    const parentRoot = new Uint8Array(32).fill(0x22);
    const proposerPubkey = new Uint8Array(48).fill(0x33);
    const auth = makeSignedAuth(slot);

    // 1. maxMessagesPerStream closes with 1008 Policy Violation
    let closeCode: number | undefined;
    const limitServer = await startWsServer((ws) => {
      ws.on("close", (code) => {
        closeCode = code;
      });
      ws.send(encodeBidFrame(makeSignedBid(slot, parentHash, parentRoot, 10)));
      ws.send(encodeBidFrame(makeSignedBid(slot, parentHash, parentRoot, 20)));
      ws.send(encodeBidFrame(makeSignedBid(slot, parentHash, parentRoot, 30)));
    });
    cleanup.push(() => limitServer.close());

    const streams = new BuilderBidStreams(
      {bidDeadline: 600, streamLeadMs: 1000, minStreamWindowMs: 50, maxMessagesPerStream: 2},
      gloasConfig,
      makeClock(slot, Date.now(), slot)
    );
    cleanup.push(() => streams.close());

    streams.storePreference(limitServer.url, proposerPubkey, auth);
    streams.openStreams({slot, parentHash, parentRoot, proposerPubkey});
    const [session] = Array.from(streams.takeProposalStreams(slot, proposerPubkey).values());
    await vi.waitFor(() => expect(session.done).toBe(true));
    const result = await session.waitAndTake(auth, parentHash, parentRoot);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bid.signedBid.message.value).toBe(20);
    }
    await vi.waitFor(() => expect(closeCode).toBe(1008));

    // 2. maxMessageSize terminates immediately and preserves prior valid bid
    const oversizedServer = await startWsServer((ws) => {
      ws.send(encodeBidFrame(makeSignedBid(slot, parentHash, parentRoot, 44)));
      ws.send(Buffer.alloc(2048, 0x01));
    });
    cleanup.push(() => oversizedServer.close());

    const oversizedStreams = new BuilderBidStreams(
      {bidDeadline: 600, streamLeadMs: 1000, minStreamWindowMs: 50, maxMessageSize: 1024},
      gloasConfig,
      makeClock(slot, Date.now(), slot)
    );
    cleanup.push(() => oversizedStreams.close());

    oversizedStreams.storePreference(oversizedServer.url, proposerPubkey, auth);
    oversizedStreams.openStreams({slot, parentHash, parentRoot, proposerPubkey});
    const [oversizedSession] = Array.from(oversizedStreams.takeProposalStreams(slot, proposerPubkey).values());
    await vi.waitFor(() => expect(oversizedSession.done).toBe(true));
    const oversizedRes = await oversizedSession.waitAndTake(auth, parentHash, parentRoot);
    expect(oversizedRes.ok).toBe(true);
    if (oversizedRes.ok) {
      expect(oversizedRes.bid.signedBid.message.value).toBe(44);
    }

    // 3. maxBytesPerStream terminates when raw bytes read exceed the cap
    const byteCapServer = await startWsServer((ws) => {
      ws.send(encodeBidFrame(makeSignedBid(slot, parentHash, parentRoot, 55)));
      const timer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(encodeBidFrame(makeSignedBid(slot, parentHash, parentRoot, 66)));
        } else {
          clearInterval(timer);
        }
      }, 10);
      ws.once("close", () => clearInterval(timer));
    });
    cleanup.push(() => byteCapServer.close());

    const byteCapStreams = new BuilderBidStreams(
      {bidDeadline: 800, streamLeadMs: 1000, minStreamWindowMs: 50, maxBytesPerStream: 1500},
      gloasConfig,
      makeClock(slot, Date.now(), slot)
    );
    cleanup.push(() => byteCapStreams.close());

    byteCapStreams.storePreference(byteCapServer.url, proposerPubkey, auth);
    byteCapStreams.openStreams({slot, parentHash, parentRoot, proposerPubkey});
    const [byteCapSession] = Array.from(byteCapStreams.takeProposalStreams(slot, proposerPubkey).values());
    await vi.waitFor(() => expect(byteCapSession.done).toBe(true));
    const byteCapRes = await byteCapSession.waitAndTake(auth, parentHash, parentRoot);
    expect(byteCapRes.ok).toBe(true);
  });

  it.each([200, 204, 301, 302, 401, 403, 404, 405, 431])(
    "treats handshake HTTP %i as terminal for the proposal without retrying",
    async (statusCode) => {
      const slot = 14;
      const parentHashA = new Uint8Array(32).fill(0x11);
      const parentHashB = new Uint8Array(32).fill(0x99);
      const parentRoot = new Uint8Array(32).fill(0x22);
      const proposerPubkey = new Uint8Array(48).fill(0x33);
      const auth = makeSignedAuth(slot);

      let hits = 0;
      const server = await startHttpServer((_req, res) => {
        hits += 1;
        res.writeHead(statusCode);
        res.end("rejected");
      });
      cleanup.push(() => server.close());

      const streams = new BuilderBidStreams(
        {bidDeadline: 600, streamLeadMs: 1000, minStreamWindowMs: 50, initialReconnectBackoffMs: 20},
        gloasConfig,
        makeClock(slot, Date.now(), slot)
      );
      cleanup.push(() => streams.close());

      streams.storePreference(server.url, proposerPubkey, auth);
      expect(streams.openStreams({slot, parentHash: parentHashA, parentRoot, proposerPubkey})).toBe(1);
      await vi.waitFor(() => expect(hits).toBe(1));
      // Refused for the whole proposal, even on a different parent
      expect(streams.openStreams({slot, parentHash: parentHashB, parentRoot, proposerPubkey})).toBe(0);

      const [session] = Array.from(streams.takeProposalStreams(slot, proposerPubkey).values());
      const res = await session.waitAndTake(auth, parentHashA, parentRoot);
      expect(res).toEqual({ok: false, reason: "not_connected", retryHttp: true});
    }
  );

  it("reopens on a new parent after 400 and retries transient 503 responses", async () => {
    const slot = 15;
    const parentHashA = new Uint8Array(32).fill(0x11);
    const parentHashB = new Uint8Array(32).fill(0x99);
    const parentRoot = new Uint8Array(32).fill(0x22);
    const proposerPubkey = new Uint8Array(48).fill(0x33);
    const auth = makeSignedAuth(slot);

    // 400 refuses for parentA, but reopens for parentB
    let hits400 = 0;
    const server400 = await startHttpServer((_req, res) => {
      hits400 += 1;
      res.writeHead(400);
      res.end("unknown parent");
    });
    cleanup.push(() => server400.close());

    const streams400 = new BuilderBidStreams(
      {bidDeadline: 600, streamLeadMs: 1000, minStreamWindowMs: 50, initialReconnectBackoffMs: 20},
      gloasConfig,
      makeClock(slot, Date.now(), slot)
    );
    cleanup.push(() => streams400.close());

    streams400.storePreference(server400.url, proposerPubkey, auth);
    expect(streams400.openStreams({slot, parentHash: parentHashA, parentRoot, proposerPubkey})).toBe(1);
    await vi.waitFor(() => expect(hits400).toBe(1));
    expect(streams400.openStreams({slot, parentHash: parentHashA, parentRoot, proposerPubkey})).toBe(0);
    expect(streams400.openStreams({slot, parentHash: parentHashB, parentRoot, proposerPubkey})).toBe(1);
    await vi.waitFor(() => expect(hits400).toBe(2));

    // 503 retries and connects on second attempt
    let attempts503 = 0;
    const retryServer = http.createServer((_req, res) => {
      res.writeHead(503);
      res.end("try again");
    });
    const retryWss = new WebSocketServer({noServer: true});
    retryServer.on("upgrade", (req, socket, head) => {
      attempts503 += 1;
      if (attempts503 === 1) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n");
        socket.destroy();
        return;
      }
      retryWss.handleUpgrade(req, socket, head, (ws) => {
        ws.send(encodeBidFrame(makeSignedBid(slot, parentHashA, parentRoot, 88)));
        ws.close();
      });
    });
    await new Promise<void>((resolve) => retryServer.listen(0, "127.0.0.1", resolve));
    const retryPort = (retryServer.address() as AddressInfo).port;
    cleanup.push(async () => {
      retryWss.close();
      await new Promise<void>((resolve) => retryServer.close(() => resolve()));
    });

    const retryStreams = new BuilderBidStreams(
      {bidDeadline: 800, streamLeadMs: 1000, minStreamWindowMs: 50, initialReconnectBackoffMs: 20},
      gloasConfig,
      makeClock(slot, Date.now(), slot)
    );
    cleanup.push(() => retryStreams.close());

    retryStreams.storePreference(`http://127.0.0.1:${retryPort}`, proposerPubkey, auth);
    retryStreams.openStreams({slot, parentHash: parentHashA, parentRoot, proposerPubkey});
    await vi.waitFor(() => expect(attempts503).toBe(2));

    const [retrySession] = Array.from(retryStreams.takeProposalStreams(slot, proposerPubkey).values());
    await vi.waitFor(() => expect(retrySession.done).toBe(true));
    const retryRes = await retrySession.waitAndTake(auth, parentHashA, parentRoot);
    expect(retryRes.ok).toBe(true);
    if (retryRes.ok) {
      expect(retryRes.bid.signedBid.message.value).toBe(88);
    }
  });

  it("cancels detached sessions on close(), rejects new opens after close(), and keeps preferences on cancelStreams()", async () => {
    const slot = 16;
    const parentHash = new Uint8Array(32).fill(0x11);
    const parentRoot = new Uint8Array(32).fill(0x22);
    const proposerPubkey = new Uint8Array(48).fill(0x33);
    const auth = makeSignedAuth(slot);

    let connections = 0;
    let connected!: () => void;
    let connectedPromise = new Promise<void>((resolve) => {
      connected = resolve;
    });
    const server = await startWsServer((ws) => {
      connections += 1;
      ws.send(encodeBidFrame(makeSignedBid(slot, parentHash, parentRoot, 77)));
      connected();
    });
    cleanup.push(() => server.close());

    const streams = new BuilderBidStreams(
      {bidDeadline: 2000, streamLeadMs: 1000, minStreamWindowMs: 50},
      gloasConfig,
      makeClock(slot, Date.now(), slot)
    );
    cleanup.push(() => streams.close());

    streams.storePreference(server.url, proposerPubkey, auth);
    expect(streams.openStreams({slot, parentHash, parentRoot, proposerPubkey})).toBe(1);
    await connectedPromise;

    // cancelStreams cancels the session but keeps preferences so a later openStreams reopens it
    streams.cancelStreams(slot);
    connectedPromise = new Promise<void>((resolve) => {
      connected = resolve;
    });
    expect(streams.openStreams({slot, parentHash, parentRoot, proposerPubkey})).toBe(1);
    await connectedPromise;
    expect(connections).toBe(2);

    // Detach session via takeProposalStreams, wait for client handshake + bid, then close() while waitAndTake is waiting
    const [session] = Array.from(streams.takeProposalStreams(slot, proposerPubkey).values());
    await vi.waitFor(() => expect(session.latest?.signedBid.message.value).toBe(77));
    const started = Date.now();
    const waitPromise = session.waitAndTake(auth, parentHash, parentRoot);
    streams.close();
    const res = await waitPromise;
    expect(Date.now() - started).toBeLessThan(500);
    expect(res.ok).toBe(true);

    // After close(), storePreference and openStreams are no-ops
    expect(streams.storePreference(server.url, proposerPubkey, auth)).toBe(false);
    expect(streams.openStreams({slot, parentHash, parentRoot, proposerPubkey})).toBe(0);
  });

  it("bounds stored preferences by slot range and MAX_BUILDER_ENTRIES per proposal", () => {
    const currentSlot = 100;
    const proposerPubkey = new Uint8Array(48).fill(0x55);
    const streams = new BuilderBidStreams({bidDeadline: 500}, gloasConfig, makeClock(currentSlot, Date.now()));
    cleanup.push(() => streams.close());

    expect(streams.storePreference("http://127.0.0.1:1", proposerPubkey, makeSignedAuth(currentSlot - 1))).toBe(false);
    expect(
      streams.storePreference(
        "http://127.0.0.1:1",
        proposerPubkey,
        makeSignedAuth(currentSlot + SLOTS_PER_EPOCH * 2 + 1)
      )
    ).toBe(false);

    for (let i = 0; i < MAX_BUILDER_ENTRIES; i++) {
      expect(
        streams.storePreference(`http://127.0.0.1:${1000 + i}`, proposerPubkey, makeSignedAuth(currentSlot + 1)),
        `entry ${i} should fit`
      ).toBe(true);
    }
    expect(streams.storePreference("http://127.0.0.1:9999", proposerPubkey, makeSignedAuth(currentSlot + 1))).toBe(
      false
    );
    expect(streams.storePreference("http://127.0.0.1:1000", proposerPubkey, makeSignedAuth(currentSlot + 1))).toBe(
      true
    );
  });

  describe("BuilderApiClient bid streaming integration", () => {
    it("uses streamed bids up to bidDeadline, supports multiple auth entries per URL, and allows block submission", async () => {
      const slot = 20;
      const parentHash = new Uint8Array(32).fill(0xaa);
      const parentRoot = new Uint8Array(32).fill(0xbb);
      const proposerPubkey = new Uint8Array(48).fill(0xcc);
      const authA = makeSignedAuth(slot, new TextEncoder().encode("auth-a"));
      const authB = makeSignedAuth(slot, new TextEncoder().encode("auth-b"));

      let connectedCount = 0;
      const server = await startWsServer((ws, req) => {
        connectedCount += 1;
        const rawAuth = Buffer.from(String(req.headers["x-request-auth"] ?? ""), "base64");
        const decoded = ssz.gloas.SignedBuilderRequestAuth.deserialize(rawAuth);
        const label = Buffer.from(decoded.message.data).toString("utf8");
        const value = label === "auth-a" ? 111 : 222;
        ws.send(encodeBidFrame(makeSignedBid(slot, parentHash, parentRoot, value - 10)));
        setTimeout(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(encodeBidFrame(makeSignedBid(slot, parentHash, parentRoot, value)));
          }
        }, 50);
      });
      cleanup.push(() => server.close());

      submitBuilderPreferences.mockResolvedValue({assertOk: vi.fn()});
      submitSignedBeaconBlock.mockResolvedValue({assertOk: vi.fn()});

      const slotStartMs = Date.now();
      const client = new BuilderApiClient(
        {
          bidDeadline: 200,
          bidStreaming: true,
          bidStreamOpts: {streamLeadMs: 1000, minStreamWindowMs: 50},
        },
        gloasConfig,
        makeClock(slot, slotStartMs, slot),
        bls,
        null,
        getMockedLogger()
      );
      cleanup.push(() => client.close());

      await client.submitBuilderPreferences(server.url, proposerPubkey, {
        preferences: {maxExecutionPayment: 0n},
        auth: authA,
      });
      await client.submitBuilderPreferences(server.url, proposerPubkey, {
        preferences: {maxExecutionPayment: 0n},
        auth: authB,
      });

      expect(client.openBidStreams({slot, parentHash, parentRoot, proposerPubkey})).toBe(2);
      await vi.waitFor(() => expect(connectedCount).toBe(2));
      // Allow client side to complete the 101 handshake before production starts
      await new Promise((resolve) => setTimeout(resolve, 20));

      const bids = await client.getExecutionPayloadBids(
        [makeBuilderEntry(server.url, authA), makeBuilderEntry(server.url, authB)],
        slot,
        parentHash,
        parentRoot,
        proposerPubkey
      );

      expect(getExecutionPayloadBid).not.toHaveBeenCalled();
      expect(bids.every((b) => b.source === "stream")).toBe(true);
      expect(bids.map((b) => b.signedBid.message.value).sort((a, b) => a - b)).toEqual([111, 222]);

      // Winning builder URL must already be registered so signed block forwarding succeeds
      await client.submitSignedBeaconBlock(server.url, {data: ssz.gloas.SignedBeaconBlock.defaultValue()});
      expect(submitSignedBeaconBlock).toHaveBeenCalledOnce();
    });

    it("falls back immediately with full bidDeadline when stream is still retrying 503 at production", async () => {
      const slot = 21;
      const parentHash = new Uint8Array(32).fill(0x11);
      const parentRoot = new Uint8Array(32).fill(0x22);
      const proposerPubkey = new Uint8Array(48).fill(0x33);
      const auth = makeSignedAuth(slot, new TextEncoder().encode("retry-503"));

      let hits503 = 0;
      const server503 = await startHttpServer((_req, res) => {
        hits503 += 1;
        res.writeHead(503);
        res.end("overloaded");
      });
      cleanup.push(() => server503.close());

      submitBuilderPreferences.mockResolvedValue({assertOk: vi.fn()});
      const fallbackBid = makeSignedBid(slot, parentHash, parentRoot, 432);
      getExecutionPayloadBid.mockResolvedValue({value: () => fallbackBid});

      const client = new BuilderApiClient(
        {
          bidDeadline: 500,
          bidStreaming: true,
          bidStreamOpts: {streamLeadMs: 1000, minStreamWindowMs: 50, initialReconnectBackoffMs: 200},
        },
        gloasConfig,
        makeClock(slot, Date.now(), slot),
        bls
      );
      cleanup.push(() => client.close());

      await client.submitBuilderPreferences(server503.url, proposerPubkey, {
        preferences: {maxExecutionPayment: 0n},
        auth,
      });
      client.openBidStreams({slot, parentHash, parentRoot, proposerPubkey});
      await vi.waitFor(() => expect(hits503).toBeGreaterThanOrEqual(1));

      // Stream is sleeping in 503 backoff; production must fall back immediately with full bidDeadline
      const started = Date.now();
      const bids = await client.getExecutionPayloadBids(
        [makeBuilderEntry(server503.url, auth)],
        slot,
        parentHash,
        parentRoot,
        proposerPubkey
      );

      expect(Date.now() - started).toBeLessThan(200);
      expect(getExecutionPayloadBid).toHaveBeenCalledWith(expect.objectContaining({timeoutMs: 500}), {timeoutMs: 750});
      expect(bids).toHaveLength(1);
      expect(bids[0].source).toBe("http");
      expect(bids[0].signedBid.message.value).toBe(432);
    });

    it("skips HTTP on clean no-bid close, falls back on 404, and falls back on connected read_error", async () => {
      const slot = 22;
      const parentHash = new Uint8Array(32).fill(0x11);
      const parentRoot = new Uint8Array(32).fill(0x22);
      const proposerPubkey = new Uint8Array(48).fill(0x33);
      const authNoBid = makeSignedAuth(slot, new TextEncoder().encode("nobid"));
      const auth404 = makeSignedAuth(slot, new TextEncoder().encode("http-only"));
      const authReset = makeSignedAuth(slot, new TextEncoder().encode("reset"));

      let noBidClosed = false;
      const noBidServer = await startWsServer((ws) => {
        ws.close();
        noBidClosed = true;
      });
      cleanup.push(() => noBidServer.close());

      let hits404 = 0;
      const httpOnlyServer = await startHttpServer((_req, res) => {
        hits404 += 1;
        res.writeHead(404);
        res.end("not found");
      });
      cleanup.push(() => httpOnlyServer.close());

      let resetSent = false;
      const resetHttpServer = http.createServer();
      const resetWss = new WebSocketServer({noServer: true});
      resetHttpServer.on("upgrade", (req, socket, head) => {
        resetWss.handleUpgrade(req, socket, head, () => {
          // Send an invalid 1-byte close frame to trigger a WS protocol error (read_error) on the client
          socket.write(Buffer.from([0x88, 0x01, 0x00]));
          socket.destroy();
          resetSent = true;
        });
      });
      await new Promise<void>((resolve) => resetHttpServer.listen(0, "127.0.0.1", resolve));
      const resetPort = (resetHttpServer.address() as AddressInfo).port;
      const resetServerUrl = `http://127.0.0.1:${resetPort}`;
      cleanup.push(async () => {
        resetWss.close();
        await new Promise<void>((resolve) => resetHttpServer.close(() => resolve()));
      });

      submitBuilderPreferences.mockResolvedValue({assertOk: vi.fn()});
      const fallbackBid = makeSignedBid(slot, parentHash, parentRoot, 777);
      getExecutionPayloadBid.mockResolvedValue({value: () => fallbackBid});

      const client = new BuilderApiClient(
        {
          bidDeadline: 400,
          bidStreaming: true,
          bidStreamOpts: {streamLeadMs: 1000, minStreamWindowMs: 50},
        },
        gloasConfig,
        makeClock(slot, Date.now(), slot),
        bls
      );
      cleanup.push(() => client.close());

      for (const [url, auth] of [
        [noBidServer.url, authNoBid],
        [httpOnlyServer.url, auth404],
        [resetServerUrl, authReset],
      ] as const) {
        await client.submitBuilderPreferences(url, proposerPubkey, {
          preferences: {maxExecutionPayment: 0n},
          auth,
        });
      }

      client.openBidStreams({slot, parentHash, parentRoot, proposerPubkey});
      await vi.waitFor(() => {
        expect(noBidClosed).toBe(true);
        expect(hits404).toBe(1);
        expect(resetSent).toBe(true);
      });
      // Give the client loop one tick to settle the close / protocol error
      await new Promise((resolve) => setTimeout(resolve, 30));

      const bids = await client.getExecutionPayloadBids(
        [
          makeBuilderEntry(noBidServer.url, authNoBid),
          makeBuilderEntry(httpOnlyServer.url, auth404),
          makeBuilderEntry(resetServerUrl, authReset),
        ],
        slot,
        parentHash,
        parentRoot,
        proposerPubkey
      );

      // Both 404 and connected read_error fell back to HTTP; clean no-bid stream did not
      expect(getExecutionPayloadBid).toHaveBeenCalledTimes(2);
      expect(bids).toHaveLength(2);
      expect(bids.map((b) => b.url).sort()).toEqual([httpOnlyServer.url, resetServerUrl].sort());
    });

    it("falls back to HTTP on abnormal close codes (1006, 1001, 1011), keeps clean 1000 as no_bid, and keeps prior bids on 1006", async () => {
      const slot = 25;
      const parentHash = new Uint8Array(32).fill(0x11);
      const parentRoot = new Uint8Array(32).fill(0x22);
      const proposerPubkey = new Uint8Array(48).fill(0x33);

      const authClean1000 = makeSignedAuth(slot, new TextEncoder().encode("clean-1000"));
      const authDrop1006 = makeSignedAuth(slot, new TextEncoder().encode("drop-1006"));
      const authGoingAway1001 = makeSignedAuth(slot, new TextEncoder().encode("going-away-1001"));
      const authInternal1011 = makeSignedAuth(slot, new TextEncoder().encode("internal-1011"));
      const authBidThenDrop = makeSignedAuth(slot, new TextEncoder().encode("bid-then-drop"));

      const clean1000Server = await startWsServer((ws) => {
        ws.close(1000);
      });
      const drop1006Server = await startWsServer((ws) => {
        ws.terminate();
      });
      const goingAway1001Server = await startWsServer((ws) => {
        ws.close(1001);
      });
      const internal1011Server = await startWsServer((ws) => {
        ws.close(1011);
      });
      const bidThenDropServer = await startWsServer((ws) => {
        ws.send(encodeBidFrame(makeSignedBid(slot, parentHash, parentRoot, 909)), () => {
          ws.terminate();
        });
      });
      cleanup.push(
        () => clean1000Server.close(),
        () => drop1006Server.close(),
        () => goingAway1001Server.close(),
        () => internal1011Server.close(),
        () => bidThenDropServer.close()
      );

      const streams = new BuilderBidStreams(
        {bidDeadline: 400, streamLeadMs: 1000, minStreamWindowMs: 50},
        gloasConfig,
        makeClock(slot, Date.now(), slot)
      );
      cleanup.push(() => streams.close());

      const cases = [
        {name: "clean 1000", url: clean1000Server.url, auth: authClean1000},
        {name: "abnormal 1006", url: drop1006Server.url, auth: authDrop1006},
        {name: "going away 1001", url: goingAway1001Server.url, auth: authGoingAway1001},
        {name: "internal error 1011", url: internal1011Server.url, auth: authInternal1011},
        {name: "bid then 1006", url: bidThenDropServer.url, auth: authBidThenDrop},
      ];
      for (const c of cases) {
        streams.storePreference(c.url, proposerPubkey, c.auth);
      }

      expect(streams.openStreams({slot, parentHash, parentRoot, proposerPubkey})).toBe(cases.length);
      const sessions = streams.takeProposalStreams(slot, proposerPubkey);
      await vi.waitFor(() => {
        for (const session of sessions.values()) {
          expect(session.done).toBe(true);
        }
      });

      const getResult = async (url: string, auth: gloas.SignedBuilderRequestAuth) => {
        const session = sessions.get(getBidRequestKey(url, auth.message.data));
        if (!session) throw new Error(`missing session for ${url}`);
        return session.waitAndTake(auth, parentHash, parentRoot);
      };

      expect(await getResult(clean1000Server.url, authClean1000)).toEqual({
        ok: false,
        reason: "no_bid",
        retryHttp: false,
      });
      expect(await getResult(drop1006Server.url, authDrop1006)).toEqual({
        ok: false,
        reason: "stream_error",
        retryHttp: true,
      });
      expect(await getResult(goingAway1001Server.url, authGoingAway1001)).toEqual({
        ok: false,
        reason: "stream_error",
        retryHttp: true,
      });
      expect(await getResult(internal1011Server.url, authInternal1011)).toEqual({
        ok: false,
        reason: "stream_error",
        retryHttp: true,
      });

      const bidRes = await getResult(bidThenDropServer.url, authBidThenDrop);
      expect(bidRes.ok).toBe(true);
      if (bidRes.ok) {
        expect(bidRes.bid.signedBid.message.value).toBe(909);
      }
    });

    it("falls back to HTTP on context_mismatch and auth_mismatch", async () => {
      const slot = 23;
      const parentHash = new Uint8Array(32).fill(0x11);
      const changedParentHash = new Uint8Array(32).fill(0xee);
      const parentRoot = new Uint8Array(32).fill(0x22);
      const proposerPubkey = new Uint8Array(48).fill(0x33);
      const auth = makeSignedAuth(slot, new TextEncoder().encode("ctx"));
      const differentSigAuth = makeSignedAuth(slot, new TextEncoder().encode("ctx"));
      differentSigAuth.signature = new Uint8Array(96).fill(0xfe);

      const server = await startWsServer((ws) => {
        ws.send(encodeBidFrame(makeSignedBid(slot, parentHash, parentRoot, 55)));
      });
      cleanup.push(() => server.close());

      submitBuilderPreferences.mockResolvedValue({assertOk: vi.fn()});
      const httpBid = makeSignedBid(slot, changedParentHash, parentRoot, 66);
      getExecutionPayloadBid.mockResolvedValue({value: () => httpBid});

      const client = new BuilderApiClient(
        {
          bidDeadline: 300,
          bidStreaming: true,
          bidStreamOpts: {streamLeadMs: 1000, minStreamWindowMs: 50},
        },
        gloasConfig,
        makeClock(slot, Date.now(), slot),
        bls
      );
      cleanup.push(() => client.close());

      await client.submitBuilderPreferences(server.url, proposerPubkey, {
        preferences: {maxExecutionPayment: 0n},
        auth,
      });
      client.openBidStreams({slot, parentHash, parentRoot, proposerPubkey});

      const bids = await client.getExecutionPayloadBids(
        [makeBuilderEntry(server.url, auth)],
        slot,
        changedParentHash,
        parentRoot,
        proposerPubkey
      );
      expect(getExecutionPayloadBid).toHaveBeenCalledOnce();
      expect(bids[0].signedBid.message.value).toBe(66);

      // Auth mismatch (different signature for same auth data) also falls back to HTTP
      getExecutionPayloadBid.mockClear();
      await client.submitBuilderPreferences(server.url, proposerPubkey, {
        preferences: {maxExecutionPayment: 0n},
        auth,
      });
      client.openBidStreams({slot, parentHash, parentRoot, proposerPubkey});

      await client.getExecutionPayloadBids(
        [makeBuilderEntry(server.url, differentSigAuth)],
        slot,
        parentHash,
        parentRoot,
        proposerPubkey
      );
      expect(getExecutionPayloadBid).toHaveBeenCalledOnce();
    });

    it("does not store preferences rejected with HTTP 4xx, but retains them on transient 5xx", async () => {
      const slot = 24;
      const parentHash = new Uint8Array(32).fill(0x11);
      const parentRoot = new Uint8Array(32).fill(0x22);
      const proposerPubkey = new Uint8Array(48).fill(0x33);
      const auth400 = makeSignedAuth(slot, new TextEncoder().encode("bad"));
      const auth503 = makeSignedAuth(slot, new TextEncoder().encode("flaky"));

      const client = new BuilderApiClient(
        {bidDeadline: 400, bidStreaming: true, bidStreamOpts: {streamLeadMs: 1000, minStreamWindowMs: 50}},
        gloasConfig,
        makeClock(slot, Date.now(), slot),
        bls
      );
      cleanup.push(() => client.close());

      submitBuilderPreferences.mockResolvedValueOnce({
        assertOk: () => {
          throw new ApiError("bad auth", 400, "submitBuilderPreferences");
        },
      });
      await expect(
        client.submitBuilderPreferences("http://127.0.0.1:19991", proposerPubkey, {
          preferences: {maxExecutionPayment: 0n},
          auth: auth400,
        })
      ).rejects.toThrow("bad auth");
      expect(client.openBidStreams({slot, parentHash, parentRoot, proposerPubkey})).toBe(0);

      submitBuilderPreferences.mockResolvedValueOnce({
        assertOk: () => {
          throw new ApiError("overloaded", 503, "submitBuilderPreferences");
        },
      });
      await expect(
        client.submitBuilderPreferences("http://127.0.0.1:19992", proposerPubkey, {
          preferences: {maxExecutionPayment: 0n},
          auth: auth503,
        })
      ).rejects.toThrow("overloaded");
      expect(client.openBidStreams({slot, parentHash, parentRoot, proposerPubkey})).toBe(1);
    });
  });
});
